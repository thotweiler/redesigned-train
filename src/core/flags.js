// Contradiction flags (REQUIREMENTS.md P-10a, P-10b, U-16, US-15, P-13, ST-15; Phase 3, v0.5.13). Pure.
//
// The utility call only reports what happened (`observed`, US-15): who acted in the narrator's last reply, who
// came into the scene and the reason the text gives (and where it gives it), and each size the text states.
// Code compares that with the state as it was before the patch and raises one flag per contradiction:
//
//   dead-acted       a dead character acts                       choices: keep the state only (revival is a hand change)
//   absent-acted     a character who wasn't present acts         update: make them present
//   against          an arrival against their whereabouts or schedule, with no event moving them   update: present
//   uninvited        an absent major character arrives with no reason anywhere                      update: present
//   two-places       the patch puts a character in the scene and somewhere else                     update: here
//   size             a stated height, length or weight is more than 10% off the profile            update: the stated size
//
// Arrival reasons (P-10a, decided 2026-12-21): a reason from the player's message, the character's own
// schedule (code checks it) or the character's own home (P-13, code checks it) raises no flag at all; a reason
// only in the narrator's reply raises no uninvited-arrival flag, but an arrival against the character's
// whereabouts or schedule is still flagged; no reason anywhere raises the uninvited-arrival flag (major
// characters).
//
// While a flag is open the state is kept (P-10b): the patch's other items apply, but the flagged character's
// presence (and, for two places, whereabouts) stays as it was. The player picks "update the state" or "keep
// the state"; Story Engine never accepts a contradiction on its own and never rewrites a reply. Flags live on
// the player's message whose patch reported them (message-keyed, ST-15); a choice is a hand change.
//
// state.core.flags:       [{ id, turn, at, reply, kind, charId, text, choices, held: { present, whereabouts },
//                            stated? }]   in chat order
// state.core.flagChoices: { <flag id>: { choice: 'update'|'keep', at, changeId } }
// The lost-item check waits for items in Phase 4a; acting on an unknown secret for Phase 4a (K-6).

import { isPlainObject } from './util.js';
import { lengthFt, parseMeasurement, weightLb } from './fields.js';
import { characterCoreInputs } from './core-inputs.js';
import { playerOf, rosterIds, rosterInUse, statusOf, tierOf, whereaboutsOf } from './presence.js';
import { locate, normalizePlace, placeIndex, placeKey } from './spaces/locate.js';
import { reportKey } from './spaces/resolve.js';

export const ARRIVAL_REASONS = Object.freeze(['sent for', 'lives there', 'scheduled', 'sought', 'none']);
const SIZE_TRAITS = Object.freeze(['height', 'length', 'weight']);

export const OBSERVED_PROMPT = '"observed": {"acted": ["<character id>", ...], "arrived": [{"id": "<character id>", "reason": "<reason>", "origin": "user" or "narrator"}], "statedSizes": [{"characterId": "<id>", "trait": "height", "length" or "weight", "value": "<the number and unit as written>"}]} what the text shows, with ids from the character list only. "acted": every character who does or says something in the scene in the narrator\'s last reply. "arrived": each character who comes into the scene in that reply or in the player\'s new message, including one the player\'s character goes to find, with the reason the text gives: "sent for" (someone asked or sent for them), "lives there", "scheduled" (expected there at this time), "sought" (the player\'s character goes to find them), or "none" when the text gives no reason; "origin" says where the reason is given: "user" for the player\'s new message, "narrator" for the reply. "statedSizes": each height, length or weight the text states for a listed character. Leave out a list with nothing in it.';

const lower = (s) => String(s ?? '').trim().toLowerCase();
const nameOf = (state, id) => state?.roster?.characters?.[id]?.name ?? id;

/** The places a character lives (P-13): the `home` key of its profile, or a `home` trait set by hand. */
export function homeOf(c) {
    if (Array.isArray(c?.profile?.home)) return c.profile.home;
    const v = c?.fields?.home?.value;
    return typeof v === 'string' ? v.split(';').map(x => x.trim()).filter(Boolean) : [];
}

/**
 * The place of a reply (P-13): the library space its HUD Location names, else the HUD Location's place name.
 * @returns {{ libraryId?: string, key?: string, name?: string, region?: string|null }|null}
 */
export function placeOfLocation(location, { setting, library }) {
    if (!location) return null;
    const index = placeIndex(setting, library);
    const where = locate(location, index, new Map(), setting);
    if (where.space?.type === 'library') return { libraryId: where.space.id, region: library?.[where.space.id]?.region ?? null, index };
    return { key: where.key ?? placeKey(location), name: where.name ?? location, region: where.region ?? null, index };
}

/** P-13: whether one of a character's home names is this place. */
export function isHome(c, place) {
    if (!place) return false;
    for (const h of homeOf(c)) {
        if (place.libraryId) { if (normalizePlace(h) === normalizePlace(place.libraryId)) return true; }
        else if (place.key && reportKey(h, place.index) === place.key) return true;
    }
    return false;
}

/** Whether a place name (a schedule's or a whereabouts') is this place: by library id or name, or by place name (SP-3a). */
function samePlace(text, ref, place, library) {
    if (!place) return false;
    if (ref?.type === 'region') return Boolean(place.region) && ref.id === place.region;
    if (ref?.type === 'library') return place.libraryId === ref.id;
    if (!text) return false;
    const libId = place.index.spaces.get(placeKey(text));
    if (place.libraryId) return libId === place.libraryId || normalizePlace(text) === normalizePlace(place.libraryId);
    if (libId && library?.[libId]) return false;
    return reportKey(text, place.index) === place.key;
}

/** Read the call's `observed` (US-15). */
export function readObserved(value, ctx) {
    const res = { changes: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (!isPlainObject(value)) { note('warn', 'Observed: the utility call sent something other than an object, so it was left out.'); return res; }
    const chars = ctx.state.roster.characters;
    const known = (id, what) => {
        if (typeof id === 'string' && chars[id]) return true;
        note('warn', `Observed, ${what}: "${String(id ?? '').slice(0, 40)}" isn't a character id in this chat, so it was left out.`);
        return false;
    };
    const acted = [];
    if (value.acted !== undefined) {
        if (!Array.isArray(value.acted)) note('warn', 'Observed, acted: not a list, so it was left out.');
        else for (const id of value.acted) if (known(id, 'acted') && !acted.includes(id)) acted.push(id);
    }
    const arrived = [];
    if (value.arrived !== undefined) {
        if (!Array.isArray(value.arrived)) note('warn', 'Observed, arrived: not a list, so it was left out.');
        else for (const a of value.arrived) {
            if (!isPlainObject(a) || !known(a.id, 'arrived')) continue;
            let reason = lower(a.reason || 'none');
            if (!ARRIVAL_REASONS.includes(reason)) {
                note('warn', `Observed, arrived: "${String(a.reason).slice(0, 30)}" isn't an arrival reason (${ARRIVAL_REASONS.join(', ')}), so ${nameOf(ctx.state, a.id)}'s arrival counts as having no reason.`);
                reason = 'none';
            }
            const o = lower(a.origin);
            const origin = o === 'user' || o === 'narrator' ? o : (ctx.byHand ? 'user' : null);
            if (reason !== 'none' && !origin) {
                note('warn', `Observed, arrived: ${nameOf(ctx.state, a.id)}'s reason came without "origin" ("user" or "narrator"), so it counts as given only in the narrator's reply.`);
            }
            if (!arrived.some(x => x.id === a.id)) arrived.push({ id: a.id, reason, origin: reason === 'none' ? null : (origin ?? 'narrator') });
        }
    }
    const statedSizes = [];
    if (value.statedSizes !== undefined) {
        if (!Array.isArray(value.statedSizes)) note('warn', 'Observed, stated sizes: not a list, so it was left out.');
        else for (const s of value.statedSizes) {
            if (!isPlainObject(s) || !known(s.characterId, 'stated sizes')) continue;
            const trait = lower(s.trait);
            if (!SIZE_TRAITS.includes(trait)) { note('warn', `Observed, stated sizes: "${String(s.trait).slice(0, 30)}" isn't height, length or weight, so it was left out.`); continue; }
            const m = parseMeasurement(String(s.value ?? ''));
            const v = m ? (trait === 'weight' ? weightLb(m) : lengthFt(m)) : null;
            if (v === null || !(v > 0)) { note('warn', `Observed, stated sizes: "${String(s.value ?? '').slice(0, 30)}" isn't a ${trait === 'weight' ? 'weight' : 'length'} with a unit, so it was left out.`); continue; }
            statedSizes.push({ characterId: s.characterId, trait, value: String(s.value).trim(), amount: v });
        }
    }
    if (value.itemsUsed !== undefined) note('info', 'Observed, items used: the check for lost items waits for items in Phase 4a, so it was left out.');
    if (value.secretsUsed !== undefined) note('info', 'Observed, secrets used: acting on a secret waits for Phase 4a, so it was left out.');
    // Events in the same patch that move a character (P-10a): a whereabouts or status item for them, or a
    // promotion that brings them. And the patch's own present list and whereabouts, for "two places".
    const patch = ctx.patch ?? {};
    const ids = (list, key) => (Array.isArray(list) ? list.map(x => (isPlainObject(x) ? x[key] : null)).filter(id => typeof id === 'string' && chars[id]) : []);
    const moved = [...new Set([...ids(patch.whereabouts, 'characterId'), ...ids(patch.status, 'characterId'), ...ids(patch.promotions, 'extraId')])];
    const presentAfter = Array.isArray(patch.present) ? patch.present.filter(id => typeof id === 'string' && chars[id]) : null;
    const elsewhere = ids(patch.whereabouts, 'characterId');
    res.changes.push({ module: 'core', type: 'observed.report', data: { acted, arrived, statedSizes, moved, presentAfter, elsewhere, byHand: Boolean(ctx.byHand) } });
    return res;
}

/**
 * The flags one patch raises, against the state before it (pass 2 applies `observed` first in its turn).
 * @param {object} data   the observed.report data
 * @param {object} ctx    the change context: state, setting, at, turn, lookups
 */
export function flagsFor(data, ctx) {
    const state = ctx.state;
    const setting = ctx.setting;
    const lk = ctx.lookups ?? {};
    const library = lk.library ?? {};
    const reply = lk.replyFor ? lk.replyFor(ctx.turn, ctx.at) : null;
    const where = reply === null || reply === undefined ? `Message #${ctx.at}` : `Reply #${reply}`;
    // An arrival can be in the reply or in the player's new message (US-15).
    const whereArrived = reply === null || reply === undefined ? `Your message #${ctx.at}` : `Reply #${reply} or your message #${ctx.at}`;
    const chars = state.roster.characters;
    const player = playerOf(state);
    const inUse = rosterInUse(state);
    const before = new Set(rosterIds(state, setting));
    const members = new Set((state.group?.members ?? []).map(m => m.id));
    const open = openFlags(state);
    const heldBefore = (id) => open.some(f => f.charId === id && f.held?.present);
    const out = [];
    const add = (kind, charId, text, choices, held = {}, extra = {}) => {
        out.push({ id: `${ctx.turn}:${kind}:${charId}`, turn: ctx.turn, at: ctx.at, reply: reply ?? null, kind, charId, text, choices, held, ...extra });
    };
    const skip = (id) => !chars[id] || id === player?.id || members.has(id);
    const arrivedIds = new Set(data.arrived.map(a => a.id));
    const moved = new Set(data.moved ?? []);
    // The time and place of the reply the patch read: the clock and HUD Location then.
    let at = null;
    let place = null;
    const timeAndPlace = () => {
        if (at === null && reply !== null && reply !== undefined && lk.clockAt) at = lk.clockAt(reply);
        if (place === null && reply !== null && reply !== undefined && lk.placeAt) place = lk.placeAt(reply);
        return { now: at, place };
    };
    const whereNow = (c) => {
        const { now } = timeAndPlace();
        return whereaboutsOf(state, c, { setting, library, clock: lk.clock ? lk.clock() : null, now });
    };
    const scheduledHere = (c) => {
        const { now, place: p } = timeAndPlace();
        const s = c.profile?.schedule?.[now?.timeOfDay];
        return Boolean(s && samePlace(s, null, p, library));
    };
    const elsewhereNow = (c) => {
        const w = whereNow(c);
        if (!w.place || w.how === 'unknown') return null;
        const { place: p } = timeAndPlace();
        if (!p) return null;
        return samePlace(w.place, w.ref ?? null, p, library) ? null : w;
    };
    const whereText = (w) => ({ reported: `${w.place} (reported)`, schedule: `${w.place} (the schedule)`, profile: `${w.place} (the profile)` }[w.how] ?? w.place);

    // A dead or absent character acts.
    for (const id of data.acted) {
        if (skip(id)) continue;
        const c = chars[id];
        const st = statusOf(state, c, setting);
        if (st.core === 'dead') {
            add('dead-acted', id, `${where}: ${c.name} acts, but ${c.name} is dead.`, ['keep'], {}, { note: `Bringing ${c.name} back is a hand change: set ${c.name}'s status in the panel.` });
            continue;
        }
        if (!inUse || before.has(id) || arrivedIds.has(id) || moved.has(id)) continue;
        if (heldBefore(id)) continue;
        const w = whereNow(c);
        const tail = st.core !== 'active' ? `, and ${c.name} is ${st.word}` : (w.place ? `; whereabouts: ${whereText(w)}` : '');
        add('absent-acted', id, `${where}: ${c.name} acts in the scene, but ${c.name} wasn't present${tail}.`, ['update', 'keep'], { present: true });
    }
    // Arrivals.
    if (inUse) for (const a of data.arrived) {
        if (skip(a.id) || before.has(a.id) || moved.has(a.id)) continue;
        const c = chars[a.id];
        if (statusOf(state, c, setting).core === 'dead') continue;   // the dead-acted flag covers a dead arrival that acts
        if (heldBefore(a.id)) continue;
        const { place: p } = timeAndPlace();
        if (a.reason !== 'none' && a.origin === 'user') continue;
        if (scheduledHere(c) || isHome(c, p)) continue;
        const w = elsewhereNow(c);
        if (a.reason === 'none' && tierOf(c) === 'major') {
            add('uninvited', a.id, `${whereArrived}: ${c.name} arrives with no reason given: not sent for, not sought, not scheduled here, and not at home${w ? `; whereabouts: ${whereText(w)}` : ''}.`, ['update', 'keep'], { present: true });
        } else if (w) {
            add('against', a.id, `${whereArrived}: ${c.name} arrives, but ${c.name}'s whereabouts are ${whereText(w)}${a.reason !== 'none' ? ` (the reply's reason: ${a.reason})` : ''}.`, ['update', 'keep'], { present: true });
        }
    }
    // Two places: the patch puts a character in the scene and somewhere else.
    if (inUse && Array.isArray(data.presentAfter)) {
        for (const id of data.presentAfter) {
            if (skip(id) || !(data.elsewhere ?? []).includes(id)) continue;
            add('two-places', id, `The utility call puts ${chars[id].name} in the scene and also somewhere else.`, ['update', 'keep'], { present: !before.has(id), whereabouts: true });
        }
    }
    // Stated sizes more than 10% off the profile.
    for (const s of data.statedSizes) {
        if (!chars[s.characterId]) continue;
        const c = chars[s.characterId];
        let have = null;
        try {
            const inputs = characterCoreInputs(c, { setting }).inputs;
            have = s.trait === 'weight' ? inputs.weight?.value ?? null : inputs['height or length']?.value ?? null;
        } catch { have = null; }
        if (!(have > 0)) continue;
        const off = Math.abs(s.amount - have) / have;
        if (off <= 0.1) continue;
        const shown = (n) => {
            if (s.trait === 'weight') return `${Math.round(n).toLocaleString('en-US')} lb`;
            let ft = Math.floor(n);
            let inch = Math.round((n - ft) * 12);
            if (inch === 12) { ft += 1; inch = 0; }
            return inch ? `${ft} ft ${inch} in` : `${ft} ft`;
        };
        add('size', s.characterId, `${where} gives ${c.name}'s ${s.trait} as ${s.value}; ${c.name}'s profile says ${shown(have)} (${Math.round(off * 100)}% off).`, ['update', 'keep'], {}, { stated: { trait: s.trait, value: s.value } });
    }
    return out;
}

/** The flags still open: no choice made yet (as the state stands at this point of the rebuild). */
export function openFlags(state) {
    const chosen = state?.core?.flagChoices ?? {};
    return (state?.core?.flags ?? []).filter(f => !chosen[f.id]);
}

/** P-10b: whether an open flag keeps a character out of the scene, or keeps their whereabouts. */
export function heldBy(state, id, what) {
    return openFlags(state).find(f => f.charId === id && f.held?.[what]) ?? null;
}

export const FLAG_CHANGES = {
    'observed.report': {
        validate(data) {
            if (!isPlainObject(data) || !Array.isArray(data.acted) || !Array.isArray(data.arrived) || !Array.isArray(data.statedSizes)) return { ok: false, reason: 'No observed report.' };
            return { ok: true, data };
        },
        apply(slice, data, ctx) {
            const raised = flagsFor(data, ctx).map(f => ({ ...f, changeId: ctx.changeId ?? null }));
            const known = new Set((slice.flags ?? []).map(f => f.id));
            slice.flags = [...(slice.flags ?? []), ...raised.filter(f => !known.has(f.id))];
            return slice;
        },
        describe(data, ctx) {
            const n = (ids) => ids.map(id => nameOf(ctx.state, id)).join(', ');
            const parts = [];
            if (data.acted.length) parts.push(`acted: ${n(data.acted)}`);
            if (data.arrived.length) parts.push(`arrived: ${data.arrived.map(a => `${nameOf(ctx.state, a.id)} (${a.reason}${a.origin ? `, from the ${a.origin === 'user' ? 'player\'s message' : 'reply'}` : ''})`).join(', ')}`);
            if (data.statedSizes.length) parts.push(`sizes stated: ${data.statedSizes.map(s => `${nameOf(ctx.state, s.characterId)}'s ${s.trait} ${s.value}`).join(', ')}`);
            return `What the text shows${parts.length ? `: ${parts.join('; ')}` : ': nothing to check'}.`;
        },
    },
    // The player's choice on a flag (P-10b), a hand change. "Update the state" comes with its own hand changes.
    'flag.resolved': {
        validate(data, ctx) {
            const f = (ctx.state.core?.flags ?? []).find(x => x.id === data?.flagId);
            if (!f) return { ok: true, data: { ...data, gone: true } };
            if (!['update', 'keep'].includes(data.choice)) return { ok: false, reason: 'The choice is "update" or "keep".' };
            if (!f.choices.includes(data.choice)) return { ok: false, reason: f.note ?? 'That choice isn\'t offered for this flag.' };
            return { ok: true, data: { flagId: f.id, choice: data.choice, text: f.text } };
        },
        apply(slice, data, ctx) {
            if (data.gone) return slice;
            slice.flagChoices = { ...(slice.flagChoices ?? {}), [data.flagId]: { choice: data.choice, at: ctx.at ?? -1, changeId: ctx.changeId ?? null } };
            return slice;
        },
        describe(data) {
            if (data.gone) return 'A choice on a flag whose message is gone; it changes nothing.';
            return `${data.choice === 'update' ? 'Updated the state' : 'Kept the state'} for: ${String(data.text ?? data.flagId).replace(/[.]+$/, '')}.`;
        },
    },
};
