// Reserved profile keys (REQUIREMENTS.md SP-11, F-5b, F-5c, F-19b) and the keys of space and item
// blocks (F-4b, F-4c, F-19a). Read, shape-checked and kept from v0.4.0; each phase that uses one
// builds its behaviour (tier and conditions 4a, track speed and ladders 4c, movement 4b/4e, ...).
// They are never stored as free traits.
//
// Pure, dependency-free apart from ./fields.js: bundled into the standalone validator, so every
// message is written for a reader who has never seen the code.

import { lengthFt, normalizeFieldName, parseMeasurement, weightLb } from './fields.js';

/** Character statuses every setting has (REQUIREMENTS.md 5.3). A setting file can add its own. */
export const CORE_STATUSES = Object.freeze(['active', 'away', 'missing', 'captured', 'dead']);
/** Tiers (PR-2a). */
export const TIERS = Object.freeze(['major', 'secondary', 'extra']);
/** The movement override list (F-19b): words that replace the default movement from weight. */
export const MOVEMENT_WORDS = Object.freeze(['silent', 'light-footed', 'heavy-footed']);
/** Emitter types every setting has; a setting file's senses section can add its own (F-19b). */
export const CORE_EMITTER_TYPES = Object.freeze(['heat', 'odor', 'light', 'sound', 'aura']);
/** Item conditions (5.3). */
export const ITEM_CONDITIONS = Object.freeze(['intact', 'damaged', 'lost', 'destroyed', 'needs replacing']);
/** Ventilation and light words for spaces (F-19a). */
export const VENTILATION = Object.freeze(['sealed', 'still', 'normal', 'strong', 'open air']);
export const LIGHT = Object.freeze(['dark', 'dim', 'normal', 'bright']);
/** A space's status (REQUIREMENTS.md SP-15c, F-19a): default intact. */
export const SPACE_STATUSES = Object.freeze(['intact', 'damaged', 'destroyed']);
/** The three core relationship tracks (RL-4). Slot tracks come from the setting file. */
export const CORE_TRACKS = Object.freeze(['affection', 'trust', 'respect']);
/** Fame words used when the setting file names none (F-5c). */
export const DEFAULT_FAME = Object.freeze(['unknown', 'local', 'known', 'famous']);

const PRONOUNS = ['he', 'she', 'they', 'him', 'her', 'them', 'his', 'hers', 'their'];
const HEDGES = ['maybe', 'perhaps', 'probably', 'possibly', 'somewhat', 'seems', 'might'];

/**
 * Free text that may reach the narrator (REQUIREMENTS.md I-12a, I-12b, I-12d): one sentence of 15
 * words or fewer, with no pronoun and no hedge word. Returns a list of problems in plain English.
 */
export function freeTextProblems(text, { maxSentences = 1 } = {}) {
    const s = String(text ?? '').trim();
    const out = [];
    if (!s) return ['it is empty'];
    const sentences = s.split(/(?<=[.!?])\s+(?=\S)/).filter(Boolean);
    if (sentences.length > maxSentences) out.push(maxSentences === 1 ? 'it has more than one sentence' : `it has more than ${maxSentences} sentences`);
    for (const sen of sentences) {
        const words = sen.split(/\s+/).filter(w => /[a-z0-9]/i.test(w));
        if (words.length > 15) out.push(`a sentence has ${words.length} words (15 at most)`);
    }
    const words = s.toLowerCase().match(/[a-z']+/g) ?? [];
    const pro = [...new Set(words.filter(w => PRONOUNS.includes(w)))];
    if (pro.length) out.push(`it uses ${pro.map(w => `"${w}"`).join(', ')} (name the character instead)`);
    const hedge = [...new Set(words.filter(w => HEDGES.includes(w)))];
    if (hedge.length) out.push(`it hedges with ${hedge.map(w => `"${w}"`).join(', ')} (state the fact plainly)`);
    return out;
}

const list = v => String(v).split(',').map(s => s.trim()).filter(Boolean);

/** "2 weeks", "90 minutes", "1 day", "4-8 weeks", "4 to 8 weeks" -> minutes, or [min, max] minutes. */
export function parseDuration(text) {
    const s = String(text ?? '').trim().toLowerCase();
    const unit = { minute: 1, minutes: 1, min: 1, hour: 60, hours: 60, h: 60, day: 1440, days: 1440, week: 10080, weeks: 10080, month: 43200, months: 43200 };
    let m = s.match(/^(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)\s*([a-z]+)$/);
    if (m && unit[m[3]]) {
        const a = Number(m[1]) * unit[m[3]];
        const b = Number(m[2]) * unit[m[3]];
        return a <= b ? [a, b] : null;
    }
    m = s.match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/);
    if (m && unit[m[2]]) return Number(m[1]) * unit[m[2]];
    return null;
}

/** "3 ft x 7 ft", "3 x 7 ft", "90 cm x 2 m" -> [ft, ft]; also three parts for objects. */
export function parseSizes(text, n) {
    const parts = String(text ?? '').split(/\s+(?:x|by|×)\s+/i).map(s => s.trim());
    if (parts.length !== n) return null;
    const lastUnit = (parts[n - 1].match(/[a-z']+$/i) ?? [''])[0];
    const out = [];
    for (const p of parts) {
        const m = parseMeasurement(p) ?? (lastUnit && parseMeasurement(`${p} ${lastUnit}`));
        const ft = lengthFt(m);
        if (ft === null || !(ft > 0)) return null;
        out.push(Math.round(ft * 100) / 100);
    }
    return out;
}

/** "door 3 ft x 7 ft; window 4 x 3 ft" -> [{ name, sizes: [..] }]. */
function namedSizes(value, n, what, example, add) {
    const out = [];
    for (const raw of String(value).split(';').map(s => s.trim()).filter(Boolean)) {
        const m = raw.match(/^(.+?)\s+(-?[\d.,]+\s*(?:[a-z']+)?\s*(?:x|by|×)\s+.+)$/i);
        const sizes = m ? parseSizes(m[2], n) : null;
        if (!m || !sizes) {
            add(`"${raw}" isn't ${what}. Write the name, then the sizes, for example "${example}".`);
            continue;
        }
        out.push({ name: m[1].trim(), sizes });
    }
    return out;
}

// ---------------------------------------------------------------------------------------------
// Character profile keys (npc blocks and the persona block).

/**
 * Each reserved key: how to recognise it (`match` gets the normalized key and returns the id part
 * for keyed families like "condition cold", or true), which blocks it belongs to, and how to parse it.
 */
const CHARACTER_KEYS = [
    {
        key: 'tier', match: k => k === 'tier', blocks: ['npc'], phase: '4a',
        parse(v, add) {
            const w = v.trim().toLowerCase();
            if (!TIERS.includes(w)) return add(`"${v}" isn't a tier. Use one of: ${TIERS.join(', ')}.`);
            return w;
        },
    },
    { key: 'faction', match: k => k === 'faction', blocks: ['npc', 'persona'], phase: '3 (roles guarded), 4d', parse: v => v.trim() },
    { key: 'factionRole', match: k => k === 'faction_role', blocks: ['npc', 'persona'], phase: '3 (roles guarded), 4d', parse: v => v.trim() },
    {
        key: 'conditions', family: true, match: k => (k.startsWith('condition_') ? k.slice('condition_'.length) : null), blocks: ['npc', 'persona'], phase: '4a',
        parse(v, add, id) {
            const c = { level: null, threshold: null, rise: {}, recovery: null, playerControlled: false };
            for (const part of list(v)) {
                const p = part.toLowerCase();
                let m;
                if (p === 'player-controlled' || p === 'player controlled') c.playerControlled = true;
                else if ((m = p.match(/^level\s+(\d+(?:\.\d+)?)$/))) c.level = Number(m[1]);
                else if ((m = p.match(/^threshold\s+(\d+(?:\.\d+)?)$/))) c.threshold = Number(m[1]);
                else if ((m = p.match(/^rise\s+(.+?)\s+(\d+(?:\.\d+)?)$/))) c.rise[m[1].trim()] = Number(m[2]);
                else if ((m = p.match(/^recovery\s+(\d+(?:\.\d+)?)$/))) c.recovery = Number(m[1]);
                else add(`condition ${id}: "${part}" isn't understood. Use "level N", "threshold N", "rise <exposure> N" (levels per in-world hour), "recovery N" (levels per in-world hour) or "player-controlled", separated by commas.`);
            }
            return c;
        },
    },
    {
        key: 'trackSpeed', match: k => k === 'track_speed', blocks: ['npc'], phase: '4c',
        parse(v, add) {
            const out = {};
            for (const part of list(v)) {
                const m = part.match(/^(.+?)\s+(\d+(?:\.\d+)?)$/);
                if (!m) { add(`track speed: "${part}" should be a track and a multiplier, for example "trust 0.5".`); continue; }
                out[m[1].trim().toLowerCase()] = Number(m[2]);
            }
            return out;
        },
    },
    { key: 'ladder', match: k => k === 'ladder', blocks: ['npc'], phase: '4c', parse: v => v.trim() },
    {
        key: 'stageGates', match: k => k === 'stage_gates', blocks: ['npc'], phase: '4c',
        parse(v, add) {
            const out = {};
            for (const part of String(v).split(';').map(s => s.trim()).filter(Boolean)) {
                const i = part.indexOf('=');
                const d = i > 0 ? parseDuration(part.slice(i + 1)) : null;
                if (i <= 0 || d === null) { add(`stage gates: "${part}" should be a stage, "=", and an in-world time, for example "seeks you out = 2 weeks" or "lets you close = 4 to 8 weeks".`); continue; }
                out[part.slice(0, i).trim()] = d;
            }
            return out;
        },
    },
    {
        key: 'movement', match: k => k === 'movement', blocks: ['npc', 'persona'], phase: '4b, 4e',
        parse(v, add) {
            const words = list(v).map(w => w.toLowerCase());
            const bad = words.filter(w => !MOVEMENT_WORDS.includes(w));
            if (bad.length) add(`movement: ${bad.map(w => `"${w}"`).join(', ')} ${bad.length === 1 ? "isn't" : "aren't"} on the movement override list (${MOVEMENT_WORDS.join(', ')}). Movement modes go under "movement modes".`);
            if (words.includes('light-footed') && words.includes('heavy-footed')) add('movement: a character can\'t be both light-footed and heavy-footed.');
            return words.filter(w => MOVEMENT_WORDS.includes(w));
        },
    },
    { key: 'movementModes', match: k => k === 'movement_modes', blocks: ['npc', 'persona'], phase: '4b, 4e', parse: v => list(v).map(w => w.toLowerCase()) },
    { key: 'movementMode', match: k => k === 'movement_mode', blocks: ['npc', 'persona'], phase: '4b, 4e', parse: v => v.trim().toLowerCase() },
    {
        key: 'travel', match: k => k === 'travel', blocks: ['npc', 'persona'], phase: '4e',
        parse(v, add) {
            for (const p of freeTextProblems(v)) add(`travel: ${p}.`);
            return v.trim();
        },
    },
    {
        key: 'emitters', family: true, match: k => (k.startsWith('emits_') ? k.slice('emits_'.length) : null), blocks: ['npc', 'persona'], phase: '4e',
        parse(v, add, type) {
            const e = { strength: null, indoor: null, outdoor: null, moodScaled: false };
            for (const part of list(v)) {
                const p = part.toLowerCase();
                let m;
                if (p === 'mood scaled' || p === 'rises with mood') e.moodScaled = true;
                else if ((m = p.match(/^strength\s+(\d)$/)) && Number(m[1]) >= 1 && Number(m[1]) <= 5) e.strength = Number(m[1]);
                else if ((m = p.match(/^(indoor|indoors|outdoor|outdoors)\s+(.+)$/))) {
                    const ft = lengthFt(parseMeasurement(m[2]));
                    if (ft === null || ft < 0) add(`emits ${type}: "${part}" needs a distance, for example "indoor 30 ft".`);
                    else e[m[1].startsWith('in') ? 'indoor' : 'outdoor'] = Math.round(ft * 100) / 100;
                } else add(`emits ${type}: "${part}" isn't understood. Use "strength 1" to "strength 5", "indoor <distance>", "outdoor <distance>" and "mood scaled", separated by commas.`);
            }
            if (e.strength === null) add(`emits ${type}: give a strength from 1 to 5, for example "strength 3".`);
            if (e.indoor === null || e.outdoor === null) add(`emits ${type}: give both ranges, for example "indoor 30 ft, outdoor 9 ft".`);
            return e;
        },
    },
    { key: 'knownSecrets', match: k => k === 'known_secrets' || k === 'knownsecrets', blocks: ['npc', 'persona'], phase: '4a', parse: v => list(v) },
    { key: 'status', match: k => k === 'status', blocks: ['npc'], phase: '3', parse: v => v.trim().toLowerCase() },
    {
        key: 'whereabouts', match: k => k === 'whereabouts', blocks: ['npc'], phase: '3',
        parse(v, add) {
            for (const p of freeTextProblems(v)) add(`whereabouts: ${p}.`);
            return v.trim();
        },
    },
    {
        key: 'schedule', match: k => k === 'schedule', blocks: ['npc'], phase: '3',
        parse(v, add) {
            const out = {};
            for (const part of String(v).split(';').map(s => s.trim()).filter(Boolean)) {
                const i = part.indexOf('=');
                if (i <= 0 || !part.slice(i + 1).trim()) { add(`schedule: "${part}" should be a time of day, "=", and a place, for example "morning = the library".`); continue; }
                out[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
            }
            return out;
        },
    },
    { key: 'cardKey', match: k => k === 'card_key', blocks: ['npc'], phase: '3', parse: v => v.trim() },
    // P-13 (2026-12-21): the places a character lives, as the author typed them, separated by ";". Never
    // taken from another character; "lives there" counts for an arrival only when one of them is the place now.
    {
        key: 'home', match: k => k === 'home', blocks: ['npc', 'persona'], phase: '3',
        parse(v, add) {
            const out = String(v).split(';').map(x => x.trim()).filter(Boolean);
            if (!out.length) add('home: name at least one place, for example "home: room-214" or "home: Neighbor\'s Cabin".');
            return out;
        },
    },
    { key: 'identity', match: k => k === 'identity', blocks: ['persona'], phase: '4a, 4d', parse: v => v.trim() },
    { key: 'fame', match: k => k === 'fame', blocks: ['persona'], phase: '4d', parse: v => v.trim().toLowerCase() },
];

/** Every reserved character key as authors write it, for docs, the dice cast check and tests. */
export const RESERVED_CHARACTER_KEYS = Object.freeze(['tier', 'faction', 'faction role', 'condition <id>', 'track speed', 'ladder', 'stage gates', 'movement', 'movement modes', 'movement mode', 'travel', 'emits <type>', 'known secrets', 'status', 'whereabouts', 'schedule', 'card key', 'home', 'identity', 'fame']);

/** True when a dice cast trait name would collide with a reserved profile key. */
export function isReservedTraitName(name) {
    const k = normalizeFieldName(name);
    return CHARACTER_KEYS.some(r => {
        const m = r.match(k);
        return r.family ? false : Boolean(m);
    }) || k.startsWith('condition_') || k.startsWith('emits_');
}

/**
 * Read one line of a character block as a reserved key, if it is one.
 * @returns {null | { key, id?, value }} null when the key isn't reserved.
 */
export function readCharacterKey(blockKind, normKey, value, add) {
    for (const r of CHARACTER_KEYS) {
        const m = r.match(normKey);
        if (!m) continue;
        const id = r.family ? m.replace(/_/g, ' ') : undefined;
        if (!r.blocks.includes(blockKind)) {
            // A key for the other block type: ignored, and the rest of the block still loads.
            add(`"${normKey.replace(/_/g, ' ')}" belongs in ${r.blocks.includes('npc') ? 'a character profile ([story-engine npc])' : 'the persona block'}, so it is ignored here.`, 'warn');
            return { key: null };
        }
        if (r.family && !id) {
            add(`"${normKey.replace(/_/g, ' ')}" needs a name after it, for example "${r.key === 'conditions' ? 'condition cold' : 'emits heat'}".`);
            return { key: null };
        }
        return { key: r.key, id, family: Boolean(r.family), value: r.parse(value, add, id) };
    }
    return null;
}

/** Store a reserved key in a profile object (keyed families as maps). */
export function putProfileKey(profile, r) {
    if (!r?.key) return;
    if (r.family) {
        profile[r.key] = profile[r.key] ?? {};
        profile[r.key][r.id] = r.value;
    } else profile[r.key] = r.value;
}

/** Checks inside one character profile that need no other file. */
export function checkProfileShape(profile, add) {
    if (profile.movementMode && profile.movementModes && !profile.movementModes.includes(profile.movementMode)) {
        add(`movement mode "${profile.movementMode}" isn't one of its movement modes (${profile.movementModes.join(', ')}).`);
    }
    if (profile.movementMode && !profile.movementModes) add('"movement mode" needs a "movement modes" list that includes it.');
    if (profile.factionRole && !profile.faction) add('"faction role" needs a "faction".');
    if (profile.stageGates && !profile.ladder) add('"stage gates" override a ladder\'s time gates, so the profile also needs "ladder".');
    if (profile.status && !CORE_STATUSES.includes(profile.status)) {
        // A setting status (checked against the setting file in checkProfileAgainstSetting).
    }
}

/**
 * Checks of one character profile against the setting file and dice cast loaded with it.
 * setting: a loaded setting (src/core/setting/load.js) or null; cast: a loaded dice cast or null.
 */
export function checkProfileAgainstSetting(profile, setting, add) {
    if (!profile) return;
    const s = setting;
    const statuses = new Set([...CORE_STATUSES, ...Object.keys(s?.rules?.statuses ?? {})]);
    if (profile.status && !statuses.has(profile.status)) add(`status "${profile.status}" isn't a status. Use one of: ${[...statuses].join(', ')}.`);
    if (!s) {
        for (const k of ['faction', 'conditions', 'ladder', 'knownSecrets']) {
            if (profile[k] && (typeof profile[k] !== 'object' || Object.keys(profile[k]).length)) {
                add(`"${k === 'conditions' ? 'condition' : k === 'knownSecrets' ? 'known secrets' : k}" refers to the setting file, and none is loaded, so it can't be checked yet. It is kept.`, 'info');
            }
        }
        return;
    }
    if (profile.faction) {
        const f = s.factions[profile.faction];
        if (!f) add(`faction "${profile.faction}" isn't a faction in the setting file.`);
        else if (profile.factionRole && !f.roles[profile.factionRole]) add(`faction role "${profile.factionRole}" isn't a role of ${f.name}. Its roles: ${Object.keys(f.roles).join(', ') || 'none'}.`);
    }
    for (const [id, c] of Object.entries(profile.conditions ?? {})) {
        const def = s.conditions[id];
        if (!def) { add(`condition "${id}" isn't defined in the setting file's conditions.`); continue; }
        for (const cat of Object.keys(c.rise)) if (!Object.hasOwn(def.rise, cat)) add(`condition ${id}: "${cat}" isn't one of its exposure categories (${Object.keys(def.rise).join(', ')}).`);
        if (c.level !== null && c.level > def.levels.length - 1) add(`condition ${id}: level ${c.level} is above its top level (${def.levels.length - 1}, "${def.levels[def.levels.length - 1]}").`);
        if (c.playerControlled && !def.playerControlled) add(`condition ${id} is marked player-controlled here, but not in the setting file. The setting file's definition decides.`, 'warn');
    }
    const tracks = new Set([...CORE_TRACKS, ...s.relationships.slotTracks.map(t => t.id)]);
    for (const t of Object.keys(profile.trackSpeed ?? {})) if (!tracks.has(t)) add(`track speed: "${t}" isn't a track. Tracks: ${[...tracks].join(', ')}.`);
    if (profile.ladder) {
        const l = s.relationships.ladders[profile.ladder];
        if (!l) add(`ladder "${profile.ladder}" isn't one of the setting file's ladders.`);
        else for (const st of Object.keys(profile.stageGates ?? {})) if (!l.stages.some(x => x.stage === st)) add(`stage gates: "${st}" isn't a stage of the ladder "${profile.ladder}".`);
    }
    const types = new Set([...CORE_EMITTER_TYPES, ...Object.keys(s.senses.emitterTypes)]);
    for (const t of Object.keys(profile.emitters ?? {})) if (!types.has(t)) add(`emits ${t}: "${t}" isn't an emitter type (${[...types].join(', ')}).`);
    for (const id of profile.knownSecrets ?? []) if (!s.secrets[id]) add(`known secrets: "${id}" isn't a secret in the setting file.`);
    // identity (F-5c): the player's character's identity, either as text the narrator may read
    // ("the courier from Mill Row") or as the id of the secret that holds it (an identity some
    // characters must not know is also a secret).
    if (profile.identity && !s.secrets[profile.identity]) {
        if (/^[a-z0-9]+(-[a-z0-9]+)+$/.test(profile.identity)) add(`identity "${profile.identity}" looks like a secret id, but the setting file has no such secret. It is read as text.`, 'warn');
        for (const p of freeTextProblems(profile.identity)) add(`identity: ${p}.`);
    }
    if (profile.fame && !s.reputation.fame.includes(profile.fame)) add(`fame "${profile.fame}" isn't a fame word. Use one of: ${s.reputation.fame.join(', ')}.`);
    const times = new Set(Object.keys(s.rules.timesOfDay));
    for (const t of Object.keys(profile.schedule ?? {})) if (!times.has(t)) add(`schedule: "${t}" isn't a time of day. Times of day: ${[...times].join(', ')}.`);
}

// ---------------------------------------------------------------------------------------------
// Space blocks ([story-engine space]) and item blocks ([story-engine item]).

/** Read the keys of a space block into { spaceKind, region, owner, core, open, hidden, emitters }. */
export function readSpaceKey(data, normKey, value, add) {
    const core = data.core;
    const lenKey = { floor_length: 'floorLength', floor_width: 'floorWidth', ceiling_height: 'ceilingHeight' }[normKey];
    if (lenKey) {
        const ft = lengthFt(parseMeasurement(value));
        if (ft === null || !(ft > 0)) return add(`${normKey.replace(/_/g, ' ')}: "${value}" isn't a length. Write a number and a unit, for example "20 ft" or "6 m".`);
        core[lenKey] = Math.round(ft * 100) / 100;
        return;
    }
    switch (normKey) {
        case 'space_kind': data.spaceKind = value.trim(); return;
        case 'region': data.region = value.trim(); return;
        case 'owner': data.owner = value.trim(); return;
        case 'hidden': data.hidden = value.trim(); return;
        case 'built_for': {
            core.builtFor = value.trim().toLowerCase() === 'owner' ? 'owner' : value.trim();
            return;
        }
        case 'openings':
            core.openings = namedSizes(value, 2, 'an opening', 'door 3 ft x 7 ft', p => add(`openings: ${p}`)).map(o => ({ name: o.name, width: o.sizes[0], height: o.sizes[1] }));
            return;
        case 'sightline_blockers':
            core.sightlineBlockers = namedSizes(value, 2, 'a sightline blocker', 'bookshelf 4 ft x 7 ft', p => add(`sightline blockers: ${p}`)).map(o => ({ name: o.name, width: o.sizes[0], height: o.sizes[1] }));
            return;
        case 'fixed_objects':
            core.fixedObjects = namedSizes(value, 3, 'a fixed object', 'desk 5 ft x 2.5 ft x 2.5 ft', p => add(`fixed objects: ${p}`)).map(o => ({ name: o.name, length: o.sizes[0], width: o.sizes[1], height: o.sizes[2] }));
            return;
        case 'surfaces': {
            const out = [];
            for (const raw of String(value).split(';').map(s => s.trim()).filter(Boolean)) {
                const m = raw.match(/^(.+?)\s+(-?[\d.,]+\s*[a-z]+)(?:\s+(absorbent|non-absorbent|not absorbent))?$/i);
                const lb = m ? weightLb(parseMeasurement(m[2])) : null;
                if (!m || lb === null || !(lb > 0)) { add(`surfaces: "${raw}" should be a surface, its load limit, and "absorbent" or "non-absorbent", for example "floor 5,000 lb non-absorbent".`); continue; }
                if (!m[3]) add(`surfaces: "${raw}" doesn't say "absorbent" or "non-absorbent"; it is taken as non-absorbent.`, 'warn');
                out.push({ name: m[1].trim(), loadLimit: Math.round(lb), absorbent: /^absorbent$/i.test(m[3] ?? '') });
            }
            core.surfaces = out;
            return;
        }
        case 'ventilation': {
            const w = value.trim().toLowerCase();
            if (!VENTILATION.includes(w)) return add(`ventilation: "${value}" isn't one of ${VENTILATION.join(', ')}.`);
            core.ventilation = w;
            return;
        }
        case 'light': {
            const w = value.trim().toLowerCase();
            if (!LIGHT.includes(w)) return add(`light: "${value}" isn't one of ${LIGHT.join(', ')}.`);
            core.light = w;
            return;
        }
        case 'accommodations': core.accommodations = list(value); return;
        case 'status': {
            const w = value.trim().toLowerCase();
            if (!SPACE_STATUSES.includes(w)) return add(`status: "${value}" isn't one of ${SPACE_STATUSES.join(', ')}.`);
            core.status = w;
            return;
        }
        default:
            if (normKey.startsWith('emits_')) {
                const m = normKey.slice(6).match(/^([a-z0-9]+)(?:_(.+))?$/);
                const r = CHARACTER_KEYS.find(x => x.key === 'emitters');
                const type = m?.[1];
                const object = m?.[2]?.replace(/_/g, ' ') ?? null;
                if (!type) return add('"emits" needs a type, for example "emits heat (forge): strength 3, indoor 40 ft, outdoor 10 ft".');
                data.emitters.push({ type, object, ...r.parse(value, add, type) });
                return;
            }
            data.open[normKey] = value;
    }
}

/** Read the keys of an item block. */
export function readItemKey(data, normKey, value, add) {
    switch (normKey) {
        case 'owner': data.owner = value.trim(); return;
        case 'holder': data.holder = value.trim(); return;
        case 'place': data.place = value.trim(); return;
        case 'item_condition': {
            const w = value.trim().toLowerCase();
            if (!ITEM_CONDITIONS.includes(w)) return add(`item condition: "${value}" isn't one of ${ITEM_CONDITIONS.join(', ')}.`);
            data.itemCondition = w;
            return;
        }
        case 'why_it_matters':
            for (const p of freeTextProblems(value)) add(`why it matters: ${p}.`);
            data.why = value.trim();
            return;
        default:
            data.open[normKey] = value;
    }
}

