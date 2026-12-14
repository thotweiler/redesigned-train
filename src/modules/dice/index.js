// Dice module: rolls characters from the chat's cast. Offline, zero tokens.
//
// - Requests come from the panel's queue (Phase 2; the per-turn call adds plain-English requests in
//   Phase 3). The queue is used by the next send: the new characters are created on that message,
//   and the dice roll them for the reply (a swipe re-rolls them; swiping back restores the old roll).
// - The roll stores inputs only (traits, weight, per-character variation). Body measurements come
//   from the Scale module through the registry.
// - Each rolled character records the cast version it came from (castRef) and its own body
//   settings (basis); the cast's rules and body plans for that version are kept once per chat as a
//   snapshot. Cast edits never change existing characters until the user re-rolls or updates them.
// - While the reply that holds a roll is being written, the narrator gets a short arrival sheet.

import { formatValue } from '../../core/fields.js';
import { isPlainObject, makeId } from '../../core/util.js';
import { findModifier, valuesForTraitDisplay } from '../../core/cast/load.js';
import { rollCharacter } from '../../core/cast/roll.js';
import { checkRequest, requestMenu } from './requests.js';
import { DICE_FIELD_PROMPTS, diceLists, encounterArrivalLines, readPromotions, readRequests, rollEncounter } from './chat.js';


export const diceModule = {
    id: 'dice',
    version: 1,
    name: 'Dice',
    perChat: { default: true, label: 'Dice (roll characters from the cast)' },
    reads: ['roster'],
    initialState: () => ({}),
    changes: {},
    // Helpers the engine and panel use through the registry (they never import this module).
    checkRequest: (cast, req) => checkRequest(cast, req),
    requestMenu: (cast) => requestMenu(cast),
    rollFor: (ctx, c, kind, bounds) => rollFor(ctx, c, kind, bounds),
    arrivalSheet: (cast, ch, body, opts) => arrivalSheet(cast, ch, body, opts),
    arrivalLines: (sheet) => arrivalLines(sheet),

    /** Turn the queued panel requests into new characters and roll requests on this message. */
    readMessage(text, ctx) {
        const changes = [];
        const requests = [];
        // Without the chat's cast nothing can be rolled: keep every request queued.
        if (!ctx.cast) return { changes, requests, used: [] };
        for (const item of ctx.queued ?? []) {
            const made = item.what === 'promote'
                ? (ctx.state.roster.characters[item.char] ? promoteChanges({ char: item.char, kind: item.kind, specifics: item.specifics, bounds: item.bounds }, ctx) : null)
                : newCharacters({ ...item, how: { how: 'requested' } }, ctx);
            if (!made) continue;
            changes.push(...made.changes);
            requests.push(made.request);
        }
        return { changes, requests };
    },

    // The utility call's fields this module reads (Phase 3, v0.5.0; src/core/reserved.js PATCH_FIELDS).
    turnFields: {
        requests: { prompt: DICE_FIELD_PROMPTS.requests, read: (value, ctx) => readRequests(value, ctx, { newCharacters, promote: promoteChanges }) },
        promotions: { prompt: DICE_FIELD_PROMPTS.promotions, read: (value, ctx) => readPromotions(value, ctx, { newCharacters, promote: promoteChanges }) },
    },
    /** The lists the utility call needs for this module's fields (U-12a). */
    utilityLists: (ctx) => diceLists(ctx),

    /** Roll the characters of one request (fresh dice every time: swipes re-roll). */
    roll(request, ctx) {
        if (request.type === 'encounter' && ctx.cast) return rollEncounter(request, ctx);
        if (request.type !== 'roll' || !ctx.cast) return [];
        const out = [];
        const d = request.data;
        let first = null;
        const yours = fromYourPersona(ctx, d.fromYou);
        for (const id of d.chars ?? []) {
            const c = ctx.state.roster.characters[id];
            if (!c) continue;
            const extra = {};
            if (first && d.shared?.length) for (const t of d.shared) if (first.values[t]) extra[t] = { ...first.values[t], src: 'story' };
            // Your persona's values (your dorm and room) beat the group's shared roll.
            for (const [t, e] of Object.entries(yours)) if (!c.fields[t] || c.fields[t].src === 'roll') extra[t] = e;
            const res = rollFor(ctx, c, d.kind, d.bounds, extra, out, { promoted: Boolean(d.promoted) });
            if (!first) first = res;
            out.push(...res.changes);
        }
        return out;
    },

    /**
     * Arrival notes (D-12a, D-12b): only while the reply that holds the roll is being written. Each new
     * character gets an LF-4 line (an LF-6 line when promoted) and an LF-5 line for its details.
     */
    inject(state, ctx) {
        const rs = ctx.pendingRollSet;
        if (!rs || !ctx.cast) return [];
        const order = [];
        for (const c of rs.changes) {
            if (c.module !== 'roster' || c.type !== 'character.rebase') continue;
            if (!order.includes(c.data.char)) order.push(c.data.char);
        }
        const promotedIds = new Set(rs.changes.filter(c => c.data?.promoted).map(c => c.data.char));
        const lines = [];
        // Members of a newly rolled encounter group: one LF-4 line each (D-12c).
        const members = [];
        for (const c of rs.changes) {
            const id = c.data?.char;
            if (id && !members.includes(id) && state.roster.characters[id]?.encounter) members.push(id);
        }
        lines.push(...encounterArrivalLines(state, ctx, members));
        for (const id of order) {
            const ch = state.roster.characters[id];
            if (!ch) continue;
            const body = ctx.registry?.derive?.(ch, { cast: ctx.cast, snapshots: ctx.snapshots })?.scale ?? null;
            for (const l of arrivalLines(arrivalSheet(ctx.cast, ch, body, { promoted: promotedIds.has(id) }))) {
                lines.push({ ...l, names: [id], changedAt: ctx.replyIdx ?? null });
            }
        }
        return lines;
    },
};

/**
 * New characters for one checked request (a panel queue item or a request from the utility call),
 * created on the player's message, and the roll request that rolls them for the reply.
 * @param {{ kind, count, group, shared, fromYou, specifics, bounds, profile?, how?, present? }} item
 */
export function newCharacters(item, ctx) {
    const cast = ctx.cast;
    const ids = [];
    const created = [];
    const kindName = cast.kinds[item.kind]?.name ?? item.kind;
    const count = item.count ?? 1;
    for (let i = 0; i < count; i++) {
        const id = makeId('c', ctx.rng);
        ids.push(id);
        const named = typeof item.specifics?.name === 'string' && item.specifics.name.trim() && count === 1;
        const fields = {};
        for (const [k, v] of Object.entries(item.specifics ?? {})) {
            if (k === 'name') continue;
            fields[k] = toField(v);
        }
        created.push({
            module: 'roster',
            type: 'character.create',
            origin: 'request',
            data: {
                id,
                name: named ? item.specifics.name.trim() : `New ${kindName.toLowerCase()}${count > 1 ? ` ${i + 1}` : ''}`,
                placeholder: !named,
                madeFrom: 'rolled',
                origin: { ...(item.how ?? { how: 'requested' }) },
                src: 'you',
                castRef: castRefFor(cast, ctx.castHash, item.kind),
                fields,
                ...(item.profile ? { profile: { ...item.profile } } : {}),
            },
        });
    }
    // Characters rolled together as a group (roommates, a team) remember it, so later
    // modules (relationships) can link them.
    if (item.group) for (const ch of created) ch.data.origin = { ...ch.data.origin, group: item.group, groupMates: ids.filter(x => x !== ch.data.id) };
    // A group that is yours (roommates) takes your dorm and room, unless the request names one of
    // them: roommates in another dorm are someone else's.
    const fromYou = (item.fromYou ?? []).some(t => item.specifics?.[t] !== undefined) ? [] : (item.fromYou ?? []);
    // P-1e: the characters a request rolls are present for the reply that introduces them, unless the
    // request says they are not in the scene ("present": false).
    const changes = item.present === false ? created : [...created, { module: 'scene', type: 'present.join', origin: 'request', data: { ids: [...ids] } }];
    return { changes, request: { type: 'roll', data: { chars: ids, kind: item.kind, bounds: item.bounds ?? {}, shared: item.shared ?? [], fromYou } } };
}

/** A promotion: the extra becomes a rolled character; your specifics win, the rest is rolled. */
export function promoteChanges({ char, kind, specifics, bounds }, ctx) {
    const c = ctx.state.roster.characters[char];
    const changes = [{ module: 'roster', type: 'character.promote', origin: 'request', data: { char, castRef: castRefFor(ctx.cast, ctx.castHash, kind) } }];
    for (const ch of specificChanges(char, specifics, c)) changes.push(ch);
    return { changes, request: { type: 'roll', data: { chars: [char], kind, bounds: bounds ?? {}, shared: [], promoted: true } } };
}

/**
 * The traits a group takes from your persona (fromYou), where your persona block has them.
 * Choice values take the cast's spelling when they match one of its values.
 */
function fromYourPersona(ctx, traits) {
    const out = {};
    if (!traits?.length) return out;
    const me = Object.values(ctx.state.roster.characters).find(c => c.madeFrom === 'persona');
    for (const t of traits) {
        const f = me?.fields?.[t];
        if (!f || f.value === undefined || f.value === null || f.value === '') continue;
        let value = f.value;
        if (ctx.cast.traits[t]?.type === 'choice' && typeof value === 'string') {
            value = valuesForTraitDisplay(ctx.cast, t).find(x => x.toLowerCase() === value.trim().toLowerCase()) ?? value.trim();
        }
        out[t] = { value, unit: f.unit, metric: f.metric, metricUnit: f.metricUnit, src: 'you' };
    }
    return out;
}

/** The cast reference a new or re-rolled character gets. */
export function castRefFor(cast, hash, kind) {
    return { cast: cast.id, name: cast.name, kind: kind ?? null, edition: cast.edition || null, hash: hash ?? null };
}

function toField(v) {
    if (isPlainObject(v) && 'value' in v) return { ...v, src: 'you' };
    return { value: v, src: 'you' };
}

function specificChanges(char, specifics, c) {
    const out = [];
    for (const [k, v] of Object.entries(specifics ?? {})) {
        if (k === 'name') {
            if (String(v).trim() && String(v).trim() !== c.name) out.push({ module: 'roster', type: 'character.rename', origin: 'request', data: { char, name: String(v).trim(), src: 'you' } });
            continue;
        }
        out.push({ module: 'roster', type: 'field.set', origin: 'request', data: { char, field: k, ...toField(v), src: 'you' } });
    }
    return out;
}

/**
 * Roll one character: everything you or the story already set is kept; the rest is rolled.
 * @returns {{ values: object, changes: object[] }}
 */
export function rollFor(ctx, c, kindId, bounds = {}, extraFixed = {}, earlier = [], { promoted = false } = {}) {
    const cast = ctx.cast;
    const fixed = {};
    for (const [k, f] of Object.entries(c.fields)) {
        if (f.src === 'roll' && !f.parts) continue;
        if (k === 'body_variation') continue;
        const mine = f.parts ? f.parts.filter(p => p.src !== 'roll') : null;
        const value = mine ? (mine.length === 1 ? mine[0].value : mine.flatMap(p => [].concat(p.value))) : f.value;
        if (mine && !mine.length) continue;
        fixed[k] = { value, unit: f.unit, metric: f.metric, metricUnit: f.metricUnit, src: mine ? mine[mine.length - 1].src : f.src };
    }
    Object.assign(fixed, extraFixed);
    if (!c.placeholder) fixed.name = { value: c.name, src: 'you' };
    const taken = takenInChat(ctx.state, c.id, earlier);
    const derive = (plan, fields) => ctx.registry?.measure?.(plan, fields) ?? null;
    const res = rollCharacter(cast, kindId ?? c.castRef?.kind ?? Object.keys(cast.kinds)[0], { rng: ctx.rng, fixed, bounds, taken, derive });
    const changes = [];
    for (const [k, e] of Object.entries(res.values)) {
        if (k === 'name') {
            if (c.placeholder) changes.push({ module: 'roster', type: 'character.rename', data: { char: c.id, name: String(e.value), src: 'roll' } });
            continue;
        }
        changes.push({ module: 'roster', type: 'field.set', data: { char: c.id, field: k, ...e, src: 'roll' } });
    }
    for (const [k, e] of Object.entries(res.appended)) {
        changes.push({ module: 'roster', type: 'field.add', data: { char: c.id, field: k, value: e.value, joiner: cast.traits[k]?.joiner ?? '; ' } });
    }
    // Values shared with the first member of a group (roommates share a year, a dorm and a room) are this
    // character's too. They came from the dice, so a swipe rolls them again. Values taken from your
    // persona (src "you") stay yours: a re-roll keeps them.
    for (const [k, e] of Object.entries(extraFixed)) {
        if (c.fields[k] || res.values[k] || res.appended[k]) continue;
        const { src, ...entry } = e;
        changes.push({ module: 'roster', type: 'field.set', data: { char: c.id, field: k, ...entry, src: src === 'you' ? 'you' : 'roll' } });
    }
    changes.push({
        module: 'roster',
        type: 'character.rebase',
        data: {
            char: c.id,
            castRef: castRefFor(cast, ctx.castHash, kindId ?? c.castRef?.kind),
            basis: res.basis,
            notes: res.notes.length ? res.notes : undefined,
            promoted: promoted || undefined,
        },
    });
    return { values: res.values, changes };
}

/** Names and values already used in this chat (for names and lists that never repeat in a chat). */
function takenInChat(state, selfId, earlier = []) {
    const names = new Set();
    const words = new Set();
    const addText = (t) => {
        const s = String(t ?? '').toLowerCase().trim();
        if (!s) return;
        words.add(s);
        for (const w of s.split(/[\s,;]+/)) if (w) words.add(w);
    };
    for (const c of Object.values(state.roster.characters)) {
        if (c.id === selfId) continue;
        if (!c.placeholder) {
            names.add(c.name.toLowerCase());
            addText(c.name);
        }
        for (const a of c.aliases ?? []) addText(a);
        for (const [k, f] of Object.entries(c.fields)) {
            if (k === 'body_variation') continue;
            for (const v of [].concat(f.value)) addText(isPlainObject(v) ? v.what : v);
        }
    }
    // Characters rolled earlier in the same request (not in the state yet).
    for (const ch of earlier) {
        if (ch.type === 'character.rename') { names.add(String(ch.data.name).toLowerCase()); addText(ch.data.name); }
        if (ch.type === 'field.set' && ch.data.field !== 'body_variation') for (const v of [].concat(ch.data.value)) addText(isPlainObject(v) ? v.what : v);
        if (ch.type === 'field.add') for (const v of [].concat(ch.data.value)) addText(isPlainObject(v) ? v.what : v);
    }
    return { names, chat: { get: () => words } };
}

// ---- Arrival sheets ---------------------------------------------------------------------------

/**
 * Two lines per newcomer: basics (kept first) and details (dropped first under the token cap).
 * Trait order and which line a trait goes in come from the cast (`narrator`).
 */
export function arrivalSheet(cast, ch, body, { promoted = false } = {}) {
    // A rolled character always has a character kind; the dice use the cast's first one when none is named.
    const kindId = ch.castRef?.kind ?? Object.keys(cast.kinds)[0] ?? null;
    const kindName = cast.kinds[kindId]?.name ?? kindId;
    const shown = [];
    for (const t of Object.values(cast.traits)) {
        if (t.key === 'name' || t.type === 'hidden' || !t.narrator) continue;
        const f = ch.fields[t.key];
        if (!f || f.value === undefined || f.value === null || f.value === '' || (Array.isArray(f.value) && !f.value.length)) continue;
        const text = valueText(cast, t, f);
        if (text) shown.push({ t, text });
    }
    // One value per label (I-6): a height trait the character has beats the body math's height.
    const used = new Set();
    const basics = [];
    const details = [];
    const add = (list, label, value) => {
        const key = String(label).toLowerCase();
        if (used.has(key)) return;
        used.add(key);
        list.push([label, value]);
    };
    const hasHeight = shown.some(x => String(x.t.label).toLowerCase() === 'height');
    const height = body?.height && !hasHeight ? `${Math.round(body.height)} cm` : null;
    for (const { t, text } of shown) {
        add(t.narrator === 'basics' ? basics : details, t.label, text);
        if (t.key === 'weight' && height) add(basics, 'height', height);
    }
    if (height && !cast.traits.weight?.narrator) add(basics, 'height', height);
    return { name: ch.name, kind: kindName ? String(kindName).toLowerCase() : null, promoted, basics, details };
}

/**
 * The structured arrival lines for one sheet (D-12b): LF-4 (LF-6 when promoted) with the basics, then
 * LF-5 with the details. A sheet with no basics puts its details in the first line.
 */
export function arrivalLines(sheet) {
    const first = sheet.basics.length ? sheet.basics : sheet.details;
    const rest = sheet.basics.length ? sheet.details : [];
    const out = [];
    if (first.length) {
        out.push(sheet.promoted
            ? { format: 'LF-6', module: 'dice', slots: { name: sheet.name, pairs: first } }
            : { format: 'LF-4', module: 'dice', slots: { name: sheet.name, kind: sheet.kind, pairs: first } });
    }
    if (rest.length) out.push({ format: 'LF-5', module: 'dice', slots: { name: sheet.name, pairs: rest } });
    return out;
}

function valueText(cast, t, f) {
    if (t.key === 'body_plan') return cast.bodyPlans[f.value]?.name ?? String(f.value);
    if (t.type === 'modifiers') return [].concat(f.value).map(v => findModifier(cast, v)?.name ?? v).join(', ');
    if (t.type === 'features') return [].concat(f.value).map(x => (isPlainObject(x) ? (x.where ? `${x.what} on the ${x.where}` : x.what) : String(x))).join(', ');
    return formatValue(f);
}
