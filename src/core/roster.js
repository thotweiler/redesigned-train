// Core modules: the roster (Character Objects) and the scene (who is present).
//
// Character Object (v1):
// {
//   id, v: 1, name, aliases: [],
//   tier: 'extra' | 'rolled' | 'hand-written' | 'persona',
//   origin: { how: 'requested'|'rolled'|'extra'|'promoted'|'clock'|'by-hand'|'hand-written'|'persona', turn },
//   castRef: { cast, template } | null,
//   fields: { [name]: { value, unit?, metric?, metricUnit?, src: 'you'|'story'|'roll', turn } }
// }
// Body plan is the field `body_plan`, and body features the field `features`
// ([{ what, where }]), so the same fixed/changeable/change-event rules apply to them.

import { canOverwrite, fieldRule, formatValue, isSource, normalizeFieldName, parseMeasurement } from './fields.js';
import { isPlainObject } from './util.js';

export const CHARACTER_VERSION = 1;
const TIERS = new Set(['extra', 'rolled', 'hand-written', 'persona']);

function charName(ctx, id) {
    return ctx.state.roster.characters[id]?.name ?? id;
}

function normalizeFields(fields, src, turn) {
    const out = {};
    for (const [k, f] of Object.entries(fields ?? {})) {
        const key = normalizeFieldName(k);
        if (!key) continue;
        const entry = isPlainObject(f) && 'value' in f ? { ...f } : { value: f };
        entry.src = isSource(entry.src) ? entry.src : src;
        entry.turn = entry.turn ?? turn ?? null;
        out[key] = entry;
    }
    return out;
}

function fieldEntry(data, src, turn) {
    const e = { value: data.value, src, turn: turn ?? null };
    if (data.unit !== undefined) e.unit = data.unit;
    if (data.metric !== undefined) e.metric = data.metric;
    if (data.metricUnit !== undefined) e.metricUnit = data.metricUnit;
    return e;
}

function checkTarget(data, ctx) {
    if (!data || typeof data.char !== 'string') return 'No character was named.';
    if (!ctx.state.roster.characters[data.char]) return `There is no character with id ${data.char} (it may have been removed or undone).`;
    if (!normalizeFieldName(data.field)) return 'No field was named.';
    if (data.value === undefined || data.value === null || data.value === '') return 'The new value is empty.';
    return null;
}

/**
 * A trait that holds a measurement (it has a unit) only takes a measurement. A bare number takes
 * the trait's own unit ("40" for a height in cm becomes 40 cm); a height in feet and inches needs
 * a unit, because "6" could mean anything. Anything else is refused with an example.
 */
function fitMeasurement(data, ctx, field) {
    const current = ctx.state.roster.characters[data.char]?.fields[field];
    if (!current || current.unit === undefined || current.metric === undefined) return { ok: true, data };
    if (data.unit !== undefined && data.metric !== undefined) return { ok: true, data };
    const raw = String(data.value ?? '').trim();
    const label = `${charName(ctx, data.char)}'s ${field.replace(/_/g, ' ')}`;
    const parsed = parseMeasurement(raw);
    if (parsed) return { ok: true, data: { ...data, ...parsed } };
    if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
        if (current.unit === 'ft-in') {
            return { ok: false, reason: `${label} is in feet and inches. Add a unit, for example 5'9" or 175 cm.` };
        }
        const withUnit = parseMeasurement(`${raw} ${current.unit}`);
        if (withUnit) return { ok: true, data: { ...data, ...withUnit } };
    }
    const example = current.unit === 'ft-in' ? '5\'9"' : `${current.value} ${current.unit}`;
    return { ok: false, reason: `${label} is a measurement (${formatValue(current)}). Give a number with a unit, for example ${example}.` };
}

export const rosterModule = {
    id: 'roster',
    version: 1,
    name: 'Characters',
    core: true,
    slice: 'roster',
    initialState: () => ({ characters: {} }),
    changes: {
        'character.create': {
            validate(data, ctx) {
                if (!isPlainObject(data) || typeof data.id !== 'string' || !data.id) return { ok: false, reason: 'A new character needs an id.' };
                if (ctx.state.roster.characters[data.id]) return { ok: false, reason: `A character with id ${data.id} already exists.` };
                if (typeof data.name !== 'string' || !data.name.trim()) return { ok: false, reason: 'A new character needs a name.' };
                const tier = TIERS.has(data.tier) ? data.tier : 'extra';
                return { ok: true, data: { ...data, name: data.name.trim(), tier } };
            },
            apply(slice, data, ctx) {
                const src = isSource(data.src) ? data.src : 'you';
                slice.characters[data.id] = {
                    id: data.id,
                    v: CHARACTER_VERSION,
                    name: data.name,
                    aliases: Array.isArray(data.aliases) ? data.aliases.map(String) : [],
                    tier: data.tier,
                    origin: { how: data.origin?.how ?? 'by-hand', turn: ctx.turn ?? null },
                    castRef: data.castRef ?? null,
                    fields: normalizeFields(data.fields, src, ctx.turn),
                };
                return slice;
            },
            describe(data) {
                const n = Object.keys(data.fields ?? {}).length;
                return `New character: ${data.name} (${data.tier}${n ? `, ${n} trait${n === 1 ? '' : 's'}` : ''}).`;
            },
        },

        // You set a trait by hand, or the dice fill one in. Rolls never replace what you or the
        // story set.
        'field.set': {
            validate(data, ctx) {
                const problem = checkTarget(data, ctx);
                if (problem) return { ok: false, reason: problem };
                const src = data.src === 'roll' ? 'roll' : 'you';
                const field = normalizeFieldName(data.field);
                const current = ctx.state.roster.characters[data.char].fields[field];
                const rule = fieldRule(ctx.rules, field);
                if (!canOverwrite(current, src, rule)) {
                    return { ok: false, reason: `The dice can't replace ${charName(ctx, data.char)}'s ${field.replace(/_/g, ' ')}: it was already set by ${current.src === 'you' ? 'you' : 'the story'}.` };
                }
                const m = fitMeasurement(data, ctx, field);
                if (!m.ok) return m;
                return { ok: true, data: { ...m.data, field, src } };
            },
            apply(slice, data, ctx) {
                slice.characters[data.char].fields[data.field] = fieldEntry(data, data.src, ctx.turn);
                return slice;
            },
            describe(data, ctx) {
                const who = charName(ctx, data.char);
                const how = data.src === 'roll' ? 'rolled' : 'set by you';
                return `${who}: ${data.field.replace(/_/g, ' ')} ${how} to ${formatValue(data)}.`;
            },
        },

        // An ordinary update established by the story. Allowed on changeable traits at any time,
        // and on fixed traits only to fill one in for the first time. Never changes an existing
        // fixed trait: that needs a change event.
        'field.update': {
            validate(data, ctx) {
                const problem = checkTarget(data, ctx);
                if (problem) return { ok: false, reason: problem };
                const field = normalizeFieldName(data.field);
                const current = ctx.state.roster.characters[data.char].fields[field];
                const rule = fieldRule(ctx.rules, field);
                if (rule.kind === 'fixed' && current) {
                    return { ok: false, reason: `Ignored: ${charName(ctx, data.char)}'s ${field.replace(/_/g, ' ')} is a fixed trait (${formatValue(current)}). The narrator described it differently, but fixed traits only change through a deliberate change event.` };
                }
                if (!canOverwrite(current, 'story', rule)) {
                    return { ok: false, reason: `The story can't replace ${charName(ctx, data.char)}'s ${field.replace(/_/g, ' ')}: you set it.` };
                }
                const m = fitMeasurement(data, ctx, field);
                if (!m.ok) return m;
                return { ok: true, data: { ...m.data, field } };
            },
            apply(slice, data, ctx) {
                slice.characters[data.char].fields[data.field] = fieldEntry(data, 'story', ctx.turn);
                return slice;
            },
            describe(data, ctx) {
                return `${charName(ctx, data.char)}: ${data.field.replace(/_/g, ' ')} is now ${formatValue(data)} (from the story).`;
            },
        },

        // A deliberate in-story change to a fixed trait (size change, transformation, aging).
        // Only for traits the setting marks as able to change this way.
        'field.changeEvent': {
            highlight: true,
            validate(data, ctx) {
                const problem = checkTarget(data, ctx);
                if (problem) return { ok: false, reason: problem };
                if (typeof data.cause !== 'string' || !data.cause.trim()) {
                    return { ok: false, reason: 'A change event needs a cause (what happened in the story).' };
                }
                const field = normalizeFieldName(data.field);
                const rule = fieldRule(ctx.rules, field);
                if (rule.kind !== 'fixed') {
                    return { ok: false, reason: `${field.replace(/_/g, ' ')} is a changeable trait; it changes with ordinary updates, not change events.` };
                }
                if (!rule.event) {
                    return { ok: false, reason: `This setting doesn't allow ${field.replace(/_/g, ' ')} to change in the story. Only you can change it.` };
                }
                const m = fitMeasurement(data, ctx, field);
                if (!m.ok) return m;
                return { ok: true, data: { ...m.data, field, cause: data.cause.trim() } };
            },
            apply(slice, data, ctx) {
                const prev = slice.characters[data.char].fields[data.field];
                const entry = fieldEntry(data, 'story', ctx.turn);
                entry.changedBy = { cause: data.cause, from: prev ? formatValue(prev) : null };
                slice.characters[data.char].fields[data.field] = entry;
                return slice;
            },
            describe(data, ctx) {
                const prev = ctx.state.roster.characters[data.char]?.fields[data.field];
                return `CHANGE EVENT: ${charName(ctx, data.char)}'s ${data.field.replace(/_/g, ' ')} ${prev ? `changed from ${formatValue(prev)} ` : ''}to ${formatValue(data)}. Cause: ${data.cause}`;
            },
        },

        'character.remove': {
            validate(data, ctx) {
                if (!ctx.state.roster.characters[data?.char]) return { ok: false, reason: `There is no character with id ${data?.char}.` };
                return { ok: true, data };
            },
            apply(slice, data) {
                delete slice.characters[data.char];
                return slice;
            },
            describe(data, ctx) {
                return `Removed ${charName(ctx, data.char)} from the cast list.`;
            },
        },
    },
};

export const sceneModule = {
    id: 'scene',
    version: 1,
    name: 'Scene',
    core: true,
    slice: 'scene',
    reads: ['roster'],
    initialState: () => ({ present: [], location: null }),
    changes: {
        'present.set': {
            validate(data, ctx) {
                const ids = Array.isArray(data?.present) ? data.present : null;
                if (!ids) return { ok: false, reason: 'No list of present characters.' };
                const known = ids.filter(id => ctx.state.roster.characters[id] || String(id).startsWith('p_'));
                const notes = ids.length !== known.length ? ['Some unknown characters were left out.'] : [];
                return { ok: true, data: { present: [...new Set(known)] }, notes };
            },
            apply(slice, data) {
                slice.present = data.present;
                return slice;
            },
            describe(data, ctx) {
                const names = data.present.map(id => charName(ctx, id));
                return names.length ? `Present: ${names.join(', ')}.` : 'Nobody is present.';
            },
        },
    },
};
