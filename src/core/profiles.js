// Profiles files (REQUIREMENTS.md F-4a to F-4c, F-19, F-20, F-24, SP-1, SP-11): a text file of
// [story-engine npc] character profiles, [story-engine space] space profiles and
// [story-engine item] item profiles, with an optional [story-engine profiles] header naming the
// file's id, edition, renames and removals. This reads a whole file, checks it on its own and
// against the setting file and dice cast loaded with it, and compares a profile with a character
// already in a chat (F-24d).
//
// Pure; bundled into the standalone validator, so messages are written for a reader who has never
// seen the code.

import { parseBlocks, profileIdFromName } from './blocks.js';
import { normalizeFieldName } from './fields.js';
import { CORE_EMITTER_TYPES, checkProfileAgainstSetting, freeTextProblems } from './profile-keys.js';
import { blockAsCharacter, characterCoreInputs } from './core-inputs.js';

/**
 * Read a profiles file.
 * @returns {{ header: object|null, characters: object[], spaces: object[], items: object[],
 *             problems: Array<{ level: 'error'|'warn'|'info', where: string, text: string }> }}
 *   Each entry: { id, line, data, usable }. Entries with errors are kept with usable false.
 */
export function readProfilesFile(text) {
    const problems = [];
    const add = (level, where, t) => problems.push({ level, where, text: t });
    const { blocks, problems: textProblems } = parseBlocks(text);
    for (const p of textProblems) add('error', 'file', p);
    const out = { header: null, characters: [], spaces: [], items: [], problems };
    const seen = new Map();
    for (const b of blocks) {
        const where = `line ${b.line}`;
        if (b.kind !== 'persona') {
            for (const w of b.warnings) add('warn', where, w);
            for (const e of b.errors) add('error', where, e);
        }
        if (b.kind === 'persona') {
            add('warn', where, 'A [story-engine] persona block belongs in your persona\'s description, not in a profiles file, so it is ignored here.');
            continue;
        }
        if (b.kind === 'profiles') {
            if (out.header) add('error', where, `A profiles file has one [story-engine profiles] header; the first is on line ${out.header.line}.`);
            else out.header = { ...b.data, line: b.line };
            continue;
        }
        const entry = { id: b.data.id, line: b.line, data: b.data, usable: b.usable };
        if (b.data.id) {
            if (seen.has(b.data.id)) {
                add('error', where, `The id "${b.data.id}" is already used on line ${seen.get(b.data.id)}. Every profile in a file needs its own id: add an "id:" line to one of them.`);
                entry.usable = false;
            } else seen.set(b.data.id, b.line);
        }
        if (b.kind === 'npc') out.characters.push(entry);
        else if (b.kind === 'space') out.spaces.push(entry);
        else out.items.push(entry);
    }
    if (!blocks.length) add('error', 'file', 'No Story Engine blocks found. A profiles file holds [story-engine npc], [story-engine space] and [story-engine item] blocks.');
    if (out.header) {
        const ids = new Set([...seen.keys()]);
        for (const [old, now] of Object.entries(out.header.renamedFrom)) {
            if (!ids.has(now)) add('error', `line ${out.header.line}`, `renamed from: "${old}" is renamed to "${now}", but no profile in this file has the id "${now}".`);
            if (ids.has(old)) add('error', `line ${out.header.line}`, `renamed from: "${old}" is listed as renamed, but a profile still has that id.`);
        }
        for (const id of out.header.removed) if (ids.has(id)) add('error', `line ${out.header.line}`, `removed: "${id}" is listed as removed, but a profile still has that id.`);
    }
    for (const c of out.characters) if (c.usable) checkCharacterBlock(c, add);
    for (const it of out.items) if (it.usable) checkItemBlock(it, out, forEntry(it, add));
    return out;
}

/** An add() for one profile: an error makes that profile unusable (it is skipped, never half-loaded). */
function forEntry(entry, add) {
    return (level, where, t) => {
        if (level === 'error') entry.usable = false;
        add(level, where, t);
    };
}

function checkCharacterBlock(c, add) {
    const where = `line ${c.line} (${c.data.name})`;
    const core = characterCoreInputs(blockAsCharacter(c.data)).inputs;
    for (const k of ['height or length', 'weight', 'body plan']) {
        if (core[k].how === 'default') add('info', where, `${k}: ${core[k].note}.`);
    }
    if (core['outfit items'].note) add('info', where, `outfit: ${core['outfit items'].note}.`);
}

function checkItemBlock(it, file, add) {
    const where = `line ${it.line} (${it.data.name})`;
    const d = it.data;
    if (!d.owner) add('warn', where, 'An item profile should name its "owner" (a character id or name).');
    if (d.place && d.holder) add('error', where, 'An item is either held ("holder") or set down somewhere ("place"), not both.');
    if (!d.why) add('warn', where, 'Say "why it matters" in one sentence: only significant items get item profiles.');
    void file;
}

/**
 * Checks of a profiles file against the setting file and dice cast loaded with it.
 * @param {object} file     readProfilesFile() result
 * @param {object} setting  a loaded setting (src/core/setting/load.js), or the built-in one
 * @param {object|null} cast a loaded dice cast, or null
 * @returns problems as readProfilesFile gives them
 */
export function checkProfilesAgainst(file, setting, cast = null) {
    const problems = [];
    const add = (level, where, t) => problems.push({ level, where, text: t });
    const plans = new Set([...Object.keys(cast?.bodyPlans ?? {}), ...Object.keys(setting?.bodyPlans ?? {})]);
    const charIds = new Set(file.characters.map(c => c.id));
    const charNames = new Set(file.characters.map(c => c.data.name?.toLowerCase()));
    const spaceIds = new Set(file.spaces.map(s => s.id));
    const hasSettingFile = Boolean(setting && !setting.builtIn);
    const base = add;
    for (const c of file.characters) {
        if (!c.usable) continue;
        const add = forEntry(c, base);
        const where = `line ${c.line} (${c.data.name})`;
        const plan = c.data.bodyPlan;
        if (plan && plans.size && !plans.has(plan) && !plans.has(normalizeFieldName(plan))) add('error', where, `body plan "${plan}" isn't a body plan of the dice cast or the setting file (${[...plans].join(', ')}).`);
        if (plan && !plans.size) add('info', where, `body plan "${plan}" can't be checked: no dice cast or setting file with body plans is loaded.`);
        checkProfileAgainstSetting(c.data.profile, hasSettingFile ? setting : null, (t, level = 'error') => add(level, where, t));
    }
    for (const s of file.spaces) {
        if (!s.usable) continue;
        const add = forEntry(s, base);
        const r = spaceBlockCoreInputs(s.data, setting);
        for (const p of r.problems) add(p.level, `line ${s.line} (${s.data.name})`, p.text);
        if (hasSettingFile && !s.data.region) add('error', `line ${s.line} (${s.data.name})`, `Every space is in a region: add a "region:" line (${Object.keys(setting.regions).join(', ')}).`);
        if (s.data.owner && !charIds.has(s.data.owner) && !charNames.has(s.data.owner.toLowerCase())) add('info', `line ${s.line} (${s.data.name})`, `owner "${s.data.owner}" isn't a character in this file; it can be one in another profiles file.`);
    }
    for (const it of file.items) {
        if (!it.usable) continue;
        const add = forEntry(it, base);
        const where = `line ${it.line} (${it.data.name})`;
        for (const k of ['owner', 'holder']) {
            const v = it.data[k];
            if (v && !charIds.has(v) && !charNames.has(v.toLowerCase())) add('info', where, `${k} "${v}" isn't a character in this file; it can be one in another profiles file.`);
        }
        if (it.data.place && !spaceIds.has(it.data.place)) add('info', where, `place "${it.data.place}" isn't a space id in this file; it is kept as written.`);
    }
    return problems;
}

/**
 * The core inputs of a space block (F-19a, F-20), with what the setting fills in.
 * @returns {{ inputs: object, problems: Array<{level, text}> }}
 */
export function spaceBlockCoreInputs(data, setting) {
    const problems = [];
    const add = (level, text) => problems.push({ level, text });
    const kind = data.spaceKind ? setting?.spaceKinds?.[data.spaceKind] ?? null : null;
    if (data.spaceKind && !kind) add('error', `space kind "${data.spaceKind}" isn't a space kind of the setting (${Object.keys(setting?.spaceKinds ?? {}).join(', ')}).`);
    const core = data.core ?? {};
    const inputs = {};
    const put = (k, value, how, note = '') => { inputs[k] = { value, how, note }; };
    const outdoor = Boolean(kind?.outdoor);
    for (const [k, label] of [['floorLength', 'floor length'], ['floorWidth', 'floor width'], ['ceilingHeight', 'ceiling height']]) {
        if (core[k] !== undefined) put(label, core[k], 'given', 'ft');
        else if (outdoor && k === 'ceilingHeight') put(label, null, 'default', 'none: outdoors');
        else if (outdoor) put(label, null, 'default', 'open: no walls');
        else if (kind) put(label, kind.core[k], 'default', `rolled from the space kind "${kind.id}" when the space is first added to the library`);
        else {
            put(label, null, 'default', 'missing');
            add('error', `"${label}" is missing. Give it, or name a "space kind" to fill it from.`);
        }
    }
    if (core.surfaces?.length) put('surfaces', core.surfaces, 'given');
    else if (kind) put('surfaces', kind.core.surfaces, 'default', `from the space kind "${kind.id}"`);
    else { put('surfaces', [], 'default', 'missing'); add('error', '"surfaces" is missing: give at least the floor (or the ground), for example "surfaces: floor 5,000 lb non-absorbent".'); }
    if (core.openings) put('openings', core.openings, 'given');
    else if (kind) put('openings', kind.core.openings, 'default', `from the space kind "${kind.id}"`);
    else {
        put('openings', [], 'default', 'none');
        if (!outdoor) add('warn', 'This space has no "openings", so nobody could get in or out. Add at least a door.');
    }
    const sizeClasses = setting?.rules?.sizeClasses ?? {};
    if (core.builtFor) {
        if (core.builtFor === 'owner') {
            if (!data.owner) add('error', '"built for: owner" needs an "owner:" line.');
            put('built-for size class', 'owner', 'given');
        } else if (!sizeClasses[core.builtFor]) add('error', `built for "${core.builtFor}" isn't a size class (${Object.keys(sizeClasses).join(', ')}), or "owner".`);
        else put('built-for size class', core.builtFor, 'given');
    } else if (kind) put('built-for size class', kind.defaultSizeClass, 'default', `the space kind's default size class`);
    else {
        const only = Object.keys(sizeClasses);
        if (only.length === 1) put('built-for size class', only[0], 'default', 'the setting\'s only size class');
        else { put('built-for size class', null, 'default', 'missing'); add('error', `"built for" is missing: name a size class (${only.join(', ')}) or "owner", or a "space kind" to take it from.`); }
    }
    put('ventilation', core.ventilation ?? (kind ? kind.core.ventilation[0] : (outdoor ? 'open air' : 'normal')), core.ventilation ? 'given' : 'default');
    put('light', core.light ?? (kind ? kind.core.light[0] : 'normal'), core.light ? 'given' : 'default');
    put('sightline blockers', core.sightlineBlockers ?? [], core.sightlineBlockers ? 'given' : 'default');
    put('fixed objects', core.fixedObjects ?? [], core.fixedObjects ? 'given' : 'default');
    const acc = core.accommodations ?? [];
    for (const a of acc) if (setting && !setting.rules.accommodations[a]) add('error', `accommodation "${a}" isn't one of the setting's accommodations (${Object.keys(setting.rules.accommodations).join(', ') || 'none defined'}).`);
    put('accommodations', [...new Set([...acc, ...(setting?.rules?.defaultAccommodations ?? [])])], acc.length ? 'given' : 'default');
    if (data.region) {
        if (setting && !setting.regions[data.region]) add('error', `region "${data.region}" isn't a region of the setting (${Object.keys(setting.regions).join(', ')}).`);
        put('region', data.region, 'given');
    } else put('region', setting?.defaultRegion ?? null, 'default', 'the setting\'s default region');
    put('status', core.status ?? 'intact', core.status ? 'given' : 'default');
    if (data.hidden && setting && !setting.builtIn && !setting.secrets[data.hidden]) add('error', `hidden "${data.hidden}" isn't a secret in the setting file.`);
    const types = new Set([...CORE_EMITTER_TYPES, ...Object.keys(setting?.senses?.emitterTypes ?? {})]);
    for (const e of data.emitters ?? []) if (!types.has(e.type)) add('error', `emits ${e.type}: "${e.type}" isn't an emitter type (${[...types].join(', ')}).`);
    return { inputs, problems };
}

// ---- Re-loading a profiles file (F-24d) -----------------------------------------------------------

/** The profile id a chat character answers to: its stored one, or the one its name makes. */
export function characterProfileId(ch) {
    return ch?.profileId ?? profileIdFromName(ch?.name ?? '');
}

const show = v => (v === undefined || v === null ? '(none)' : Array.isArray(v) ? (v.map(x => (typeof x === 'object' ? (x.what ? `${x.what}, ${x.where}` : JSON.stringify(x)) : String(x))).join('; ') || '(none)') : typeof v === 'object' ? JSON.stringify(v) : String(v));

/**
 * What would change if a chat's hand-written character took a profile's values (F-24d).
 * Values you set yourself (source "you") on fixed traits are never replaced (F-15a): they are listed
 * with kept: true.
 * @param {object} ch      the chat's character record
 * @param {object} data    the profile block's data
 * @param {(field: string) => string} ruleOf  the character's rule for a field ('fixed'|'changeable'|'event')
 * @returns {Array<{ what: string, chat: string, file: string, kept: boolean, reason: string }>}
 */
export function profileDiff(ch, data, ruleOf = () => 'fixed') {
    const out = [];
    const push = (what, chat, file, kept = false, reason = '') => out.push({ what, chat: show(chat), file: show(file), kept, reason });
    if ((ch.name ?? '') !== (data.name ?? '')) push('name', ch.name, data.name);
    if (show(ch.aliases ?? []) !== show(data.aliases ?? [])) push('aliases', ch.aliases, data.aliases);
    const fileFields = blockAsCharacter(data).fields;
    const keys = new Set([...Object.keys(fileFields), ...Object.keys(ch.fields ?? {}).filter(k => ch.fields[k].src === 'authored')]);
    for (const k of [...keys].sort()) {
        const cur = ch.fields?.[k];
        const inc = fileFields[k];
        // Measurements show with their unit ("150 lb"); a ft-in value already carries it.
        const withUnit = f => (f && f.unit && f.unit !== 'ft-in' && typeof f.value === 'number' ? `${f.value} ${f.unit}` : f?.value);
        const cv = cur ? withUnit(cur) : undefined;
        const iv = inc ? withUnit(inc) : undefined;
        if (show(cv) === show(iv)) continue;
        const label = k.replace(/_/g, ' ');
        if (cur && cur.src === 'you' && ruleOf(k) !== 'changeable') push(label, cv, iv, true, 'you set this yourself, so the file can\'t replace it');
        else if (!inc && cur && cur.src !== 'authored') continue; // a story or roll value the file never set
        else push(label, cv, iv);
    }
    const before = ch.profile ?? {};
    const after = data.profile ?? {};
    for (const k of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
        if (show(before[k]) !== show(after[k])) push(`${k} (profile key)`, before[k], after[k]);
    }
    return out;
}
