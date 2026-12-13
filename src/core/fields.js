// Field rules, value parsing and source priority for Character Object fields.

/**
 * Where a value came from, lowest first (REQUIREMENTS.md F-15a): "you" (the player's hand changes and
 * his own messages) beats "authored" (profiles files and the persona block), which beats "story"
 * (changes the utility call reported), which beats "roll". See canOverwrite().
 */
export const SOURCES = Object.freeze(['roll', 'story', 'authored', 'you']);
const SOURCE_RANK = { roll: 0, story: 1, authored: 2, you: 3 };

export function isSource(src) {
    return Object.hasOwn(SOURCE_RANK, src);
}

/** The rank of a source (higher wins on fixed traits); unknown sources rank lowest. */
export function sourceRank(src) {
    return SOURCE_RANK[src] ?? -1;
}

/**
 * Built-in rules used until a cast supplies its own (Phase 2).
 * Rules are per setting, by field name. kind: 'fixed' | 'changeable'.
 * event: true means a fixed field may change through a change event.
 */
export const DEFAULT_FIELD_RULES = Object.freeze({
    defaultKind: 'fixed',
    defaultEvent: false,
    fields: Object.freeze({
        outfit: { kind: 'changeable' },
        clothing: { kind: 'changeable' },
        hair: { kind: 'changeable' },
        injuries: { kind: 'changeable' },
        mood: { kind: 'changeable' },
        accessories: { kind: 'changeable' },
    }),
});

/** Merge a per-chat override (or cast rules) over the defaults. */
export function mergeFieldRules(base = DEFAULT_FIELD_RULES, override = null) {
    if (!override || typeof override !== 'object') return base;
    return {
        defaultKind: override.defaultKind === 'changeable' ? 'changeable' : (override.defaultKind === 'fixed' ? 'fixed' : base.defaultKind),
        defaultEvent: typeof override.defaultEvent === 'boolean' ? override.defaultEvent : base.defaultEvent,
        fields: { ...base.fields, ...(override.fields && typeof override.fields === 'object' ? override.fields : {}) },
    };
}

export function fieldRule(rules, fieldName) {
    const r = rules.fields[normalizeFieldName(fieldName)] ?? {};
    const kind = r.kind === 'changeable' ? 'changeable' : (r.kind === 'fixed' ? 'fixed' : rules.defaultKind);
    const event = kind === 'fixed' && (typeof r.event === 'boolean' ? r.event : rules.defaultEvent);
    return { kind, event };
}

/** "Eye Color" -> "eye_color". Field names are compared in this form. */
export function normalizeFieldName(name) {
    return String(name ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

/**
 * Can a value from `incoming` source replace the current value? (REQUIREMENTS.md F-15a, F-15b)
 * - Fixed traits: a lower source never overwrites a higher one ("you" > "authored" > "story" >
 *   "roll"); an equal or higher source may. Change events are checked in roster.js: they may
 *   change an event-changeable fixed trait whose source is anything below "you".
 * - Changeable traits: the latest change wins, whatever its source ("you", "authored", "story").
 * - Rolls only ever replace rolls (a promotion or re-roll keeps what the player and the story set, D-10).
 */
export function canOverwrite(current, incoming, rule) {
    if (!current) return true;
    if (!isSource(incoming)) return false;
    if (incoming === 'roll') return current.src === 'roll';
    if (rule?.kind === 'changeable') return true;
    return sourceRank(incoming) >= sourceRank(current.src);
}

const LENGTH_TO_CM = { mm: 0.1, cm: 1, m: 100, in: 2.54, ft: 30.48 };
// Weights. "t" and "tonne" are metric tonnes (1,000 kg); "ton" is the US short ton (2,000 lb), so
// "40 tons" is 80,000 lb and "1,360 t" is about 3,000,000 lb (REQUIREMENTS.md SP-12).
const MASS_TO_KG = { kg: 1, g: 0.001, lb: 0.45359237, lbs: 0.45359237, t: 1000, ton: 907.18474 };
const UNIT_WORDS = {
    inches: 'in', inch: 'in', feet: 'ft', foot: 'ft', lbs: 'lb', pounds: 'lb', pound: 'lb',
    tonne: 't', tonnes: 't', tons: 'ton', kilograms: 'kg', kilogram: 'kg', kgs: 'kg',
};

/**
 * A number as authors write it: "80,000", "1,360", "3,000,000.5", "-2.5". Thousands separators are
 * commas in groups of three; anything else (like "1,36") is not a number. Returns null when it isn't one.
 */
export function parseNumber(text) {
    const s = String(text ?? '').trim();
    if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(s)) return Number(s.replace(/,/g, ''));
    if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
    return null;
}

/**
 * Parse a measurement like "182 cm", "1.8 m", "6 ft", "5'11\"", "5 ft 11 in", "70 kg", "80,000 lb",
 * "1,360 t", "40 tons". Returns { value, unit, metric, metricUnit } or null if it isn't a measurement.
 */
export function parseMeasurement(text) {
    const s = String(text ?? '').trim();
    if (!s) return null;
    let m = s.match(/^(\d+(?:\.\d+)?)\s*(?:ft|feet|foot|')\s*(\d+(?:\.\d+)?)\s*(?:in|inches|inch|"|'')?$/i);
    if (m) {
        const cm = Number(m[1]) * 30.48 + Number(m[2]) * 2.54;
        return { value: s, unit: 'ft-in', metric: round1(cm), metricUnit: 'cm' };
    }
    m = s.match(/^(-?[\d,]+(?:\.\d+)?)\s*([a-z]+)$/i);
    if (!m) return null;
    const num = parseNumber(m[1]);
    if (num === null) return null;
    let unit = m[2].toLowerCase();
    unit = UNIT_WORDS[unit] ?? unit;
    if (Object.hasOwn(LENGTH_TO_CM, unit)) {
        return { value: num, unit, metric: round1(num * LENGTH_TO_CM[unit]), metricUnit: 'cm' };
    }
    if (Object.hasOwn(MASS_TO_KG, unit)) {
        if (unit === 'lbs') unit = 'lb';
        return { value: num, unit, metric: round1(num * MASS_TO_KG[unit]), metricUnit: 'kg' };
    }
    return null;
}

/** A measurement's weight in lb, or null when it isn't a weight. */
export function weightLb(m) {
    if (!m || m.metricUnit !== 'kg' || typeof m.metric !== 'number') return null;
    if (m.unit === 'lb' && typeof m.value === 'number') return m.value;
    if (m.unit === 'ton' && typeof m.value === 'number') return m.value * 2000;
    return m.metric / 0.45359237;
}

/** A measurement's length in ft, or null when it isn't a length. */
export function lengthFt(m) {
    if (!m || m.metricUnit !== 'cm' || typeof m.metric !== 'number') return null;
    if (m.unit === 'ft' && typeof m.value === 'number') return m.value;
    return m.metric / 30.48;
}

function round1(n) {
    return Math.round(n * 10) / 10;
}

/** Display a field value in plain text. */
export function formatValue(field) {
    if (!field) return '';
    const v = field.value;
    if (Array.isArray(v)) {
        return v.map(x => (x && typeof x === 'object' && 'what' in x) ? `${x.what} (${x.where})` : String(x)).join(', ');
    }
    if (v && typeof v === 'object') {
        // A body variation: each measurement's own difference from its body plan's usual size.
        const parts = Object.entries(v).filter(([, x]) => typeof x === 'number' && Number.isFinite(x))
            .map(([k, x]) => `${k.replace(/_/g, ' ')} ${x >= 0 ? '+' : '−'}${Math.abs(Math.round(x * 1000) / 10)}%`);
        return parts.length ? parts.join(', ') : 'none';
    }
    if (field.unit && field.unit !== 'ft-in') return `${v} ${field.unit}`;
    return String(v);
}
