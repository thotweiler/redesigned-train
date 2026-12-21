// In-story changes to spaces (REQUIREMENTS.md SP-15a to SP-15e, US-31; Phase 3, v0.5.13). Pure.
//
// A space can be remodeled, damaged or destroyed in the story. Each change is one field of one space: a
// core input (F-19a, status included, SP-15c) or an open field. Changes belong to the chat: they are stored
// on the message that reported them (S-10a, the player's message for the utility call, the latest message
// for a hand change) and laid over the space each rebuild, in chat order, so deleting that message takes
// the change away. They never touch the library copy or the profiles file the space came from (SP-15a);
// "Save to setting" copies a changed space to the library only when the player clicks it (SP-15e).
//
// The utility call changes only word values: status, light, ventilation and open fields; a number (a size,
// an opening, a load limit) changes only by hand (SP-15b, SP-15d, U-14). Hand values are written the way a
// [story-engine space] block writes them ("floor length: 20 ft", "openings: door 3 ft x 7 ft").
//
// slice.spaceChanges: [{ at, ref: { type: 'library', id } | { type: 'improvised', key }, name, field, value,
//                        parsed, cause, byHand, changeId }]   in chat order

import { isPlainObject } from '../util.js';
import { freeTextProblems, LIGHT, readSpaceKey, SPACE_STATUSES, VENTILATION } from '../profile-keys.js';
import { normalizeFieldName } from '../fields.js';
import { placeIndex, placeKey } from './locate.js';
import { reportKey } from './resolve.js';

/** Fields the utility call may change with a word (SP-15b). */
const WORD_FIELDS = Object.freeze({
    status: { label: 'status', words: SPACE_STATUSES },
    light: { label: 'light', words: LIGHT },
    ventilation: { label: 'ventilation', words: VENTILATION },
});

/** Core inputs that change only by hand (SP-15d): field -> its label and where it lives in a filled space. */
const HAND_FIELDS = Object.freeze({
    floor_length: { label: 'floor length', core: 'floorLength' },
    floor_width: { label: 'floor width', core: 'floorWidth' },
    ceiling_height: { label: 'ceiling height', core: 'ceilingHeight' },
    openings: { label: 'openings', core: 'openings' },
    surfaces: { label: 'surfaces', core: 'surfaces' },
    sightline_blockers: { label: 'sightline blockers', core: 'sightlineBlockers' },
    fixed_objects: { label: 'fixed objects', core: 'fixedObjects' },
    accommodations: { label: 'accommodations', core: 'accommodations' },
    built_for: { label: 'built for', top: 'builtFor' },
    region: { label: 'region', top: 'region' },
});

/** Every core input a space change can name, as a block writes it. */
export const SPACE_CHANGE_FIELDS = Object.freeze([...Object.values(WORD_FIELDS), ...Object.values(HAND_FIELDS)].map(f => f.label));

export const SPACE_CHANGES_PROMPT = '"spaceChanges": [{"spaceId": "<a library space id, or a place\'s name as listed under Places this chat improvised>", "field": "<field>", "value": "<word>", "cause": "<what changed the place, one sentence of 15 words or fewer>"}] only when the player\'s new message or a narrator reply damages, destroys, repairs or changes a place itself (a fire guts the cabin, the lights go out, a window is smashed open). Fields: "status" (intact, damaged or destroyed), "light" (dark, dim, normal or bright), "ventilation" (sealed, still, normal, strong or open air), or one of the current space\'s own fields as listed, with a word for its new value. Never a number: sizes change only by hand. Leave it out when no place changes.';

const fieldKey = (f) => normalizeFieldName(String(f ?? '').trim().toLowerCase());
const hasDigit = (s) => /\d/.test(String(s));

/** The space a change names: a library id or name, or an improvised place's name (SP-3a matching). */
export function resolveSpaceRef(spaceId, { state, setting, library }) {
    const raw = typeof spaceId === 'string' ? spaceId.trim() : '';
    if (!raw) return null;
    if (raw.startsWith('improvised:')) return { type: 'improvised', key: raw.slice('improvised:'.length) };
    if (library?.[raw]) return { type: 'library', id: raw, name: library[raw].name };
    const index = placeIndex(setting, library);
    const libId = index.spaces.get(placeKey(raw));
    if (libId && library?.[libId]) return { type: 'library', id: libId, name: library[libId].name };
    const imps = state?.setting?.improvised ?? {};
    const key = reportKey(raw, index);
    if (imps[key]) return { type: 'improvised', key, name: imps[key].name };
    // A place being improvised on this same turn: its key is known before it is built.
    return key ? { type: 'improvised', key, name: raw } : null;
}

/** The filled space a ref names in the state now, or null. */
function spaceOf(ref, state, library) {
    if (ref?.type === 'library') return library?.[ref.id] ?? null;
    if (ref?.type === 'improvised') return state?.setting?.improvised?.[ref.key]?.space ?? null;
    return null;
}

/** The open fields a space has or its setting defines for it. */
function openFieldsOf(space, setting) {
    const out = new Set(Object.keys(space?.open ?? {}));
    for (const k of Object.keys(setting?.spaceFields ?? {})) out.add(k);
    const kind = space?.spaceKind ? setting?.spaceKinds?.[space.spaceKind] : null;
    for (const k of Object.keys(kind?.fields ?? {})) out.add(k);
    return out;
}

/**
 * Check one space change from plain values. `byHand` allows the hand-only core inputs (SP-15d).
 * @returns {{ ok: true, data } | { ok: false, reason }}
 */
export function checkSpaceChange(item, ctx, { byHand = false } = {}) {
    if (!isPlainObject(item)) return { ok: false, reason: 'A space change is an object with "spaceId", "field", "value" and "cause".' };
    const ref = resolveSpaceRef(item.spaceId, ctx);
    if (!ref) return { ok: false, reason: `"${item.spaceId ?? ''}" isn't a space in this chat.` };
    const space = spaceOf(ref, ctx.state, ctx.library);
    const name = space?.name ?? ref.name ?? item.spaceId;
    const field = fieldKey(item.field);
    let rawValue = typeof item.value === 'number' ? String(item.value) : typeof item.value === 'string' ? item.value.trim() : '';
    if (!field) return { ok: false, reason: `The change to ${name} names no field.` };
    if (!rawValue) return { ok: false, reason: `The change to ${name}'s ${String(item.field).trim()} has no value.` };
    let parsed;
    let label;
    if (WORD_FIELDS[field]) {
        const f = WORD_FIELDS[field];
        label = f.label;
        const w = rawValue.toLowerCase();
        if (!f.words.includes(w)) return { ok: false, reason: `"${rawValue}" isn't a ${f.label} word (${f.words.join(', ')}).` };
        parsed = { core: { [field]: w } };
        rawValue = w;
    } else if (HAND_FIELDS[field]) {
        const f = HAND_FIELDS[field];
        label = f.label;
        if (!byHand) return { ok: false, reason: `${name}'s ${f.label} changes only by hand: the utility call changes words, never numbers or lists.` };
        if (f.top === 'region') {
            const r = ctx.setting?.regions?.[rawValue] ?? Object.values(ctx.setting?.regions ?? {}).find(x => placeKey(x.name) === placeKey(rawValue));
            if (!r) return { ok: false, reason: `"${rawValue}" isn't a region of this setting (${Object.keys(ctx.setting?.regions ?? {}).join(', ')}).` };
            parsed = { top: { region: r.id } };
        } else if (f.top === 'builtFor') {
            const sizes = ctx.setting?.rules?.sizeClasses ?? {};
            const c = sizes[rawValue] ?? Object.values(sizes).find(x => String(x.name ?? '').toLowerCase() === rawValue.toLowerCase());
            if (!c) return { ok: false, reason: `"${rawValue}" isn't a size class of this setting (${Object.keys(sizes).join(', ')}).` };
            parsed = { top: { builtFor: c.id, builtForWeight: c.reference ?? null } };
        } else {
            const data = { core: {}, open: {}, emitters: [] };
            const problems = [];
            readSpaceKey(data, field, rawValue, (text, level = 'error') => problems.push({ text, level }));
            const errors = problems.filter(p => p.level !== 'warn');
            if (errors.length || data.core[f.core] === undefined) return { ok: false, reason: errors.map(p => p.text).join(' ') || `"${rawValue}" isn't a value for ${f.label}.` };
            if (f.core === 'accommodations') {
                const known = ctx.setting?.rules?.accommodations ?? {};
                const bad = data.core.accommodations.filter(a => !known[a]);
                if (bad.length) return { ok: false, reason: `${bad.map(a => `"${a}"`).join(', ')} ${bad.length === 1 ? "isn't an accommodation" : "aren't accommodations"} of this setting (${Object.keys(known).join(', ') || 'none defined'}).` };
            }
            parsed = { core: { [f.core]: data.core[f.core] } };
        }
    } else {
        // An open field (F-21): one the space has, or its setting or space kind defines.
        if (space && !openFieldsOf(space, ctx.setting).has(field)) {
            const have = [...openFieldsOf(space, ctx.setting)].map(k => k.replace(/_/g, ' '));
            return { ok: false, reason: `"${String(item.field).trim()}" isn't a field of ${name}${have.length ? ` (its fields: ${have.join(', ')})` : ''}.` };
        }
        label = field.replace(/_/g, ' ');
        if (!byHand && hasDigit(rawValue)) return { ok: false, reason: `${name}'s ${label}: "${rawValue}" has a number, and numbers change only by hand.` };
        const problems = freeTextProblems(rawValue);
        if (problems.length) return { ok: false, reason: `${name}'s ${label}: "${rawValue}" was refused: ${problems.join('; ')}.` };
        parsed = { open: { [field]: rawValue } };
    }
    let cause = null;
    let causeNote = null;
    if (item.cause !== undefined && item.cause !== null && String(item.cause).trim() !== '') {
        const text = String(item.cause).trim().replace(/\s+/g, ' ');
        const problems = freeTextProblems(text);
        if (problems.length) causeNote = `the cause was left out: ${problems.join('; ')}`;
        else cause = text;
    }
    const plainRef = ref.type === 'library' ? { type: 'library', id: ref.id } : { type: 'improvised', key: ref.key };
    return { ok: true, data: { ref: plainRef, name, field, label, value: rawValue, parsed, cause, byHand: Boolean(byHand) }, causeNote };
}

/** Read the call's `spaceChanges` (US-31). */
export function readSpaceChanges(value, ctx = {}) {
    const res = { changes: [], requests: [], notes: [] };
    if (!Array.isArray(value)) {
        res.notes.push({ level: 'warn', text: 'Space changes: the utility call sent something other than a list, so they were left out.' });
        return res;
    }
    for (const item of value) {
        const r = checkSpaceChange(item, ctx, { byHand: Boolean(ctx.byHand) });
        if (!r.ok) { res.notes.push({ level: 'warn', text: `Space change refused: ${r.reason}` }); continue; }
        if (r.causeNote) res.notes.push({ level: 'warn', text: `Space change to ${r.data.name}: ${r.causeNote}.` });
        res.changes.push({ module: 'spaces', type: 'space.changed', origin: 'request', data: r.data });
    }
    return res;
}

const refId = (ref) => (ref?.type === 'library' ? `library:${ref.id}` : `improvised:${ref?.key}`);

export const SPACE_CHANGE_TYPES = {
    'space.changed': {
        validate(data) {
            if (!isPlainObject(data) || !isPlainObject(data.ref) || !isPlainObject(data.parsed) || typeof data.field !== 'string') return { ok: false, reason: 'A space change needs a space, a field and a value.' };
            if (data.ref.type !== 'library' && data.ref.type !== 'improvised') return { ok: false, reason: 'A space change names a library space or a place this chat improvised.' };
            return { ok: true, data };
        },
        apply(slice, data, ctx) {
            slice.spaceChanges = [...(slice.spaceChanges ?? []), { at: ctx.at ?? -1, ...structuredClone(data), changeId: ctx.changeId ?? null }];
            return slice;
        },
        describe(data) {
            return `${data.name}'s ${data.label} is now ${data.value}${data.byHand ? ' (yours)' : ''}${data.cause ? `: ${String(data.cause).replace(/[.!?]+$/, '')}` : ''}.`;
        },
    },
};

/** Lay one change over a filled space (a copy). */
function applyOne(space, c) {
    const out = structuredClone(space);
    out.core = { ...(out.core ?? {}), ...(c.parsed.core ?? {}) };
    if (c.parsed.open) {
        out.open = { ...(out.open ?? {}), ...c.parsed.open };
        out.openHow = { ...(out.openHow ?? {}), ...Object.fromEntries(Object.keys(c.parsed.open).map(k => [k, 'changed'])) };
    }
    if (c.parsed.top) Object.assign(out, c.parsed.top);
    const how = { ...(out.how ?? {}) };
    for (const k of Object.keys(c.parsed.core ?? {})) how[{ floorLength: 'floor length', floorWidth: 'floor width', ceilingHeight: 'ceiling height', sightlineBlockers: 'sightline blockers', fixedObjects: 'fixed objects' }[k] ?? k] = 'changed';
    if (c.parsed.top?.builtFor) how['built-for size class'] = 'changed';
    out.how = how;
    // The space's size no longer follows its space kind's scale once a size or size class changes by hand.
    if (c.parsed.top?.builtFor) out.scale = null;
    return out;
}

/**
 * The chat's changes to each space, in chat order: ref id -> list.
 * @param {Array} changes   slice.spaceChanges
 */
export function changesBySpace(changes) {
    const out = new Map();
    for (const c of changes ?? []) {
        const k = refId(c.ref);
        if (!out.has(k)) out.set(k, []);
        out.get(k).push(c);
    }
    return out;
}

/** A space with this chat's changes laid over it, in chat order; `changed` lists them for the panel. */
export function withChanges(space, list) {
    if (!space || !list?.length) return space;
    let out = space;
    for (const c of list) out = applyOne(out, c);
    out.changed = list.map(c => ({ at: c.at, field: c.label, value: c.value, cause: c.cause ?? null, byHand: Boolean(c.byHand), changeId: c.changeId ?? null }));
    return out;
}

export { refId as spaceRefId };
