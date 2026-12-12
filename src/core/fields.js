// Field rules, value parsing and source priority for Character Object fields.

/** Where a value came from. Higher wins against rolls; see canOverwrite(). */
export const SOURCES = Object.freeze(['roll', 'story', 'you']);
const SOURCE_RANK = { roll: 0, story: 1, you: 2 };

export function isSource(src) {
    return Object.hasOwn(SOURCE_RANK, src);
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
 * Can a value from `incoming` source replace the current value?
 * - Rolls never overwrite story or you.
 * - Ordinary story updates never overwrite you... except on changeable fields, where the
 *   story moves things on over time (clothes, hair).
 * - You always win.
 * Fixed fields are additionally guarded by the change type (see roster.js).
 */
export function canOverwrite(current, incoming, rule) {
    if (!current) return true;
    if (incoming === 'you') return true;
    if (incoming === 'roll') return current.src === 'roll';
    if (incoming === 'story') {
        if (rule.kind === 'changeable') return true;
        return current.src !== 'you';
    }
    return false;
}

const LENGTH_TO_CM = { mm: 0.1, cm: 1, m: 100, in: 2.54, ft: 30.48 };
const MASS_TO_KG = { kg: 1, g: 0.001, lb: 0.45359237, lbs: 0.45359237 };

/**
 * Parse a measurement like "182 cm", "1.8 m", "6 ft", "5'11\"", "5 ft 11 in", "70 kg".
 * Returns { value, unit, metric, metricUnit } or null if it isn't a measurement.
 */
export function parseMeasurement(text) {
    const s = String(text ?? '').trim();
    if (!s) return null;
    let m = s.match(/^(\d+(?:\.\d+)?)\s*(?:ft|feet|foot|')\s*(\d+(?:\.\d+)?)\s*(?:in|inches|inch|"|'')?$/i);
    if (m) {
        const cm = Number(m[1]) * 30.48 + Number(m[2]) * 2.54;
        return { value: s, unit: 'ft-in', metric: round1(cm), metricUnit: 'cm' };
    }
    m = s.match(/^(-?\d+(?:\.\d+)?)\s*(mm|cm|m|in|inches|inch|ft|feet|foot|kg|g|lb|lbs)$/i);
    if (!m) return null;
    const num = Number(m[1]);
    let unit = m[2].toLowerCase();
    if (unit === 'inches' || unit === 'inch') unit = 'in';
    if (unit === 'feet' || unit === 'foot') unit = 'ft';
    if (Object.hasOwn(LENGTH_TO_CM, unit)) {
        return { value: num, unit, metric: round1(num * LENGTH_TO_CM[unit]), metricUnit: 'cm' };
    }
    if (Object.hasOwn(MASS_TO_KG, unit)) {
        return { value: num, unit, metric: round1(num * MASS_TO_KG[unit]), metricUnit: 'kg' };
    }
    return null;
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
