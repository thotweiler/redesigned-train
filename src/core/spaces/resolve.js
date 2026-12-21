// The setting's story state, derived from the chat on every rebuild (REQUIREMENTS.md S-11, ST-8,
// ST-9, SP-3 to SP-6, SP-9a to SP-9c). Never rolls dice: an improvised space's numbers are rolled once
// by the engine (Engine.ensureSpaces) and stored per swipe on the reply that first went there, so a
// swipe builds it again and deleting that reply drops it. Pure, no SillyTavern imports.
//
// state.setting = {
//   picks:      { <location key>: { spaceKind, builtFor, ownerId, changeId } }   your space kind picks (hand changes)
//   reports:    { <message index>: { space?, region?, spaceChange?, regionChange? } }  what the utility call
//               reported for the player's message there (US-4, US-5), compared with the HUD of the reply
//               that answers it (SP-3b)
//   current:    the scene's space now (see below)
//   region:     the current region id
//   improvised: { <key>: { key, name, firstAt, spaceKind, builtFor, ownerId, pick, region, regionHow, status, space } }
//   byReply:    { <reply index>: { location, status, ref, region, regionHow } }
//   needsBuild: [{ at, key, name, spaceKind, builtFor, ownerId, ownerWeight, pick, region }]   for the engine
//   spaceChanges: [...]  in-story and hand changes to spaces (src/core/spaces/changes.js, SP-15a), laid over
//               the library spaces and improvised spaces here, so every view of a space in this chat has them
// }
// current = { status: 'none'|'space'|'waiting'|'building', at, carried, location, ref, space, region,
//             regionHow: 'space'|'named'|'previous'|'default', how, waitingFor }
//   'none' only before the first HUD (SP-5); 'waiting': no space kind matched, the panel asks you to
//   pick one (SP-4); 'building': its numbers are being rolled.

import { characterCoreInputs } from '../core-inputs.js';
import { resolveSpaceData } from '../setting/editions.js';
import { locate, placeIndex, splitLocation } from './locate.js';
import { changesBySpace, withChanges } from './changes.js';

export const KEY_SPACE = 'story_engine_space';
export const SPACE_RECORD_VERSION = 1;

/** The improvised space build stored on a reply (per swipe), or null. */
export function getSpaceBuild(msg) {
    const r = msg?.extra?.[KEY_SPACE];
    return r && typeof r === 'object' && typeof r.key === 'string' && r.space ? r : null;
}

export function setSpaceBuild(msg, record) {
    if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
    msg.extra[KEY_SPACE] = record;
}

/** Remove a reply's space build (a new swipe is starting; SillyTavern would otherwise copy it over). */
export function stripSpaceBuild(msg) {
    if (msg?.extra && KEY_SPACE in msg.extra) {
        delete msg.extra[KEY_SPACE];
        return true;
    }
    return false;
}

const sameBuild = (rec, want, msg) => rec
    && rec.key === want.key
    && rec.spaceKind === want.spaceKind
    && rec.builtFor === want.builtFor
    && (rec.ownerId ?? null) === (want.ownerId ?? null)
    && (rec.pick ?? null) === (want.pick ?? null)
    && Number(rec.swipe ?? 0) === Number(msg?.swipe_id ?? 0);

/** The weight (lb) of a character, for a space built for its owner. */
function weightOf(characters, id) {
    const c = characters?.[id];
    if (!c) return null;
    try {
        return characterCoreInputs(c).inputs.weight?.value ?? null;
    } catch {
        return null;
    }
}

/**
 * @param {object} p
 * @param {Array} p.chat
 * @param {Array<{ index, reading }>} p.replies   narrator replies with their HUD readings, in chat order
 * @param {object} p.setting                       the chat's setting (or the built-in default)
 * @param {object} p.library                       { id: filled space } library spaces of the setting
 * @param {object} p.slice                         the spaces module's slice after the chat's changes (picks)
 * @param {object} p.characters                    roster characters (owners)
 * @returns {{ slice: object, log: object[] }}
 */
export function deriveSpaces({ chat, replies, setting, library, slice, characters }) {
    const log = [];
    const picks = slice?.picks ?? {};
    const reports = slice?.reports ?? {};
    // The reply that answers each message from the player: the first reply after it (SP-3b); in a group chat,
    // the first member reply with a HUD (P-11: only that one is in `replies`).
    const read = new Set(replies.filter(r => r.reading?.found).map(r => r.index));
    const answers = new Map();
    let lastUser = -1;
    chat.forEach((m, i) => {
        if (m?.is_user) lastUser = i;
        else if (lastUser !== -1 && !answers.has(lastUser) && m && !m.extra?.isSmallSys && read.has(i)) answers.set(lastUser, i);
    });
    const reportFor = new Map();
    for (const [u, r] of Object.entries(reports)) {
        const at = answers.get(Number(u));
        if (at !== undefined) reportFor.set(at, r);
    }
    // Library spaces follow the setting file's renames; a removed region or space kind is parked.
    // SP-15a: this chat's changes to a space are laid over its copy here; the library itself never changes.
    const byRef = changesBySpace(slice?.spaceChanges);
    const lib = {};
    for (const [id, sp] of Object.entries(library ?? {})) {
        const r = resolveSpaceData(sp, setting);
        lib[id] = withChanges(r.data, byRef.get(`library:${id}`));
    }
    const index = placeIndex(setting, lib);
    const improvised = new Map();
    const byReply = {};
    const needsBuild = [];
    let prevRegion = null;
    let current = { status: 'none', at: null, carried: false, location: null, ref: null, space: null, region: null, regionHow: null, how: 'No HUD yet, so there is no current space.' };
    const regionName = id => setting?.regions?.[id]?.name ?? id;
    const kindName = id => setting?.spaceKinds?.[id]?.name ?? id;
    // A Location reads the same until this chat improvises a new place, so each one is matched once.
    const seen = new Map();
    const locateOnce = (location) => {
        if (!seen.has(location)) seen.set(location, locate(location, index, improvised, setting));
        return seen.get(location);
    };

    for (const { index: at, reading } of replies) {
        const location = reading?.found && reading?.ok ? String(reading.values?.location ?? '').trim() : '';
        if (!location) {
            if (current.status !== 'none') current = { ...current, carried: true };
            continue;
        }
        const where = locateOnce(location);
        const rep = reportFor.get(at) ?? null;
        const said = rep?.space ? (rep.space.libraryId ? `${rep.space.name ?? rep.space.libraryId} (a library space)` : `a new place, "${rep.space.name}" (${String(kindName(rep.space.spaceKind)).toLowerCase()})`) : null;
        // SP-3b, in plain words: the HUD wins, and the log says which place was kept and what the call guessed.
        const disagree = (what) => log.push({ kind: 'space', level: 'info', at, text: `Reply #${at}'s HUD names ${what}, so Story Engine kept that place. The utility model had guessed ${said}.` });
        const repRegion = rep?.region && setting?.regions?.[rep.region] ? rep.region : null;
        let entry;
        if (where.space?.type === 'library') {
            const sp = lib[where.space.id];
            const region = sp.region ?? setting?.defaultRegion ?? null;
            if (where.region && where.region !== region) {
                log.push({ kind: 'space', level: 'warn', at, text: `Reply #${at}'s Location "${location}" names ${regionName(where.region)}, but ${sp.name} is in ${regionName(region)}; the space's own region counts.` });
            }
            if (rep?.space && rep.space.libraryId !== sp.id) disagree(sp.name);
            entry = { status: 'space', ref: { type: 'library', id: sp.id }, region, regionHow: 'space', how: `"${location}" names the library space ${sp.name}.` };
        } else if (where.space?.type === 'improvised') {
            const imp = improvised.get(where.space.key);
            if (where.region && where.region !== imp.region) {
                log.push({ kind: 'space', level: 'warn', at, text: `Reply #${at}'s Location "${location}" names ${regionName(where.region)}, but ${imp.name} is in ${regionName(imp.region)}; the space's own region counts.` });
            }
            if (rep?.space && (rep.space.libraryId || reportKey(rep.space.name, index) !== imp.key)) disagree(`${imp.name}, a place this chat has already been`);
            entry = { status: imp.status === 'built' ? 'space' : imp.status, ref: { type: 'improvised', key: imp.key }, region: imp.region, regionHow: 'space', how: `"${location}" is ${imp.name}, improvised at reply #${imp.firstAt}; same numbers.` };
        } else {
            // A new place: its region (the HUD's, then the utility call's, then the previous space's), then
            // its space kind (your pick wins, then the utility call when it names this place, then the
            // Location's words, SP-4).
            if (where.region && repRegion && repRegion !== where.region) {
                log.push({ kind: 'space', level: 'info', at, text: `Reply #${at}'s HUD names the region ${regionName(where.region)}, so Story Engine kept that region. The utility model had guessed ${regionName(repRegion)}.` });
            }
            const region = where.region ?? repRegion ?? prevRegion ?? setting?.defaultRegion ?? null;
            const regionHow = where.region ? 'named' : repRegion ? 'reported' : (prevRegion ? 'previous' : 'default');
            const pick = picks[where.key] ?? null;
            const fromCall = rep?.space?.spaceKind && !where.regionOnly && reportKey(rep.space.name, index) === where.key ? rep.space : null;
            if (rep?.space && !fromCall) disagree(`"${where.name || location}"`);
            const spaceKind = pick?.spaceKind ?? fromCall?.spaceKind ?? where.kind;
            if (!spaceKind) {
                entry = { status: 'waiting', ref: null, key: where.key, name: where.name, region, regionHow, how: `"${location}" matches no library space, no place this chat has been, and no space kind's match words. Pick a space kind for it in the panel.` };
            } else {
                const kind = setting?.spaceKinds?.[spaceKind];
                const by = pick ?? fromCall;
                const builtFor = by?.builtFor ?? kind?.defaultSizeClass ?? null;
                const ownerId = builtFor === 'owner' ? by?.ownerId ?? null : null;
                const ownerWeight = ownerId ? weightOf(characters, ownerId) : null;
                const imp = { key: where.key, name: where.name, firstAt: at, spaceKind, builtFor, ownerId, pick: pick?.changeId ?? null, region, regionHow, status: 'building', space: null,
                    found: pick ? 'your pick' : fromCall ? 'the utility call' : where.kindWord };
                const rec = getSpaceBuild(chat[at]);
                if (!kind) {
                    imp.status = 'waiting';
                    imp.reason = `the space kind "${spaceKind}" isn't in this setting`;
                } else if (builtFor === 'owner' && !(ownerWeight > 0)) {
                    imp.status = 'waiting';
                    imp.reason = `it is built for its owner, but ${characters?.[ownerId]?.name ?? 'the owner'}'s weight is unknown`;
                } else if (sameBuild(rec, imp, chat[at])) {
                    imp.status = 'built';
                    imp.space = withChanges({ ...structuredClone(rec.space), id: `improvised:${imp.key}`, name: imp.name, aliases: [], region, made: 'improvised', firstAt: at }, byRef.get(`improvised:${imp.key}`));
                    imp.region = imp.space.region ?? region;
                } else {
                    needsBuild.push({ at, key: imp.key, name: imp.name, spaceKind, builtFor, ownerId, ownerWeight, pick: imp.pick, region });
                }
                improvised.set(imp.key, imp);
                seen.clear();
                const how = pick
                    ? `"${location}" is a new place: your pick, ${kindName(spaceKind)}.`
                    : fromCall
                        ? `"${location}" is a new place: the utility call made it ${kindName(spaceKind)}.`
                    : where.regionOnly && where.kindWord?.startsWith('the outdoor space kind')
                        ? `"${location}" names only a region: its open ground, ${kindName(spaceKind)} (${where.kindWord}).`
                        : `"${location}" is a new place: "${where.kindWord}" makes it ${kindName(spaceKind)}.`;
                entry = imp.status === 'waiting'
                    ? { status: 'waiting', ref: { type: 'improvised', key: imp.key }, key: imp.key, name: imp.name, region, regionHow, how: `${how} It can't be built: ${imp.reason}. Pick a space kind for it in the panel.` }
                    : { status: imp.status === 'built' ? 'space' : 'building', ref: { type: 'improvised', key: imp.key }, region: imp.region, regionHow, how };
                if (imp.status === 'waiting') { improvised.delete(imp.key); seen.clear(); }
            }
        }
        byReply[at] = { location, ...entry };
        prevRegion = entry.region ?? prevRegion;
        current = { ...entry, at, carried: false, location };
    }

    // The current scene's space object.
    if (current.ref?.type === 'library') current.space = lib[current.ref.id] ?? null;
    else if (current.ref?.type === 'improvised') current.space = improvised.get(current.ref.key)?.space ?? null;
    if (current.status === 'waiting') current.waitingFor = { key: current.key, name: current.name, location: current.location };

    const imps = {};
    for (const [k, v] of improvised) imps[k] = v;
    // A change naming a place this chat has never been changes nothing; the log says so.
    for (const [k, list] of byRef) {
        const known = k.startsWith('library:') ? Boolean(lib[k.slice('library:'.length)]) : improvised.has(k.slice('improvised:'.length));
        if (!known) for (const c of list) log.push({ kind: 'space', level: 'warn', at: c.at, text: `The change to ${c.name}'s ${c.label} (message #${c.at}) names a place this chat has not been, so it changes nothing.` });
    }
    return {
        slice: { picks, reports, current, region: current.region ?? null, improvised: imps, byReply, needsBuild, spaceChanges: slice?.spaceChanges ?? [] },
        log,
    };
}

/**
 * A reported place name as a match key, without the parts that name a region ("Neighbor's Cabin, Pine
 * Ridge" -> "neighbors cabin"), so it compares with a Location's place key (SP-3a).
 */
export function reportKey(name, index) {
    return splitLocation(name).filter(p => !index.regions.has(p.norm)).map(p => p.norm).join(' ');
}
