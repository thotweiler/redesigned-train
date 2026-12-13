// Editions of setting files and profiles files (REQUIREMENTS.md F-24a to F-24e). Ids are permanent;
// a new edition renames or removes an id only through its renamedFrom and removed lists. A chat's
// state keeps the ids it was written with: they are resolved when read, so a rename keeps the
// state, and a reference to a removed id is parked (kept, not used) and logged. Loading the old
// edition again, or a newer one that brings the id back, un-parks it.
//
// Pure; bundled into the standalone validator.

import { ID_SECTIONS } from './load.js';
import { CORE_EMITTER_TYPES, CORE_STATUSES, CORE_TRACKS } from '../profile-keys.js';

/** The newest id an old id now goes by in this edition (following renames), or the id itself. */
function renamedTo(setting, section, id) {
    const map = setting?.renamedFrom?.[section] ?? {};
    let cur = id;
    const seen = new Set();
    while (Object.hasOwn(map, cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = map[cur];
    }
    return cur;
}

/**
 * Resolve one id a chat stored against the loaded edition.
 * @returns {{ id: string, renamed: boolean, parked: boolean, unknown: boolean }}
 *   parked: the edition lists it as removed; unknown: the edition simply doesn't have it.
 */
export function resolveId(setting, section, id) {
    if (!setting || !ID_SECTIONS[section]) return { id, renamed: false, parked: false, unknown: false };
    const ids = ID_SECTIONS[section](setting);
    if (Object.hasOwn(ids, id)) return { id, renamed: false, parked: false, unknown: false };
    const now = renamedTo(setting, section, id);
    if (now !== id && Object.hasOwn(ids, now)) return { id: now, renamed: true, parked: false, unknown: false };
    const removed = (setting.removed?.[section] ?? []).includes(id) || (now !== id && (setting.removed?.[section] ?? []).includes(now));
    return { id, renamed: false, parked: removed, unknown: !removed };
}

const SECTION_WORDS = {
    regions: 'region', spaceKinds: 'space kind',
    factions: 'faction', conditions: 'condition', slotTracks: 'track', ladders: 'ladder', emitterTypes: 'emitter type',
    secrets: 'secret', statuses: 'status', timesOfDay: 'time of day',
};

/**
 * Resolve the setting ids in one character profile (the reserved keys of SP-11).
 * @returns {{ profile: object, renamed: Array<{ key, from, to, section }>, parked: Array<{ key, id, section }> }}
 *   profile: a copy with renamed ids replaced and parked references left out (code uses this one).
 */
export function resolveProfile(profile, setting) {
    const renamed = [];
    const parked = [];
    if (!profile || !setting || setting.builtIn) return { profile: profile ?? {}, renamed, parked };
    const out = structuredClone(profile);
    const one = (key, section, id) => {
        const r = resolveId(setting, section, id);
        if (r.renamed) renamed.push({ key, from: id, to: r.id, section });
        if (r.parked) parked.push({ key, id, section });
        return r.parked ? null : r.id;
    };
    const keyed = (key, section, keep = () => false) => {
        if (!out[key]) return;
        const next = {};
        for (const [id, v] of Object.entries(out[key])) {
            if (keep(id)) { next[id] = v; continue; }
            const now = one(key, section, id);
            if (now !== null) next[now] = v;
        }
        out[key] = next;
    };
    if (out.faction) {
        const now = one('faction', 'factions', out.faction);
        if (now === null) { delete out.faction; delete out.factionRole; } else out.faction = now;
    }
    keyed('conditions', 'conditions');
    keyed('trackSpeed', 'slotTracks', id => CORE_TRACKS.includes(id));
    keyed('emitters', 'emitterTypes', id => CORE_EMITTER_TYPES.includes(id));
    keyed('schedule', 'timesOfDay');
    if (out.ladder) {
        const now = one('ladder', 'ladders', out.ladder);
        if (now === null) { delete out.ladder; delete out.stageGates; } else out.ladder = now;
    }
    if (out.knownSecrets) out.knownSecrets = out.knownSecrets.map(id => one('known secrets', 'secrets', id)).filter(x => x !== null);
    if (out.identity && setting.secrets) {
        const r = resolveId(setting, 'secrets', out.identity);
        if (r.renamed) { renamed.push({ key: 'identity', from: out.identity, to: r.id, section: 'secrets' }); out.identity = r.id; }
        if (r.parked) { parked.push({ key: 'identity', id: out.identity, section: 'secrets' }); delete out.identity; }
    }
    if (out.status && !CORE_STATUSES.includes(out.status)) {
        const now = one('status', 'statuses', out.status);
        if (now === null) delete out.status; else out.status = now;
    }
    return { profile: out, renamed, parked };
}

/**
 * Resolve the setting ids in one space profile's data (region, space kind, emitter types).
 * @returns {{ data: object, renamed: Array<{ key, from, to, section }>, parked: Array<{ key, id, section }> }}
 */
export function resolveSpaceData(data, setting) {
    const renamed = [];
    const parked = [];
    if (!data || !setting || setting.builtIn) return { data: data ?? {}, renamed, parked };
    const out = structuredClone(data);
    for (const [key, section] of [['region', 'regions'], ['spaceKind', 'spaceKinds']]) {
        if (!out[key]) continue;
        const r = resolveId(setting, section, out[key]);
        if (r.renamed) { renamed.push({ key, from: out[key], to: r.id, section }); out[key] = r.id; }
        if (r.parked) { parked.push({ key, id: out[key], section }); delete out[key]; }
    }
    if (Array.isArray(out.emitters)) {
        out.emitters = out.emitters.filter(e => {
            if (CORE_EMITTER_TYPES.includes(e?.type)) return true;
            const r = resolveId(setting, 'emitterTypes', e?.type);
            if (r.renamed) { renamed.push({ key: 'emitters', from: e.type, to: r.id, section: 'emitterTypes' }); e.type = r.id; }
            if (r.parked) { parked.push({ key: 'emitters', id: e.type, section: 'emitterTypes' }); return false; }
            return true;
        });
    }
    return { data: out, renamed, parked };
}

/** Plain-English log lines for one character's renamed and parked references. */
export function editionNotes(name, r, setting) {
    const ed = setting?.edition ? `edition ${setting.edition} of ` : '';
    const lines = [];
    for (const x of r.renamed) lines.push({ level: 'info', text: `${name}'s ${SECTION_WORDS[x.section] ?? x.key} "${x.from}" is now "${x.to}" (renamed in ${ed}the setting file).` });
    for (const x of r.parked) lines.push({ level: 'warn', text: `${name}'s ${SECTION_WORDS[x.section] ?? x.key} "${x.id}" was removed in ${ed}the setting file, so it is parked: kept in the chat, but not used.` });
    return lines;
}

/**
 * Compare two editions of a setting file (F-24e).
 * @returns {{ breaking: string[], renamed: string[], removed: string[], added: string[] }}
 *   breaking: ids the new edition dropped without listing them in renamedFrom or removed.
 */
export function compareSettings(oldS, newS) {
    const out = { breaking: [], renamed: [], removed: [], added: [] };
    for (const [section, get] of Object.entries(ID_SECTIONS)) {
        const before = Object.keys(get(oldS));
        const after = new Set(Object.keys(get(newS)));
        for (const id of before) {
            if (after.has(id)) continue;
            const r = resolveId(newS, section, id);
            if (r.renamed) out.renamed.push(`${section}: "${id}" is now "${r.id}".`);
            else if (r.parked) out.removed.push(`${section}: "${id}" is removed; chats that use it park it.`);
            else out.breaking.push(`${section}: "${id}" is gone, but the new edition doesn't list it in "renamedFrom" or "removed". Chats that use it would lose it without a word. List it in one of them.`);
        }
        const beforeSet = new Set(before);
        for (const id of after) if (!beforeSet.has(id) && !Object.values(newS.renamedFrom?.[section] ?? {}).includes(id)) out.added.push(`${section}: "${id}" is new.`);
    }
    if (oldS.id !== newS.id) out.breaking.unshift(`The id changed from "${oldS.id}" to "${newS.id}": chats and the library find a setting by its id, so this is a different setting, not a new edition.`);
    return out;
}

/** Compare two editions of a profiles file (F-24e); same shape as compareSettings. */
export function compareProfilesFiles(oldF, newF) {
    const out = { breaking: [], renamed: [], removed: [], added: [] };
    const ids = f => new Map([...f.characters, ...f.spaces, ...f.items].filter(e => e.id).map(e => [e.id, e]));
    const before = ids(oldF);
    const after = ids(newF);
    const renamedFrom = newF.header?.renamedFrom ?? {};
    const removed = new Set(newF.header?.removed ?? []);
    for (const [id, e] of before) {
        if (after.has(id)) continue;
        if (renamedFrom[id] && after.has(renamedFrom[id])) out.renamed.push(`"${id}" (${e.data.name}) is now "${renamedFrom[id]}".`);
        else if (removed.has(id)) out.removed.push(`"${id}" (${e.data.name}) is removed; chats keep it, and re-loading no longer updates it.`);
        else out.breaking.push(`"${id}" (${e.data.name}) is gone, but the new edition's [story-engine profiles] header doesn't list it under "renamed from" or "removed". If it was renamed, chats would get a second copy. List it in one of them.`);
    }
    const targets = new Set(Object.values(renamedFrom));
    for (const [id, e] of after) if (!before.has(id) && !targets.has(id)) out.added.push(`"${id}" (${e.data.name}) is new.`);
    if (oldF.header?.id && newF.header?.id && oldF.header.id !== newF.header.id) out.breaking.unshift(`The file id changed from "${oldF.header.id}" to "${newF.header.id}", so this is a different profiles file, not a new edition.`);
    return out;
}
