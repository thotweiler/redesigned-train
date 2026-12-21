// The dice module's part of the utility call (Phase 3, v0.5.0): requests, promotions and encounter
// groups asked for in the player's messages, in the story or out of character (REQUIREMENTS.md US-1, US-2,
// U-9a to U-9e, D-7b, D-11a, D-11b, PR-3b, F-14a to F-14c).
//
// The utility call only reports what was asked; code checks every item (U-4, S-9), creates the new
// characters on the player's message and rolls them for the reply that answers it, exactly like a request
// queued in the panel (a swipe re-rolls them with the same ids, S-3).
//
// Encounter group members are extras (D-11a): a name and one line each, the encounter group's leader
// title, temperament and want. Their number is rolled when the message is read; their names and lines
// are rolled per swipe.

import { makeId, isPlainObject } from '../../core/util.js';
import { normalizeFieldName } from '../../core/fields.js';
import { checkChatRequest, findCharacterKind } from './requests.js';

/** Words the utility prompt uses for the fields this module reads (U-15). */
export const DICE_FIELD_PROMPTS = Object.freeze({
    requests: [
        '"requests": new characters, or an encounter group, that the player asks for. Make one only when (a) the player writes out of character (OOC) and asks for characters or a group, or (b) the player\'s in-story text introduces unnamed people who have no profile, with a count or at least one stated trait. Unnamed people with neither, and people the narrator introduces, are extras, never requests. Someone named only by a job or role ("the barista", "a cashier") has no count and no stated trait, so is never a request; a count ("two baristas") or another trait ("a fox barista") still makes one. An OOC note about how to write someone ("don\'t give the barista a name yet") asks for no characters.',
        '  A request for characters: {"characterKind": "<a character kind id>", "count": <how many people>, "requestGroup": "<a request group id>" when the people are one of the request groups listed (roommates, a team), "specifics": {"<trait name>": "<value>"}, "bounds": {"<trait name>": [lowest, highest]} for a stated range, "ooc": true when the request is out of character, "present": false when the people asked for are not in the scene (\"my brothers back home\")}. A request group is never an encounter group kind: roommates are a request group of the character kind it names.',
        '  A request for an encounter group (a band, a patrol, a crowd of extras of an encounter group kind listed): {"encounterGroupKind": "<an encounter group kind id>", "ooc": true when out of character}, plus "count": <how many people are in it> only when the player states how many people ("five strangers"); "a band" or "a patrol" states no count. It has no "specifics".',
        '  "specifics": every trait the player states for the characters, even one that is not in the trait list. Keep the player\'s own trait name when no listed trait name means exactly the same ("favorite color": "green", never "likes": "green"). Each value is the player\'s own word, in the singular, as a short noun or adjective (who wrestles = wrestling). Never swap the player\'s word for a broader or narrower word: "dogs" is "species": "dog", never "category": "canine". Put each word under the trait it names: a breed, such as Samoyed, goes under "breed" when the trait list has it, never under "species". When the player writes a word from the "Words this setting uses" list, use what it means (frosh = "year": "freshman"); otherwise never take a value from that list. A role in a faction is "faction": "<faction id>" and "faction role": "<role id>". Never put a name the player did not state.',
        '  When the player asks for a character kind, encounter group kind or request group that is not listed, still report it, with the player\'s word in the singular as its id ("pirates" = "pirate"): code tells the player why it was refused.',
    ].join('\n'),
    promotions: '"promotions": [{"extraId": "<id of an extra>", "characterKind": "<id>", "specifics": {...}}] when the player asks to make an extra a full, recurring character. "specifics" holds traits the player states for that character, in the player\'s own words.',
});

// ---- Input lists (U-12a) -------------------------------------------------------------------------

/**
 * Whether `text` uses `word`, as written or in its plural (collie, collies; husky, huskies; frosh), as a
 * whole word and whatever its case (U-12a).
 */
export function usesWord(text, word) {
    const t = String(text ?? '');
    const w = String(word ?? '').trim().toLowerCase();
    if (!t || !w) return false;
    const forms = new Set([w, `${w}s`, `${w}es`]);
    if (/[^aeiou]y$/.test(w)) forms.add(`${w.slice(0, -1)}ies`);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])(${[...forms].map(esc).join('|')})(?=$|[^\\p{L}\\p{N}])`, 'iu').test(t);
}

/**
 * The lists the utility call needs for requests and promotions: character kinds, request groups,
 * encounter group kinds, trait names, the alias words the player's messages use, factions and their roles.
 * Never full option lists.
 * @returns {Array<{ title: string, lines: Array<{ text: string }> }>}
 */
export function diceLists(ctx) {
    const cast = ctx.cast;
    const out = [];
    if (cast) {
        const kinds = Object.values(cast.kinds);
        if (kinds.length) out.push({ title: 'Character kinds (id: name)', lines: kinds.map(k => ({ text: `${k.id}: ${k.name}` })) });
        const groups = Object.values(cast.requests.groups);
        if (groups.length) {
            out.push({
                title: 'Request groups (id: character kind, how many)',
                lines: groups.map(g => ({ text: `${g.id}: ${g.kind}, ${g.count[0] === g.count[1] ? g.count[0] : `${g.count[0]} to ${g.count[1]}`}` })),
            });
        }
        const egk = Object.values(cast.encounterGroupKinds ?? {});
        if (egk.length) {
            out.push({
                title: 'Encounter group kinds (id: name, how many)',
                lines: egk.map(g => ({ text: `${g.id}: ${g.name}, ${g.size ? (g.size[0] === g.size[1] ? g.size[0] : `${g.size[0]} to ${g.size[1]}`) : '?'}` })),
            });
        }
        const traits = cast.requests.vocabulary.map(k => cast.traits[k]).filter(t => t && t.type !== 'hidden');
        if (traits.length) {
            out.push({ title: 'Trait names (name, or name: what it is called)', lines: [{ text: traits.map(t => (t.label && t.label !== t.key.replace(/_/g, ' ') ? `${t.key}: ${t.label}` : t.key)).join('; ') }] });
        }
        // U-12a (2026-12-14): only the aliases the player's messages in this call use, so a word the
        // player never wrote ("doggo: category canine") can't be mistaken for what the player asked.
        const aliases = Object.entries(cast.requests.aliases).filter(([w]) => usesWord(ctx.playerText, w));
        if (aliases.length) {
            out.push({
                title: 'Words this setting uses (word: what it means)',
                lines: [{ text: aliases.map(([w, a]) => `${w}: ${Object.entries(a).map(([k, s]) => (s.range ? `${k} ${s.range[0]} to ${s.range[1]}` : `${k} ${s.value}`)).join(', ')}`).join('; ') }],
            });
        }
    }
    const factions = Object.values(ctx.setting?.factions ?? {});
    if (factions.length && !ctx.setting?.builtIn) {
        out.push({
            title: 'Factions and their roles (id: name; roles)',
            lines: factions.map(f => ({ text: `${f.id}: ${f.name}; roles: ${Object.entries(f.roles ?? {}).map(([r, d]) => (d?.unique ? `${r} (one only)` : d?.max ? `${r} (at most ${d.max})` : r)).join(', ') || 'none'}` })),
        });
    }
    return out;
}

// ---- Reading the patch ----------------------------------------------------------------------------

/**
 * US-1: requests for characters and encounter groups.
 * @returns {{ changes: object[], requests: object[], notes: Array<{ level, text }> }}
 */
export function readRequests(value, ctx, helpers) {
    const res = { changes: [], requests: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (!Array.isArray(value)) { note('warn', 'Requests: the utility call sent something other than a list, so no request was read.'); return res; }
    if (!ctx.cast) { if (value.length) note('warn', `Requests: ${value.length === 1 ? 'one request was' : `${value.length} requests were`} left out: this chat has no dice cast, so nothing can be rolled.`); return res; }
    value.forEach((item, i) => {
        const tag = `Request ${i + 1}`;
        if (!isPlainObject(item)) { note('warn', `${tag} was not an object, so it was left out.`); return; }
        try {
            if (item.encounterGroupKind !== undefined && item.encounterGroupKind !== null) {
                if (item.characterKind || item.requestGroup) note('info', `${tag}: an encounter group request rolls only its encounter group kind; the character kind and request group were not used.`);
                readEncounterRequest(item, ctx, tag, res);
                return;
            }
            readCharacterRequest(item, ctx, tag, res, helpers);
        } catch (e) {
            note('warn', `${tag} could not be read (${e.message}), so it was left out.`);
        }
    });
    return res;
}

function said(item) {
    return item.ooc === true ? 'out of character' : 'in the story';
}

function readCharacterRequest(item, ctx, tag, res, helpers) {
    const note = (level, text) => res.notes.push({ level, text });
    const cast = ctx.cast;
    const specifics = isPlainObject(item.specifics) ? { ...item.specifics } : {};
    if (item.specifics !== undefined && !isPlainObject(item.specifics)) note('info', `${tag}: "specifics" was not an object, so no trait was taken from it.`);
    const { faction, role, rest } = takeFaction(specifics);
    if (item.tier !== undefined) note('info', `${tag}: the tier is used from Phase 4a, so it was left out.`);
    const ooc = item.ooc === true;
    // U-9a: in-story text is a request only for unnamed people with a count or at least one stated trait.
    const stated = Object.entries(rest).some(([k, v]) => normalizeFieldName(k) !== 'name' && v !== undefined && v !== null && v !== '');
    const named = typeof rest.name === 'string' && rest.name.trim();
    if (!ooc && named) { note('warn', `${tag} was refused: in the story, a person the player names is an extra, not a request. "${rest.name.trim()}" was not rolled.`); return; }
    if (!ooc && !stated && (item.count === undefined || item.count === null) && !item.requestGroup) {
        note('warn', `${tag} was refused: in the story, people with no count and no stated trait are extras, not a request.`);
        return;
    }
    const chk = checkChatRequest(cast, { kind: item.characterKind, group: item.requestGroup, count: item.count, specifics: rest, bounds: item.bounds });
    if (!chk.ok) { note('warn', `${tag} was refused: ${chk.refused}`); return; }
    const r = chk.request;
    // F-14c: a request may not roll a second copy of a hand-written character.
    if (r.specifics.name) {
        const hit = handWrittenNamed(ctx.state, r.specifics.name);
        if (hit) { note('warn', `${tag} was refused: ${hit.name} is a hand-written character, so the dice can't roll another ${r.specifics.name}.`); return; }
    }
    // F-14a: a filled unique role, or a role whose maximum the chat's characters already hold.
    let profile = null;
    if (faction !== null || role !== null) {
        const f = checkRole(ctx, faction, role, r.count);
        if (!f.ok) { note('warn', `${tag} was refused: ${f.reason}`); return; }
        profile = f.profile;
    }
    for (const n of chk.notes) note('info', `${tag}: ${n}`);
    const kindName = cast.kinds[r.kind]?.name ?? r.kind;
    note('info', `${tag} (${said(item)}): ${r.count} ${kindName.toLowerCase()}${r.count === 1 ? '' : 's'}${r.group ? ` in the request group ${r.group}` : ''}.`);
    const made = helpers.newCharacters({ ...r, specifics: { ...r.specifics, ...r.kept }, profile, how: { how: 'requested', ooc }, present: item.present === false ? false : undefined }, ctx);
    res.changes.push(...made.changes);
    res.requests.push(made.request);
}

/** The faction and role a request states (keys "faction" and "faction role"), and the other specifics. */
function takeFaction(specifics) {
    let faction = null;
    let role = null;
    const rest = {};
    for (const [k, v] of Object.entries(specifics)) {
        const key = normalizeFieldName(k);
        if (key === 'faction') faction = v;
        else if (key === 'faction_role' || key === 'factionrole') role = v;
        else rest[k] = v;
    }
    return { faction, role, rest };
}

function handWrittenNamed(state, name) {
    const want = String(name).trim().toLowerCase();
    return Object.values(state.roster.characters).find(c => c.madeFrom === 'hand-written'
        && [c.name, ...(c.aliases ?? [])].some(n => String(n).trim().toLowerCase() === want)) ?? null;
}

/**
 * F-14a (decided 2026-12-13): a request for a faction role is refused when the role is unique and held,
 * or has a maximum that the chat's characters already hold. U-4: a faction or role the setting file
 * doesn't define is refused.
 */
function checkRole(ctx, factionAsked, roleAsked, count) {
    const s = ctx.setting;
    const factions = s && !s.builtIn ? s.factions ?? {} : {};
    if (factionAsked === null || factionAsked === undefined || factionAsked === '') return { ok: false, reason: `a faction role needs a faction ("faction" in specifics).` };
    const fWant = String(factionAsked).trim().toLowerCase();
    const f = factions[String(factionAsked).trim()] ?? Object.values(factions).find(x => x.id.toLowerCase() === fWant || x.name.toLowerCase() === fWant || (x.aliases ?? []).some(a => a.toLowerCase() === fWant));
    if (!f) return { ok: false, reason: `"${factionAsked}" isn't a faction in this chat's setting file${Object.keys(factions).length ? ` (it has: ${Object.keys(factions).join(', ')})` : ''}.` };
    if (roleAsked === null || roleAsked === undefined || roleAsked === '') return { ok: true, profile: { faction: f.id } };
    const rWant = String(roleAsked).trim().toLowerCase().replace(/\s+/g, '-');
    const roleId = Object.keys(f.roles ?? {}).find(r => r.toLowerCase() === rWant || r.toLowerCase().replace(/-/g, ' ') === String(roleAsked).trim().toLowerCase());
    if (!roleId) return { ok: false, reason: `"${roleAsked}" isn't a role of ${f.name} (its roles: ${Object.keys(f.roles ?? {}).join(', ') || 'none'}).` };
    const def = f.roles[roleId] ?? {};
    const holders = Object.values(ctx.state.roster.characters).filter(c => c.profile?.faction === f.id && c.profile?.factionRole === roleId);
    const who = holders.map(c => `${c.name}${c.madeFrom === 'hand-written' ? ' (hand-written)' : ''}`).join(', ');
    if (def.unique && holders.length) return { ok: false, reason: `${f.name} has one ${roleId}, and it is already ${who}.` };
    if (def.unique && count > 1) return { ok: false, reason: `${f.name} has only one ${roleId}, and the request asks for ${count}.` };
    if (Number.isInteger(def.max) && holders.length + count > def.max) {
        return { ok: false, reason: `${f.name} has at most ${def.max} ${roleId}${def.max === 1 ? '' : 's'}; ${holders.length} ${holders.length === 1 ? 'is' : 'are'} already in this chat${who ? ` (${who})` : ''}, so ${count} more would be too many.` };
    }
    return { ok: true, profile: { faction: f.id, factionRole: roleId } };
}

// ---- Encounter groups (U-9e, D-11a, D-11b, F-14b) --------------------------------------------------

function findGroupKind(cast, k) {
    const want = String(k).trim().toLowerCase();
    const all = cast.encounterGroupKinds ?? {};
    return all[String(k).trim()] ?? Object.values(all).find(g => g.id.toLowerCase() === want || g.name.toLowerCase() === want) ?? null;
}

/** Where the encounter happens: the region this patch moves the player's character to, or the current one. */
function encounterRegion(ctx) {
    const s = ctx.setting;
    const p = ctx.patch ?? {};
    if (typeof p.region === 'string' && s?.regions?.[p.region]) return p.region;
    const lib = isPlainObject(p.space) && typeof p.space.libraryId === 'string' ? ctx.library?.[p.space.libraryId] : null;
    if (lib?.region) return lib.region;
    return ctx.state.setting?.region ?? s?.defaultRegion ?? null;
}

function readEncounterRequest(item, ctx, tag, res) {
    const note = (level, text) => res.notes.push({ level, text });
    const cast = ctx.cast;
    const g = findGroupKind(cast, item.encounterGroupKind);
    if (!g) {
        const all = Object.keys(cast.encounterGroupKinds ?? {});
        note('warn', `${tag} was refused: this dice cast has no encounter group kind "${item.encounterGroupKind}"${all.length ? ` (it has: ${all.join(', ')})` : ''}.`);
        return;
    }
    if (!ctx.setting || ctx.setting.builtIn) { note('warn', `${tag} was refused: encounter groups are off: they need a setting file.`); return; }
    const region = encounterRegion(ctx);
    const regionName = ctx.setting.regions?.[region]?.name ?? region;
    if (g.regions?.length && !g.regions.includes(region)) {
        note('warn', `${tag} was refused: a ${g.name.toLowerCase()} is never met in ${regionName ?? 'this region'}; it is met only in ${g.regions.map(r => ctx.setting.regions?.[r]?.name ?? r).join(', ')}.`);
        return;
    }
    const { faction } = takeFaction(isPlainObject(item.specifics) ? item.specifics : {});
    if (faction !== null && faction !== undefined && faction !== '') {
        const want = String(faction).trim().toLowerCase();
        const f = Object.values(ctx.setting.factions ?? {}).find(x => x.id.toLowerCase() === want || x.name.toLowerCase() === want);
        if (!f) { note('warn', `${tag} was refused: "${faction}" isn't a faction in this chat's setting file.`); return; }
        if (!(g.factions ?? []).includes(f.id)) { note('warn', `${tag} was refused: a ${g.name.toLowerCase()} never belongs to ${f.name}.`); return; }
    }
    const [lo, hi] = g.size ?? [1, 1];
    let count;
    if (item.count === undefined || item.count === null) count = lo + Math.floor(ctx.rng() * (hi - lo + 1));
    else {
        const n = Math.round(Number(item.count));
        count = Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo;
        if (count !== Number(item.count)) note('info', `${tag}: a ${g.name.toLowerCase()} has ${lo} to ${hi} members, so ${item.count} became ${count}.`);
    }
    const groupId = makeId('g', ctx.rng);
    const ids = [];
    for (let i = 0; i < count; i++) ids.push(makeId('c', ctx.rng));
    ids.forEach((id, i) => {
        res.changes.push({
            module: 'roster',
            type: 'character.create',
            origin: 'request',
            data: {
                id,
                name: `${g.name} member ${i + 1}`,
                placeholder: true,
                madeFrom: 'invented',
                origin: { how: 'encounter', group: groupId, groupMates: ids.filter(x => x !== id) },
                encounter: { group: groupId, groupKind: g.id, leader: Boolean(g.leader) && i === 0 },
                src: 'you',
                fields: {},
            },
        });
    });
    // P-1e: the members are present for the reply that introduces them, unless the request says not.
    if (item.present !== false) res.changes.push({ module: 'scene', type: 'present.join', origin: 'request', data: { ids: [...ids] } });
    res.requests.push({ type: 'encounter', data: { chars: ids, groupKind: g.id, group: groupId, leader: g.leader ? ids[0] : null, region } });
    note('info', `${tag} (${said(item)}): a ${g.name.toLowerCase()} of ${count}${regionName ? ` in ${regionName}` : ''}.`);
}

/** Leaf entries of a list (references followed), each with its weight. Entries with conditions are left out. */
function leaves(cast, listId, seen = new Set()) {
    if (!listId || seen.has(listId)) return [];
    seen.add(listId);
    const out = [];
    for (const e of cast.lists[listId]?.entries ?? []) {
        if (e.when || !(e.weight > 0)) continue;
        if (e.ref) out.push(...leaves(cast, e.ref, seen).map(x => ({ ...x, weight: x.weight * e.weight })));
        else out.push({ value: e.value, weight: e.weight });
    }
    return out;
}

function pick(cast, listId, rng, avoid = new Set()) {
    const all = leaves(cast, listId);
    const free = all.filter(x => !avoid.has(String(x.value).toLowerCase()));
    const from = free.length ? free : all;
    const total = from.reduce((a, x) => a + x.weight, 0);
    if (!total) return null;
    let r = rng() * total;
    for (const x of from) {
        r -= x.weight;
        if (r < 0) return x.value;
    }
    return from[from.length - 1].value;
}

/**
 * Roll an encounter group's members (fresh dice every time: a swipe re-rolls them with the same ids).
 * Names never repeat in the chat when the name list says so; temperament and want are the group's.
 */
export function rollEncounter(request, ctx) {
    const cast = ctx.cast;
    const d = request.data;
    const g = cast?.encounterGroupKinds?.[d.groupKind];
    if (!g) return [];
    const out = [];
    const usedNames = new Set();
    const nameList = cast.lists[g.memberName];
    if (nameList?.repeats === 'chat') {
        for (const c of Object.values(ctx.state.roster.characters)) if (!c.placeholder) usedNames.add(c.name.toLowerCase());
    }
    const temperament = pick(cast, g.temperament, ctx.rng);
    const want = pick(cast, g.want, ctx.rng);
    const usedLines = new Set();
    for (const id of d.chars ?? []) {
        if (!ctx.state.roster.characters[id]) continue;
        const name = pick(cast, g.memberName, ctx.rng, usedNames);
        if (name) {
            usedNames.add(String(name).toLowerCase());
            out.push({ module: 'roster', type: 'character.rename', data: { char: id, name: String(name), src: 'roll' } });
        }
        const isLeader = d.leader === id && g.leader;
        const line = pick(cast, isLeader ? g.leader.line : g.memberLine, ctx.rng, usedLines);
        if (line) usedLines.add(String(line).toLowerCase());
        if (isLeader) out.push({ module: 'roster', type: 'field.set', data: { char: id, field: 'role', value: g.leader.title, src: 'roll' } });
        if (temperament) out.push({ module: 'roster', type: 'field.set', data: { char: id, field: 'temperament', value: temperament, src: 'roll' } });
        if (want) out.push({ module: 'roster', type: 'field.set', data: { char: id, field: 'want', value: want, src: 'roll' } });
        if (line) out.push({ module: 'roster', type: 'field.set', data: { char: id, field: 'detail', value: line, src: 'roll' } });
    }
    return out;
}

/**
 * LF-4 for each member of a newly rolled encounter group (D-12c; 7.3 note): the encounter group kind's
 * name in the kind slot; leader (or role, for the leader), temperament, want and detail.
 */
export function encounterArrivalLines(state, ctx, chars) {
    const lines = [];
    for (const id of chars) {
        const c = state.roster.characters[id];
        if (!c || c.placeholder) continue;
        const kindId = c.encounter?.groupKind;
        const g = ctx.cast?.encounterGroupKinds?.[kindId];
        if (!g) continue;
        const pairs = [];
        const leaderId = c.encounter?.leader ? null : (c.origin?.groupMates ?? []).find(m => state.roster.characters[m]?.encounter?.leader);
        if (c.encounter?.leader && c.fields.role?.value) pairs.push(['role', String(c.fields.role.value)]);
        else if (leaderId && !state.roster.characters[leaderId].placeholder) pairs.push(['leader', state.roster.characters[leaderId].name]);
        for (const k of ['temperament', 'want', 'detail']) if (c.fields[k]?.value) pairs.push([k, String(c.fields[k].value)]);
        if (!pairs.length) continue;
        lines.push({ format: 'LF-4', module: 'dice', slots: { name: c.name, kind: g.name.toLowerCase(), pairs }, names: [id, ...(leaderId ? [leaderId] : [])], changedAt: ctx.replyIdx ?? null });
    }
    return lines;
}

// ---- Promotions (US-2, PR-3b) ---------------------------------------------------------------------

/** US-2: an extra the player asks to make a full character. */
export function readPromotions(value, ctx, helpers) {
    const res = { changes: [], requests: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (!Array.isArray(value)) { note('warn', 'Promotions: the utility call sent something other than a list, so no promotion was read.'); return res; }
    if (!ctx.cast) { if (value.length) note('warn', 'Promotions were left out: this chat has no dice cast, so nothing can be rolled.'); return res; }
    const seen = new Set();
    value.forEach((item, i) => {
        const tag = `Promotion ${i + 1}`;
        if (!isPlainObject(item)) { note('warn', `${tag} was not an object, so it was left out.`); return; }
        const c = ctx.state.roster.characters[item.extraId];
        if (!c) { note('warn', `${tag} was refused: "${item.extraId}" isn't a character id in this chat.`); return; }
        if (c.madeFrom !== 'invented') { note('warn', `${tag} was refused: ${c.name} isn't an extra, so there is nothing to promote.`); return; }
        if (seen.has(c.id)) { note('info', `${tag}: ${c.name} was already promoted by this patch.`); return; }
        const kind = promotionKind(ctx.cast, item.characterKind ?? null);
        if (!kind.ok) { note('warn', `${tag} was refused: ${kind.reason}`); return; }
        const chk = checkChatRequest(ctx.cast, { kind: kind.id, count: 1, specifics: isPlainObject(item.specifics) ? takeFaction(item.specifics).rest : {} });
        if (!chk.ok) { note('warn', `${tag} was refused: ${chk.refused}`); return; }
        seen.add(c.id);
        for (const n of chk.notes) note('info', `${tag}: ${n}`);
        note('info', `${tag}: ${c.name} becomes a full ${ctx.cast.kinds[kind.id]?.name?.toLowerCase() ?? kind.id}.`);
        const made = helpers.promote({ char: c.id, kind: kind.id, specifics: { ...chk.request.specifics, ...chk.request.kept }, bounds: chk.request.bounds }, ctx);
        res.changes.push(...made.changes);
        res.requests.push(made.request);
    });
    return res;
}

/** The character kind a promotion rolls with: the one the call names, or the dice cast's only one. */
function promotionKind(cast, asked) {
    if (asked) {
        const k = findCharacterKind(cast, asked);
        return k ? { ok: true, id: k.id } : { ok: false, reason: `this dice cast has no character kind "${asked}" (it has: ${Object.keys(cast.kinds).join(', ')}).` };
    }
    const all = Object.keys(cast.kinds);
    if (all.length === 1) return { ok: true, id: all[0] };
    return { ok: false, reason: `the promotion names no character kind, and this dice cast has several (${all.join(', ')}).` };
}
