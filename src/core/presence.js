// Presence: who is in the scene (the roster), each character's status and whereabouts, where present
// characters stand and how strongly they feel, and the names given to characters known only by a
// description (REQUIREMENTS.md P-1a to P-1e, P-2, P-3, P-5, P-11, P-12, US-6 to US-10, US-34, U-8b, U-18,
// ST-13; line formats LF-2 and LF-3). Owned by the scene module (src/core/roster.js). Pure.
//
// The roster is state, never a guess: the player's character is always present (P-1a); the others are the
// characters the latest present list names (a patch's `present`, the panel's corrections, the chat-start
// marking), plus the characters a request rolled for the reply that introduces them (P-1e), plus the
// unmuted members of a group chat (P-11). Only active characters can be present (P-5).
//
// Every item the utility call reports carries an origin (U-18): "user" when the player's message stated it
// (source "you"), "narrator" when the narrator's reply did (source "story"). An item without one is left
// out. Free text from the call is one sentence of 15 words or fewer with no pronoun or hedge word (I-12a,
// I-12b).

import { CORE_STATUSES, freeTextProblems } from './profile-keys.js';
import { isPlainObject } from './util.js';
import { namedIn } from './display.js';
import { MINUTES_PER_DAY } from './clock.js';
import { normalizePlace } from './spaces/locate.js';

/** Zones (5.3): where a present character is. */
export const ZONE_WORDS = Object.freeze(['across-room', 'out-of-sight']);
/** Intensity words (5.3). */
export const INTENSITY_WORDS = Object.freeze(['calm', 'stirred', 'intense']);

const STATUS_DEFINITIONS = 'active: can be in scenes. away: elsewhere by choice. missing: whereabouts unknown. captured: held against their will. dead: dead.';

/** The prompt entries of the presence fields (U-15). */
export const PRESENCE_PROMPTS = Object.freeze({
    present: '"present": ["<character id>", ...] the full list of characters in the scene after the player\'s new message: the player\'s character and everyone from the character list who is physically there and can see or hear the scene. Report it every time. People who are not in the character list yet are never in it (they are extras or requests).',
    positions: '"positions": [{"id": "<character id>", "zone": "<zone>"}] only for a present character whose place the text states outright: within arm\'s reach of a named character, apart from everyone, or hidden. Leave out a character whose place the text does not state, and leave "positions" out when the player\'s character is alone. Zones: near-<character id>: within arm\'s reach of that character. across-room: in the current space, beyond arm\'s reach of everyone named. out-of-sight: in the current space, hidden from the others.',
    intensity: '"intensity": [{"id": "<character id>", "intensity": "<word>"}] only for a present character whose words or actions in the text show a strong feeling; leave out everyone else, who counts as calm (ordinary feeling). Words: stirred: clearly moved (upset, excited, angry). intense: overwhelmed (rage, panic, elation).',
    status: `"status": [{"characterId": "<id>", "status": "<status>", "cause": "<what happened, one sentence>", "origin": "user" or "narrator"}] when a character's status changes. Statuses: ${STATUS_DEFINITIONS}`,
    whereabouts: '"whereabouts": [{"characterId": "<id>", "place": "<a library space id, a region id, or a few lowercase words such as at work>", "origin": "user" or "narrator"}] when the text says where a character who is not in the scene is or is going.',
    names: '"names": [{"characterId": "<id>", "name": "<the name>", "origin": "user" or "narrator"}] when the text gives a name to a character listed as "no name yet".',
});


const lower = (s) => String(s ?? '').trim().toLowerCase();

/** A status word's core status (5.3): a core status, or a setting status that counts as one. */
export function coreStatus(word, setting) {
    const w = lower(word);
    if (CORE_STATUSES.includes(w)) return w;
    const core = setting?.rules?.statuses?.[w];
    return CORE_STATUSES.includes(core) ? core : null;
}

/** Every status word the setting knows: the core statuses and the setting's own. */
export function statusWords(setting) {
    return [...CORE_STATUSES, ...Object.keys(setting?.rules?.statuses ?? {})];
}

/** The player's character, or null. */
export function playerOf(state) {
    return Object.values(state?.roster?.characters ?? {}).find(c => c.madeFrom === 'persona') ?? null;
}

/** A character's tier as code uses it now (PR-2a, PR-2c): the profile's tier, else by where it came from. */
export function tierOf(c) {
    if (!c || c.madeFrom === 'persona') return null;
    if (c.profile?.tier) return c.profile.tier;
    return c.madeFrom === 'invented' ? 'extra' : 'major';
}

/** A character's status now: the latest reported or hand-set status, else the profile's, else active. */
export function statusOf(state, c, setting = null) {
    if (!c) return null;
    const rep = state?.scene?.status?.[c.id];
    const word = rep?.status ?? c.profile?.status ?? 'active';
    return { word, core: coreStatus(word, setting) ?? 'active', src: rep?.src ?? (c.profile?.status ? 'authored' : 'default'), cause: rep?.cause ?? null, at: rep?.at ?? null };
}

const isActive = (state, c, setting) => statusOf(state, c, setting)?.core === 'active';

/**
 * Whether the roster is in use: a patch or a hand change has set it, or the chat is a group chat (P-11). A chat
 * that never set it plays as before Phase 3: no [Present] or [Absent] line, and the character strip shows who
 * each reply names. `utilityOn` counts the roster as in use for the utility call's own lists.
 */
export function rosterInUse(state, { utilityOn = false } = {}) {
    return Boolean(utilityOn || state?.scene?.rosterSet || state?.group);
}

/**
 * The roster now (P-1a, P-1e, P-5, P-11): the player's character first, then the group chat's unmuted
 * members, then the characters the latest present list names, each only when active.
 * @returns {string[]} character ids
 */
export function rosterIds(state, setting = null) {
    const chars = state?.roster?.characters ?? {};
    const player = playerOf(state);
    const out = player ? [player.id] : [];
    const add = (id) => {
        const c = chars[id];
        if (!c || out.includes(id) || c.madeFrom === 'persona') return;
        if (!isActive(state, c, setting)) return;
        out.push(id);
    };
    for (const m of state?.group?.members ?? []) if (!m.muted && m.id) add(m.id);
    const muted = new Set((state?.group?.members ?? []).filter(m => m.muted).map(m => m.id));
    for (const id of state?.scene?.present ?? []) if (!muted.has(id)) add(id);
    return out;
}

/**
 * The roster for one reply (the in-chat character strip): the latest present list before that reply, with
 * the statuses as they were then. Null when the roster was never set by then.
 */
export function rosterAt(state, replyIdx, setting = null) {
    const tl = state?.scene?.timeline ?? [];
    let entry = null;
    for (const e of tl) if (e.at < replyIdx) entry = e;
    const chars = state?.roster?.characters ?? {};
    const out = [];
    const muted = new Set((state?.group?.members ?? []).filter(m => m.muted).map(m => m.id));
    for (const m of state?.group?.members ?? []) if (!m.muted && m.id && chars[m.id] && !out.includes(m.id)) out.push(m.id);
    if (!entry) return state?.group ? out : null;
    for (const id of entry.present) if (chars[id] && !muted.has(id) && !entry.inactive.includes(id) && !out.includes(id)) out.push(id);
    return out;
}

// ---- Whereabouts and schedules (P-3) -----------------------------------------------------------

/** The in-world minute of message `at`: the clock of the latest reply before or at it, or null. */
function clockAt(clock, at) {
    let best = null;
    for (const [k, v] of Object.entries(clock?.byReply ?? {})) {
        const i = Number(k);
        if (i <= at && (best === null || i > best.i)) best = { i, abs: v.abs };
    }
    return best?.abs ?? null;
}

/**
 * P-3 (decided 2026-12-14): a reported whereabouts beats the schedule until the in-world clock enters the next
 * time of day the character's schedule names. True when that has happened between `from` and `to`.
 */
export function scheduleTookOver(schedule, timesOfDay, from, to) {
    if (!schedule || from === null || to === null || !(to > from)) return false;
    for (const t of Object.keys(schedule)) {
        const r = timesOfDay?.[t];
        if (!r) continue;
        const startOfDay = Math.floor(from / MINUTES_PER_DAY) * MINUTES_PER_DAY;
        let next = startOfDay + r.from;
        if (next <= from) next += MINUTES_PER_DAY;
        if (next <= to) return true;
    }
    return false;
}

/**
 * Where an absent character is now (P-3): a reported or hand-set whereabouts until the schedule takes over;
 * else the schedule's place for the time of day now; else the profile's whereabouts; else unknown.
 * @returns {{ place: string|null, how: 'reported'|'schedule'|'profile'|'unknown', ref?: object }}
 */
export function whereaboutsOf(state, c, { setting = null, library = {} } = {}) {
    if (!c) return { place: null, how: 'unknown' };
    const rep = state?.scene?.whereabouts?.[c.id];
    const schedule = c.profile?.schedule ?? null;
    const now = state?.clock?.now ?? null;
    const timesOfDay = setting?.rules?.timesOfDay ?? {};
    if (rep && rep.place) {
        const from = clockAt(state?.clock, rep.at ?? -1);
        const expired = schedule && Object.keys(schedule).length && now ? scheduleTookOver(schedule, timesOfDay, from, now.abs) : false;
        if (!expired) return { place: placeName(rep, setting, library), how: 'reported', src: rep.src };
    }
    const tod = now?.timeOfDay ?? null;
    if (schedule && tod && schedule[tod]) return { place: schedule[tod], how: 'schedule' };
    if (c.profile?.whereabouts) return { place: c.profile.whereabouts, how: 'profile' };
    return { place: null, how: 'unknown' };
}

function placeName(rep, setting, library) {
    if (rep.ref?.type === 'library') return library?.[rep.ref.id]?.name ?? rep.place;
    if (rep.ref?.type === 'region') return setting?.regions?.[rep.ref.id]?.name ?? rep.place;
    return rep.place;
}

// ---- Reading the utility call's fields ---------------------------------------------------------

/** The source an item's origin gives (U-18); null when it has none. A hand patch (U-19) defaults to "user". */
function sourceOf(item, ctx) {
    const o = lower(item?.origin);
    if (o === 'user') return 'you';
    if (o === 'narrator') return ctx.byHand ? 'you' : 'story';
    return ctx.byHand ? 'you' : null;
}

const charName = (ctx, id) => ctx.state.roster.characters[id]?.name ?? id;

/** Free text from the call: one sentence of 15 words or fewer, no pronoun, no hedge word (I-12a, I-12b). */
function freeText(text) {
    const s = typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : '';
    if (!s) return { ok: false, why: 'it is empty' };
    const problems = freeTextProblems(s);
    return problems.length ? { ok: false, why: problems.join('; ') } : { ok: true, text: s };
}

/** Whether a patch's space is a move away from the current space (P-1c). */
export function patchMoves(patch, state) {
    const sp = patch?.space;
    if (!isPlainObject(sp)) return false;
    const cur = state?.setting?.current ?? null;
    if (typeof sp.libraryId === 'string' && sp.libraryId) return !(cur?.ref?.type === 'library' && cur.ref.id === sp.libraryId);
    if (typeof sp.name === 'string' && sp.name.trim()) {
        const curName = cur?.space?.name ?? state?.setting?.improvised?.[cur?.ref?.key]?.name ?? cur?.name ?? null;
        return !(curName && normalizePlace(curName) === normalizePlace(sp.name));
    }
    return false;
}

/**
 * US-6: the full list of characters in the scene after the player's message. Read on every patch, even when
 * the field is missing: a patch that moves the player's character with no list leaves the player's character
 * alone there (P-1c).
 */
export function readPresent(value, ctx) {
    const res = { changes: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (value === undefined || value === null) {
        if (patchMoves(ctx.patch, ctx.state)) {
            res.changes.push({ module: 'scene', type: 'present.set', origin: 'reading', data: { present: [], why: 'moved' } });
            note('info', 'Present: the player\'s character goes somewhere new and the utility model named nobody else there, so only the player\'s character is present.');
        }
        return res;
    }
    if (!Array.isArray(value)) { note('warn', 'Present: the utility call sent something other than a list, so who is present did not change.'); return res; }
    const chars = ctx.state.roster.characters;
    const ids = [];
    for (const raw of value) {
        const id = typeof raw === 'string' ? raw.trim() : '';
        if (!id) { note('warn', 'Present: one entry was not a character id, so it was left out.'); continue; }
        const c = chars[id];
        if (!c) { note('warn', `Present: "${id.slice(0, 40)}" isn't a character id in this chat, so it was left out.`); continue; }
        if (c.madeFrom === 'persona') continue;
        if (!ids.includes(id)) ids.push(id);
    }
    res.changes.push({ module: 'scene', type: 'present.set', origin: 'reading', data: { present: ids } });
    note('info', `Present: ${ids.length ? ids.map(id => charName(ctx, id)).join(', ') : 'nobody but the player\'s character'}.`);
    return res;
}

/** US-7: where present characters stand. */
export function readPositions(value, ctx) {
    const res = { changes: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (!Array.isArray(value)) { note('warn', 'Positions: the utility call sent something other than a list, so they were left out.'); return res; }
    const chars = ctx.state.roster.characters;
    const out = {};
    // Who else is in the scene after this patch: its present list (or the roster when it has none), plus the
    // extras and requested characters it brings in. A character with nobody else there has no position.
    const p = ctx.patch ?? {};
    const present = new Set(Array.isArray(p.present) ? p.present.filter(id => typeof id === 'string' && chars[id]) : rosterIds(ctx.state));
    const player = playerOf(ctx.state);
    if (player) present.add(player.id);
    const arriving = (Array.isArray(p.extras) ? p.extras.filter(x => isPlainObject(x) && x.present === true).length : 0)
        + (Array.isArray(p.requests) ? p.requests.filter(x => isPlainObject(x) && x.present !== false).length : 0);
    value.forEach((item, i) => {
        const tag = `Position ${i + 1}`;
        if (!isPlainObject(item) || typeof item.id !== 'string' || !chars[item.id]) { note('warn', `${tag} doesn't name a character id of this chat, so it was left out.`); return; }
        if (!arriving && ![...present].some(id => id !== item.id)) { note('info', `${tag}: nobody else is in the scene with ${charName(ctx, item.id)}, so no position was kept.`); return; }
        const zone = lower(item.zone);
        const near = zone.startsWith('near-') ? item.zone.trim().slice(5) : null;
        if (near !== null) {
            if (!chars[near]) { note('warn', `${tag}: "${String(item.zone).slice(0, 40)}" names no character id of this chat, so ${charName(ctx, item.id)}'s position was left out.`); return; }
            if (near === item.id) { note('warn', `${tag}: ${charName(ctx, item.id)} can't be near ${charName(ctx, item.id)}, so it was left out.`); return; }
            out[item.id] = `near-${near}`;
            return;
        }
        if (!ZONE_WORDS.includes(zone)) { note('warn', `${tag}: "${String(item.zone ?? '').slice(0, 40)}" isn't a zone (near-<id>, across-room, out-of-sight), so it was left out.`); return; }
        out[item.id] = zone;
    });
    if (!Object.keys(out).length) return res;
    res.changes.push({ module: 'scene', type: 'positions.set', origin: 'reading', data: { positions: out } });
    return res;
}

/**
 * US-8: how strongly each present character feels now. Only stirred and intense are listed; a present
 * character left out is calm (decided 2026-12-19), so every patch replaces the turn's feelings, and a
 * patch with no list means everyone is calm. A reported "calm" is the same as leaving the character out.
 */
export function readIntensity(value, ctx) {
    const res = { changes: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (value === undefined || value === null) value = [];
    if (!Array.isArray(value)) { note('warn', 'Intensity: the utility call sent something other than a list, so the feelings did not change.'); return res; }
    const chars = ctx.state.roster.characters;
    const out = {};
    value.forEach((item, i) => {
        const tag = `Intensity ${i + 1}`;
        if (!isPlainObject(item) || typeof item.id !== 'string' || !chars[item.id]) { note('warn', `${tag} doesn't name a character id of this chat, so it was left out.`); return; }
        const w = lower(item.intensity);
        if (!INTENSITY_WORDS.includes(w)) { note('warn', `${tag}: "${String(item.intensity ?? '').slice(0, 30)}" isn't calm, stirred or intense, so ${charName(ctx, item.id)}'s was left out.`); return; }
        if (w !== 'calm') out[item.id] = w;
    });
    const before = ctx.state.scene?.intensity ?? {};
    if (!Object.keys(out).length && !Object.keys(before).length) return res;
    res.changes.push({ module: 'scene', type: 'intensity.set', origin: 'reading', data: { intensity: out } });
    return res;
}

/** US-9: a character's status changes. */
export function readStatus(value, ctx) {
    const res = { changes: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (!Array.isArray(value)) { note('warn', 'Status: the utility call sent something other than a list, so no status changed.'); return res; }
    value.forEach((item, i) => {
        const tag = `Status ${i + 1}`;
        if (!isPlainObject(item)) { note('warn', `${tag} was not an object, so it was left out.`); return; }
        const id = typeof item.characterId === 'string' ? item.characterId : '';
        if (!ctx.state.roster.characters[id]) { note('warn', `${tag}: "${String(id).slice(0, 40)}" isn't a character id in this chat, so it was left out.`); return; }
        const src = sourceOf(item, ctx);
        if (!src) { note('warn', `${tag}: ${charName(ctx, id)}'s status came without "origin" ("user" or "narrator"), so it was left out.`); return; }
        const word = lower(item.status);
        if (!coreStatus(word, ctx.setting)) { note('warn', `${tag}: "${String(item.status ?? '').slice(0, 30)}" isn't a status (${statusWords(ctx.setting).join(', ')}), so ${charName(ctx, id)}'s status was left out.`); return; }
        let cause = null;
        if (item.cause !== undefined && item.cause !== null && item.cause !== '') {
            const f = freeText(item.cause);
            if (f.ok) cause = f.text;
            else note('warn', `${tag}: the cause of ${charName(ctx, id)}'s status was left out: ${f.why}.`);
        }
        res.changes.push({ module: 'scene', type: 'status.set', origin: 'reading', data: { char: id, status: word, cause, src } });
    });
    return res;
}

/** US-10: where an absent character is. */
export function readWhereabouts(value, ctx) {
    const res = { changes: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (!Array.isArray(value)) { note('warn', 'Whereabouts: the utility call sent something other than a list, so none changed.'); return res; }
    value.forEach((item, i) => {
        const tag = `Whereabouts ${i + 1}`;
        if (!isPlainObject(item)) { note('warn', `${tag} was not an object, so it was left out.`); return; }
        const id = typeof item.characterId === 'string' ? item.characterId : '';
        if (!ctx.state.roster.characters[id]) { note('warn', `${tag}: "${String(id).slice(0, 40)}" isn't a character id in this chat, so it was left out.`); return; }
        const src = sourceOf(item, ctx);
        if (!src) { note('warn', `${tag}: ${charName(ctx, id)}'s whereabouts came without "origin" ("user" or "narrator"), so it was left out.`); return; }
        const p = placeRef(item.place, ctx);
        if (!p.ok) { note('warn', `${tag}: ${charName(ctx, id)}'s whereabouts were left out: ${p.why}.`); return; }
        res.changes.push({ module: 'scene', type: 'whereabouts.set', origin: 'reading', data: { char: id, place: p.place, ref: p.ref, src } });
    });
    return res;
}

/** A whereabouts place: a library space id or region id (by its name), or a few words checked as free text. */
export function placeRef(raw, ctx) {
    const s = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
    if (!s) return { ok: false, why: 'no place was given' };
    const lib = ctx.library?.[s];
    if (lib) return { ok: true, place: lib.name, ref: { type: 'library', id: lib.id ?? s } };
    const region = ctx.setting?.regions?.[s];
    if (region) return { ok: true, place: region.name, ref: { type: 'region', id: region.id ?? s } };
    const f = freeText(s);
    if (!f.ok) return { ok: false, why: `"${s.slice(0, 60)}": ${f.why}` };
    return { ok: true, place: f.text, ref: null };
}

/** US-34 (P-12): a name given to a character known only by a description. */
export function readNames(value, ctx) {
    const res = { changes: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (!Array.isArray(value)) { note('warn', 'Names: the utility call sent something other than a list, so no name was read.'); return res; }
    value.forEach((item, i) => {
        const tag = `Name ${i + 1}`;
        if (!isPlainObject(item)) { note('warn', `${tag} was not an object, so it was left out.`); return; }
        const id = typeof item.characterId === 'string' ? item.characterId : '';
        const c = ctx.state.roster.characters[id];
        if (!c) { note('warn', `${tag}: "${String(id).slice(0, 40)}" isn't a character id in this chat, so it was left out.`); return; }
        const src = sourceOf(item, ctx);
        if (!src) { note('warn', `${tag}: the name for ${c.name} came without "origin" ("user" or "narrator"), so it was left out.`); return; }
        const name = typeof item.name === 'string' ? item.name.trim().replace(/\s+/g, ' ') : '';
        if (!name) { note('warn', `${tag}: no name was given for ${c.name}, so it was left out.`); return; }
        if (name.split(' ').length > 8 || /[,;:]/.test(name)) { note('warn', `${tag}: "${name.slice(0, 60)}" isn't a name, so ${c.name} keeps the name ${c.name}.`); return; }
        if (!c.unnamed) { note('warn', `${tag}: ${c.name} already has a name, so the name "${name}" was refused.`); return; }
        res.changes.push({ module: 'roster', type: 'character.rename', origin: 'reading', data: { char: id, name, src, given: true } });
    });
    return res;
}

// ---- The scene module's change types --------------------------------------------------------------

/** One entry of the roster timeline (the character strip per reply). */
function snapshot(slice, ctx) {
    const inactive = Object.values(ctx.state.roster.characters).filter(c => !isActive({ ...ctx.state, scene: slice }, c, ctx.setting)).map(c => c.id);
    const tl = [...(slice.timeline ?? []), { at: ctx.at ?? -1, present: [...slice.present], inactive }];
    slice.timeline = tl;
}

function keepOnly(map, ids) {
    const out = {};
    for (const [k, v] of Object.entries(map ?? {})) if (ids.includes(k)) out[k] = v;
    return out;
}

/** Ids a present change may list: known, not the player's character, deduped; notes for the rest. */
function checkIds(list, ctx) {
    const chars = ctx.state.roster.characters;
    const ids = [];
    const notes = [];
    for (const id of Array.isArray(list) ? list : []) {
        const c = chars[id];
        if (!c) { notes.push(`"${String(id).slice(0, 40)}" isn't a character in this chat (it may have been removed or undone), so it was left out.`); continue; }
        if (c.madeFrom === 'persona' || ids.includes(id)) continue;
        const st = statusOf(ctx.state, c, ctx.setting);
        if (st.core !== 'active') { notes.push(`${c.name} is ${st.word}, and only active characters can be present, so ${c.name} was left out.`); continue; }
        ids.push(id);
    }
    return { ids, notes };
}

export const SCENE_CHANGES = {
    // The full list of characters present besides the player's character (US-6; P-1b, P-1c, P-1d).
    'present.set': {
        validate(data, ctx) {
            if (!Array.isArray(data?.present)) return { ok: false, reason: 'No list of present characters.' };
            const { ids, notes } = checkIds(data.present, ctx);
            return { ok: true, data: { present: ids, ...(data.why ? { why: data.why } : {}) }, notes };
        },
        apply(slice, data, ctx) {
            slice.present = [...data.present];
            slice.rosterSet = true;
            slice.positions = keepOnly(slice.positions, data.present);
            slice.intensity = keepOnly(slice.intensity, data.present);
            snapshot(slice, ctx);
            return slice;
        },
        describe(data, ctx) {
            const names = data.present.map(id => ctx.state.roster.characters[id]?.name ?? id);
            const player = playerOf(ctx.state);
            const all = [...(player ? [player.name] : []), ...names];
            return all.length ? `Present: ${all.join(', ')}.` : 'Nobody is present.';
        },
    },
    // Characters who come into the scene: rolled for the reply that introduces them (P-1e), an extra the
    // narrator brought in, or the panel's "mark present". Only "mark present" (a hand change) starts the
    // roster in a chat that has none yet; a request's or an extra's join waits for a "present" list, so a
    // chat with no utility call never gets a [Present] line nobody keeps up to date.
    'present.join': {
        validate(data, ctx) {
            if (ctx.origin !== 'hand' && !rosterInUse(ctx.state)) return { ok: false, skip: true };
            const { ids, notes } = checkIds(data?.ids, ctx);
            const fresh = ids.filter(id => !(ctx.state.scene.present ?? []).includes(id));
            if (!fresh.length) return { ok: false, reason: notes.join(' ') || 'Already present.' };
            return { ok: true, data: { ids: fresh }, notes };
        },
        apply(slice, data, ctx) {
            slice.present = [...slice.present, ...data.ids];
            slice.rosterSet = true;
            snapshot(slice, ctx);
            return slice;
        },
        describe(data, ctx) {
            return `${data.ids.map(id => ctx.state.roster.characters[id]?.name ?? id).join(', ')} ${data.ids.length === 1 ? 'is' : 'are'} now present.`;
        },
    },
    // The panel's "mark not present" (P-1d).
    'present.leave': {
        validate(data, ctx) {
            const ids = (Array.isArray(data?.ids) ? data.ids : []).filter(id => (ctx.state.scene.present ?? []).includes(id));
            if (!ids.length) return { ok: false, reason: 'Not present.' };
            return { ok: true, data: { ids } };
        },
        apply(slice, data, ctx) {
            slice.present = slice.present.filter(id => !data.ids.includes(id));
            slice.rosterSet = true;
            slice.positions = keepOnly(slice.positions, slice.present);
            slice.intensity = keepOnly(slice.intensity, slice.present);
            snapshot(slice, ctx);
            return slice;
        },
        describe(data, ctx) {
            return `${data.ids.map(id => ctx.state.roster.characters[id]?.name ?? id).join(', ')} ${data.ids.length === 1 ? 'is' : 'are'} no longer present.`;
        },
    },
    'positions.set': {
        validate(data, ctx) {
            if (!isPlainObject(data?.positions)) return { ok: false, reason: 'No positions.' };
            const out = {};
            for (const [id, z] of Object.entries(data.positions)) if (ctx.state.roster.characters[id]) out[id] = z;
            return Object.keys(out).length ? { ok: true, data: { positions: out } } : { ok: false, reason: 'None of those characters is in this chat.' };
        },
        apply(slice, data) {
            slice.positions = { ...data.positions };
            return slice;
        },
        describe(data, ctx) {
            const nm = (id) => ctx.state.roster.characters[id]?.name ?? id;
            return `Positions: ${Object.entries(data.positions).map(([id, z]) => `${nm(id)} ${z.startsWith('near-') ? `near ${nm(z.slice(5))}` : z.replace('-', ' ')}`).join('; ')}.`;
        },
    },
    'intensity.set': {
        validate(data, ctx) {
            if (!isPlainObject(data?.intensity)) return { ok: false, reason: 'No intensity.' };
            const out = {};
            for (const [id, w] of Object.entries(data.intensity)) if (ctx.state.roster.characters[id] && INTENSITY_WORDS.includes(w) && w !== 'calm') out[id] = w;
            return { ok: true, data: { intensity: out } };
        },
        apply(slice, data) {
            slice.intensity = { ...data.intensity };
            return slice;
        },
        describe(data, ctx) {
            const list = Object.entries(data.intensity);
            if (!list.length) return 'Feelings: everyone calm.';
            return `Feelings: ${list.map(([id, w]) => `${ctx.state.roster.characters[id]?.name ?? id} ${w}`).join('; ')}; everyone else calm.`;
        },
    },
    // US-9, P-5, U-8b: a status change. Dead stays dead: only a hand change brings a dead character back.
    'status.set': {
        validate(data, ctx) {
            const c = ctx.state.roster.characters[data?.char];
            if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
            const word = lower(data.status);
            const core = coreStatus(word, ctx.setting);
            if (!core) return { ok: false, reason: `"${data.status}" isn't a status. Statuses: ${statusWords(ctx.setting).join(', ')}.` };
            if (tierOf(c) === 'extra') return { ok: false, reason: `${c.name} is an extra, and extras have no status. Promote ${c.name} to track it.` };
            const now = statusOf(ctx.state, c, ctx.setting);
            if (now.core === 'dead' && core !== 'dead' && ctx.origin !== 'hand') {
                return { ok: false, reason: `${c.name} is dead. Only a hand change in the panel brings ${c.name} back.` };
            }
            const src = ctx.origin === 'hand' ? 'you' : (data.src === 'you' ? 'you' : 'story');
            return { ok: true, data: { char: c.id, status: word, cause: data.cause ?? null, src } };
        },
        apply(slice, data, ctx) {
            slice.status = { ...(slice.status ?? {}), [data.char]: { status: data.status, cause: data.cause ?? null, src: data.src, at: ctx.at ?? -1 } };
            snapshot(slice, ctx);
            return slice;
        },
        describe(data, ctx) {
            const name = ctx.state.roster.characters[data.char]?.name ?? data.char;
            const by = data.src === 'you' ? 'by you' : 'from the story';
            return `${name} is now ${data.status} (${by})${data.cause ? `: ${String(data.cause).replace(/[.!?]+$/, '')}` : ''}.`;
        },
    },
    // US-10, P-3: where a character who is not in the scene is. A null place clears a report (the schedule
    // or the profile decides again).
    'whereabouts.set': {
        validate(data, ctx) {
            const c = ctx.state.roster.characters[data?.char];
            if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
            if (c.madeFrom === 'persona') return { ok: false, reason: `${c.name} is the player's character, who is always where the scene is.` };
            if (tierOf(c) === 'extra') return { ok: false, reason: `${c.name} is an extra, and extras have no whereabouts. Promote ${c.name} to track them.` };
            const src = ctx.origin === 'hand' ? 'you' : (data.src === 'you' ? 'you' : 'story');
            if (data.place === null) return { ok: true, data: { char: c.id, place: null, ref: null, src } };
            if (!data.ref) {
                const f = freeText(data.place);
                if (!f.ok) return { ok: false, reason: `"${String(data.place).slice(0, 60)}": ${f.why}.` };
                return { ok: true, data: { char: c.id, place: f.text, ref: null, src } };
            }
            return { ok: true, data: { char: c.id, place: String(data.place), ref: data.ref, src } };
        },
        apply(slice, data, ctx) {
            const next = { ...(slice.whereabouts ?? {}) };
            if (data.place === null) delete next[data.char];
            else next[data.char] = { place: data.place, ref: data.ref ?? null, src: data.src, at: ctx.at ?? -1 };
            slice.whereabouts = next;
            return slice;
        },
        describe(data, ctx) {
            const name = ctx.state.roster.characters[data.char]?.name ?? data.char;
            if (data.place === null) return `${name}'s reported whereabouts were cleared; the schedule or the profile decides again.`;
            return `${name}'s whereabouts: ${data.place} (${data.src === 'you' ? 'by you' : 'from the story'}).`;
        },
    },
};

// ---- Injection: [Present] and [Absent] (LF-2, LF-3, P-2) -------------------------------------------

/** The place name [Present] uses (LF-2 notes): the patch's place on a move turn, else the current space's. */
export function presentPlace(state, { library = {}, userIdx = null } = {}) {
    const cur = state?.setting?.current ?? null;
    const rep = userIdx !== null ? state?.setting?.reports?.[userIdx]?.space : null;
    if (rep && (cur?.at ?? -1) < userIdx) {
        if (rep.libraryId) return library?.[rep.libraryId]?.name ?? rep.name ?? null;
        if (rep.name) return rep.name;
    }
    if (!cur || cur.status === 'none') return null;
    if (cur.space?.name) return cur.space.name;
    if (cur.ref?.type === 'improvised') return state.setting.improvised?.[cur.ref.key]?.name ?? cur.name ?? null;
    if (cur.ref?.type === 'library') return library?.[cur.ref.id]?.name ?? null;
    return cur.name ?? null;
}

/** Capitalized runs of words ("Maple Hall") in a text, as the one-reading check finds them (I-7). */
function capitalizedRuns(text) {
    return [...String(text).matchAll(/\b[A-Z][\w'’-]*(?:\s+(?:[A-Z][\w'’-]*|\d[\w-]*))*/g)].map(m => m[0].trim());
}

/**
 * The [Present] line and one [Absent] line per absent character the player's new message names (P-2 d).
 * ctx: { setting, library, userText, userIdx, knownNames, log }
 */
export function presenceLines(state, ctx = {}) {
    if (!rosterInUse(state)) return [];
    const setting = ctx.setting ?? null;
    const chars = state.roster.characters;
    const roster = rosterIds(state, setting);
    const lines = [];
    const place = presentPlace(state, { library: ctx.library ?? {}, userIdx: ctx.userIdx ?? null });
    if (place && roster.length) {
        lines.push({ format: 'LF-2', module: 'scene', names: [...roster], changedAt: ctx.userIdx ?? null, slots: { space: place, names: roster.map(id => chars[id].name) } });
    }
    const text = String(ctx.userText ?? '');
    if (!text.trim()) return lines;
    const known = new Set([...(ctx.knownNames ?? [])].map(n => String(n).toLowerCase()));
    const absent = Object.values(chars).filter(c => c.madeFrom !== 'persona' && !roster.includes(c.id) && tierOf(c) !== 'extra');
    for (const c of namedIn(text, absent)) {
        const st = statusOf(state, c, setting);
        const w = whereaboutsOf(state, c, { setting, library: ctx.library ?? {} });
        let where = w.place ?? 'unknown';
        // I-7: every capitalized name in a line is a known character, space, region or faction. A first word
        // capitalized only as a sentence start is written in lowercase.
        const runs = capitalizedRuns(where);
        if (runs.length && where.startsWith(runs[0]) && !known.has(runs[0].toLowerCase())) where = where[0].toLowerCase() + where.slice(1);
        const unknown = capitalizedRuns(where).filter(r => !known.has(r.toLowerCase()) && ![...known].some(k => k.includes(r.toLowerCase()) && r.includes(' ')));
        if (unknown.length) {
            ctx.log?.push({ kind: 'inject', level: 'warn', at: null, text: `No [Absent] line for ${c.name}: the whereabouts "${w.place}" name "${unknown[0]}", which is no character, space, region or faction Story Engine knows. Give a place Story Engine knows in the panel.` });
            continue;
        }
        lines.push({ format: 'LF-3', module: 'scene', names: [c.id], changedAt: ctx.userIdx ?? null, slots: { name: c.name, status: st.word, place: where } });
    }
    return lines;
}
