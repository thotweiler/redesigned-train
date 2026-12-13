// Cast files, format 1: read a cast (already parsed from JSON), check it, and normalise it into
// the shape the roller and the Scale module use. Pure; no SillyTavern imports. Bundled into the
// standalone validator, so every message here is written for a reader who has never seen the code.
// Format spec: docs/phase-2-design.md section 1 and the author's guide.

import { normalizeFieldName } from '../fields.js';
import { isPlainObject } from '../util.js';
import { compileExpr } from './expr.js';
import { parseTemplate, templateRefs } from './template.js';
import { RESERVED_CAST_KEYS } from '../reserved.js';
import { RESERVED_CHARACTER_KEYS, isReservedTraitName } from '../profile-keys.js';

// 2 (v0.3.2): a cast holds no characters; hand-written characters are a characters file.
export const CAST_FORMAT = 2;

export const TRAIT_TYPES = new Set(['choice', 'measure', 'number', 'text', 'list', 'features', 'name', 'modifiers']);
export const RULES = new Set(['fixed', 'changeable', 'event']);
export const LENGTH_UNITS = new Set(['mm', 'cm', 'm', 'in', 'ft', 'ft-in']);
export const MASS_UNITS = new Set(['g', 'kg', 'lb']);
const STEP_KEYS = new Set(['trait', 'when', 'chance', 'from', 'value', 'range', 'unit', 'shape', 'round', 'formula', 'pick', 'where', 'template', 'note']);
const AFTER_KEYS = new Set(['trait', 'when', 'chance', 'add', 'pick', 'set', 'shift', 'note']);
const COMPARE_OPS = new Set(['<', '<=', '>', '>=', '=', '!=']);
const POSTURES = ['standing', 'sitting', 'lying'];
// Top-level sections that would hold characters. A cast never does: they are refused.
const CHARACTER_KEYS = new Set(['npcs', 'characters', 'roster', 'people', 'cast']);
const TOP_KEYS = new Set(['storyEngineCast', 'id', 'name', 'edition', 'units', 'traits', 'lists', 'templates', 'bodyPlans', 'modifiers', 'kinds', 'requests', 'encounterGroupKinds', 'note', ...Object.keys(RESERVED_CAST_KEYS.top)]);
// Setting-wide sections: they belong in the setting file (REQUIREMENTS.md F-7; three file types,
// 2026-12-13). A dice cast that has one still loads, with a warning, and the section is ignored.
const SETTING_SECTIONS = {
    fronts: 'plot.fronts', contact: 'senses', plot: 'plot', rules: 'rules', spaceKinds: 'spaceKinds', regions: 'regions',
    factions: 'factions', reputation: 'reputation', secrets: 'secrets', relationships: 'relationships', conditions: 'conditions',
    senses: 'senses', settingRules: 'rules', groupKinds: null,
};
const BODY_PLAN_KEYS = new Set(['name', 'from', 'density', 'exponent', 'dimensions', 'height', 'limits', 'postures', 'capabilities', 'movement', 'locations', 'note', ...Object.keys(RESERVED_CAST_KEYS.bodyPlan)]);
// Traits every cast has, whether it lists them or not.
const BUILT_IN = {
    name: { type: 'name', rule: 'fixed', narrator: 'basics', request: 'replace' },
    body_plan: { type: 'choice', rule: 'event', narrator: 'basics', request: 'replace' },
    features: { type: 'features', rule: 'event', narrator: 'details', request: 'append' },
    body_variation: { type: 'hidden', rule: 'fixed', narrator: false, request: false },
};

/**
 * Read a cast object (or JSON text).
 * @returns {{ ok: boolean, cast: object|null, problems: Array<{level: 'error'|'warn'|'info', where: string, text: string}>, refused: string|null }}
 *   refused: a plain-English reason the cast can't be used at all (wrong format number, not a cast).
 */
export function loadCast(input) {
    const problems = [];
    const add = (level, where, text) => problems.push({ level, where, text });
    let raw = input;
    if (typeof input === 'string') {
        try {
            raw = JSON.parse(input);
        } catch (e) {
            const msg = /\[story-engine( npc)?\]/i.test(input)
                ? 'This file holds [story-engine] blocks (a profiles file or a persona), not a dice cast. A dice cast is a generator and holds no characters: load profiles files under Profiles file.'
                : jsonErrorText(input, e);
            return { ok: false, cast: null, problems: [{ level: 'error', where: 'file', text: msg }], refused: msg };
        }
    }
    if (!isPlainObject(raw)) {
        const msg = 'This file isn\'t a Story Engine cast: it should be one JSON object { ... }.';
        return { ok: false, cast: null, problems: [{ level: 'error', where: 'file', text: msg }], refused: msg };
    }
    const fmt = formatCheck(raw);
    if (fmt) return { ok: false, cast: null, problems: [{ level: 'error', where: 'storyEngineCast', text: fmt }], refused: fmt };

    // A cast is a generator: it defines how characters are rolled and holds no characters.
    for (const k of Object.keys(raw)) {
        if (!CHARACTER_KEYS.has(k)) continue;
        const n = Array.isArray(raw[k]) ? raw[k].length : isPlainObject(raw[k]) ? Object.keys(raw[k]).length : 0;
        const move = n ? `Move the ${n === 1 ? 'character' : `${n} characters`} in "${k}" to a characters file of [story-engine npc] blocks (author's guide §3), and delete "${k}" from the cast.` : `Delete "${k}" from the cast.`;
        add('error', k, `A cast is a generator: it defines how characters are rolled and holds no characters. ${move}`);
    }
    for (const k of Object.keys(raw)) {
        if (CHARACTER_KEYS.has(k)) continue;
        if (Object.hasOwn(SETTING_SECTIONS, k)) {
            if (raw[k] === null || raw[k] === undefined) continue;
            if (k === 'groupKinds') add('warn', k, '"groupKinds" is now called "encounterGroupKinds", so this section is ignored. Rename it.');
            else add('warn', k, `"${k}" belongs in the setting file (as "${SETTING_SECTIONS[k]}"), not in a dice cast, so it is ignored here. Move it to the setting file.`);
            continue;
        }
        if (!TOP_KEYS.has(k)) add('warn', k, `"${k}" isn't part of cast format ${CAST_FORMAT}, so it is ignored. Check the spelling against the author's guide.`);
    }
    const cast = {
        format: CAST_FORMAT,
        id: '',
        name: '',
        edition: typeof raw.edition === 'string' ? raw.edition : '',
        units: { length: 'cm', mass: 'kg' },
        traits: {},
        lists: {},
        templates: {},
        bodyPlans: {},
        modifiers: {},
        kinds: {},
        requests: { vocabulary: [], aliases: {}, bounds: {}, groups: {}, maxPerRequest: 8 },
        // Encounter group kinds (REQUIREMENTS.md F-1b): checked from v0.4.0, rolled from Phase 3.
        encounterGroupKinds: {},
        // Sections kept as they are for modules that arrive later (src/core/reserved.js).
        reserved: {},
        counts: {},
    };

    if (typeof raw.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(raw.id)) {
        add('error', 'id', 'The cast needs an "id" made of lowercase letters, digits and dashes (for example "maple-hall"). Chats remember their cast by it.');
    } else cast.id = raw.id;
    if (typeof raw.name !== 'string' || !raw.name.trim()) add('error', 'name', 'The cast needs a "name" (shown in the panel).');
    else cast.name = raw.name.trim();

    if (raw.units !== undefined) {
        if (!isPlainObject(raw.units)) add('error', 'units', '"units" should be an object like { "length": "cm", "mass": "kg" }.');
        else {
            if (raw.units.length !== undefined) {
                if (LENGTH_UNITS.has(raw.units.length)) cast.units.length = raw.units.length;
                else add('error', 'units.length', `"${raw.units.length}" isn't a length unit Story Engine knows. Use one of: ${[...LENGTH_UNITS].join(', ')}.`);
            }
            if (raw.units.mass !== undefined) {
                if (MASS_UNITS.has(raw.units.mass)) cast.units.mass = raw.units.mass;
                else add('error', 'units.mass', `"${raw.units.mass}" isn't a weight unit Story Engine knows. Use one of: ${[...MASS_UNITS].join(', ')}.`);
            }
        }
    }

    // A dice cast holds character kinds, encounter group kinds, or both (MK-12: a cast of only
    // encounter group kinds needs no traits, body plans or character kinds).
    const groupsOnly = raw.kinds === undefined && isPlainObject(raw.encounterGroupKinds) && Object.keys(raw.encounterGroupKinds).length > 0;
    readTraits(groupsOnly && raw.traits === undefined ? {} : raw.traits, cast, add);
    readLists(raw.lists, cast, add);
    readTemplates(raw.templates, cast, add);
    if (!groupsOnly || raw.bodyPlans !== undefined) readBodyPlans(raw.bodyPlans, cast, add);
    readModifiers(raw.modifiers, cast, add);
    if (!groupsOnly) readKinds(raw.kinds, cast, add);
    readRequests(raw.requests, cast, add);
    readEncounterGroupKinds(raw.encounterGroupKinds, cast, add);
    for (const [key, who] of Object.entries(RESERVED_CAST_KEYS.top)) {
        if (raw[key] === undefined || raw[key] === null) continue;
        cast.reserved[key] = raw[key];
        add('info', key, `This cast has a "${key}" section. It is read by ${who}, which arrives in a later version; for now it is kept as it is.`);
    }

    crossCheck(cast, add);
    cast.counts = countCast(cast);
    const ok = !problems.some(p => p.level === 'error');
    return { ok, cast, problems, refused: null };
}

/** The format-number check, shared with the extension's import and the validator. */
export function formatCheck(raw) {
    if (isPlainObject(raw) && !('storyEngineCast' in raw) && 'storyEngineSetting' in raw) {
        return 'This file is a setting file, not a dice cast. Import it under Setting file.';
    }
    if (!isPlainObject(raw) || !('storyEngineCast' in raw)) {
        return 'This file isn\'t a Story Engine cast: it has no "storyEngineCast" format number at the top.';
    }
    const n = raw.storyEngineCast;
    if (n !== CAST_FORMAT && String(n) !== String(CAST_FORMAT)) {
        return `This cast is written for cast format ${n}; this version of Story Engine reads cast format ${CAST_FORMAT}. Update Story Engine, or ask your SillyTavern project for a format ${CAST_FORMAT} cast.`;
    }
    return null;
}

function jsonErrorText(text, e) {
    const m = String(e.message).match(/position (\d+)/i);
    if (m) {
        const pos = Number(m[1]);
        const before = text.slice(0, pos);
        const line = before.split('\n').length;
        const col = pos - before.lastIndexOf('\n');
        return `The file isn't valid JSON: problem at line ${line}, column ${col} (${e.message}). Common causes: a missing comma, a trailing comma, or a quote that isn't closed.`;
    }
    return `The file isn't valid JSON (${e.message}). Common causes: a missing comma, a trailing comma, or a quote that isn't closed.`;
}

// ---- Traits --------------------------------------------------------------------------------

function readTraits(raw, cast, add) {
    if (!isPlainObject(raw)) {
        add('error', 'traits', 'The cast needs a "traits" object listing every trait it rolls.');
        raw = {};
    }
    for (const [k, def] of Object.entries(raw)) {
        const key = normalizeFieldName(k);
        const where = `trait "${k}"`;
        if (!key) { add('error', where, 'A trait name is empty.'); continue; }
        if (isReservedTraitName(k)) { add('error', where, `"${k}" is a reserved profile key (${RESERVED_CHARACTER_KEYS.join(', ')}): Story Engine reads it itself, so a dice cast trait can't use the name. Rename the trait.`); continue; }
        if (!isPlainObject(def)) { add('error', where, 'Each trait should be an object like { "type": "choice" }.'); continue; }
        const type = def.type ?? 'text';
        if (!TRAIT_TYPES.has(type)) {
            add('error', where, `"${type}" isn't a trait type. Use one of: ${[...TRAIT_TYPES].join(', ')}.`);
            continue;
        }
        const t = {
            key,
            label: typeof def.label === 'string' && def.label.trim() ? def.label.trim() : key.replace(/_/g, ' '),
            type,
            dimension: null,
            unit: null,
            rule: 'fixed',
            narrator: type === 'name' ? 'basics' : 'details',
            request: false,
            joiner: typeof def.joiner === 'string' ? def.joiner : '; ',
            max: null,
        };
        if (type === 'modifiers') {
            if (def.max !== undefined) {
                if (Number.isInteger(def.max) && def.max >= 1) t.max = def.max;
                else add('error', where, '"max" must be a whole number, 1 or more: how many modifiers one character can have.');
            }
            if (def.request === 'append' || def.request === undefined) t.request = def.request ?? false;
        }
        if (type === 'measure') {
            if (def.dimension !== 'length' && def.dimension !== 'mass') {
                add('error', where, 'A "measure" trait needs "dimension": "length" or "mass".');
            } else t.dimension = def.dimension;
            if (def.unit !== undefined) {
                const ok = t.dimension === 'mass' ? MASS_UNITS.has(def.unit) : LENGTH_UNITS.has(def.unit);
                if (!ok) add('error', where, `"${def.unit}" isn't a ${t.dimension ?? 'measurement'} unit Story Engine knows.`);
                else t.unit = def.unit;
            }
        }
        if (type === 'number' && def.unit !== undefined) t.unit = String(def.unit);
        if (def.rule !== undefined) {
            if (RULES.has(def.rule)) t.rule = def.rule;
            else add('error', where, `"rule" must be "fixed", "changeable" or "event" (fixed, but can change through a change event), not "${def.rule}".`);
        }
        if (def.narrator !== undefined) {
            if (def.narrator === false || def.narrator === 'basics' || def.narrator === 'details') t.narrator = def.narrator;
            else add('error', where, '"narrator" must be "basics", "details" or false.');
        }
        if (def.request !== undefined) {
            if (def.request === false || def.request === 'replace' || def.request === 'append') t.request = def.request;
            else add('error', where, '"request" must be "replace" (what you ask for is the value), "append" (what you ask for is kept and the dice add to it) or false.');
            if (t.request === 'append' && !['list', 'text', 'features', 'modifiers'].includes(type)) {
                add('error', where, `"request": "append" only works on list, text and features traits; a ${type} trait holds one value, so use "replace".`);
                t.request = 'replace';
            }
        }
        for (const extra of Object.keys(def)) {
            if (!['type', 'label', 'dimension', 'unit', 'rule', 'narrator', 'request', 'joiner', 'max', 'note'].includes(extra)) {
                add('warn', where, `"${extra}" isn't a trait setting, so it is ignored.`);
            }
        }
        cast.traits[key] = t;
    }
    for (const [key, def] of Object.entries(BUILT_IN)) {
        if (!cast.traits[key]) {
            cast.traits[key] = { key, label: key.replace(/_/g, ' '), type: def.type, dimension: null, unit: null, rule: def.rule, narrator: def.narrator, request: def.request, joiner: '; ', max: null };
        }
    }
    cast.traits.body_variation = { ...cast.traits.body_variation, type: 'hidden', narrator: false, request: false };
}

/** The unit a measure trait is rolled and shown in. */
export function traitUnit(cast, trait) {
    const t = cast.traits[trait];
    if (!t) return null;
    if (t.type === 'measure') return t.unit ?? (t.dimension === 'mass' ? cast.units.mass : cast.units.length);
    if (t.type === 'number') return t.unit;
    return null;
}

// ---- Lists ---------------------------------------------------------------------------------

function readLists(raw, cast, add) {
    if (!isPlainObject(raw)) {
        add('error', 'lists', 'The cast needs a "lists" object (the choice lists the dice roll from).');
        return;
    }
    for (const [id, def] of Object.entries(raw)) {
        const where = `list "${id}"`;
        let entries;
        const list = { id, repeats: 'no', ordered: false, entries: [] };
        if (Array.isArray(def)) entries = def;
        else if (isPlainObject(def)) {
            entries = def.entries;
            if (!Array.isArray(entries)) { add('error', where, 'A list written as an object needs an "entries" array.'); entries = []; }
            if (def.repeats !== undefined) {
                if (['no', 'chat', 'yes'].includes(def.repeats)) list.repeats = def.repeats;
                else add('error', where, '"repeats" must be "no" (never twice in one character), "chat" (never twice in the same chat) or "yes".');
            }
            if (def.ordered !== undefined) list.ordered = def.ordered === true;
            for (const extra of Object.keys(def)) {
                if (!['entries', 'repeats', 'ordered', 'note'].includes(extra)) add('warn', where, `"${extra}" isn't a list setting, so it is ignored.`);
            }
        } else {
            add('error', where, 'A list should be an array of entries, or { "entries": [...] }.');
            continue;
        }
        if (!entries.length) add('error', where, 'This list is empty.');
        entries.forEach((e, i) => {
            const ew = `${where}, entry ${i + 1}`;
            const entry = readEntry(e, ew, add);
            if (entry) list.entries.push(entry);
        });
        if (list.entries.length && !list.entries.some(e => e.weight > 0)) add('error', where, 'Every entry has weight 0, so nothing can ever be picked.');
        cast.lists[id] = list;
    }
}

function readEntry(e, where, add) {
    if (typeof e === 'string' || typeof e === 'number') return makeEntry(String(e), 1, null, null, null, null);
    if (!isPlainObject(e)) { add('error', where, 'An entry should be text, or an object with a "value".'); return null; }
    if (e.value === undefined || e.value === null || String(e.value) === '') { add('error', where, 'This entry has no "value".'); return null; }
    let weight = 1;
    if (e.weight !== undefined) {
        if (typeof e.weight !== 'number' || !Number.isFinite(e.weight) || e.weight < 0) add('error', where, `"weight" must be a number, 0 or more (got ${JSON.stringify(e.weight)}).`);
        else weight = e.weight;
    }
    const when = e.when !== undefined ? readWhen(e.when, where, add) : null;
    let set = null;
    if (e.set !== undefined) {
        if (!isPlainObject(e.set)) add('error', where, '"set" should be an object like { "form": "feral" }.');
        else {
            set = {};
            for (const [k, v] of Object.entries(e.set)) set[normalizeFieldName(k)] = String(v);
        }
    }
    let group = null;
    if (e.group !== undefined) {
        if (typeof e.group !== 'string' || !e.group.trim()) add('error', where, '"group" should be a short name; entries with the same group never go to the same character.');
        else group = e.group.trim().toLowerCase();
    }
    let data = null;
    if (e.data !== undefined) {
        if (!isPlainObject(e.data)) add('error', where, '"data" should be an object of named columns.');
        else data = e.data;
    }
    for (const extra of Object.keys(e)) {
        if (!['value', 'weight', 'when', 'set', 'group', 'data', 'note'].includes(extra)) add('warn', where, `"${extra}" isn't an entry setting, so it is ignored.`);
    }
    return makeEntry(String(e.value), weight, when, set, group, data);
}

function makeEntry(value, weight, when, set, group, data) {
    let ref = null;
    let v = value;
    if (value.startsWith('@@')) v = value.slice(1);
    else if (value.startsWith('@')) ref = value.slice(1);
    return { value: ref ? null : v, ref, weight, when, set, group, data };
}

// ---- Conditions ----------------------------------------------------------------------------

/**
 * `when` → { tests: [{ trait, kind: 'eq'|'any'|'list'|'cmp', ... }], not: when|null }
 */
export function readWhen(raw, where, add) {
    if (!isPlainObject(raw)) {
        add('error', where, '"when" should be an object like { "species": "husky" }.');
        return null;
    }
    const out = { tests: [], not: null };
    for (const [k, v] of Object.entries(raw)) {
        if (k === 'not') {
            out.not = readWhen(v, `${where} (not)`, add);
            continue;
        }
        const trait = normalizeFieldName(k);
        if (typeof v === 'string') {
            out.tests.push(v.startsWith('@') && !v.startsWith('@@') ? { trait, kind: 'list', list: v.slice(1) } : { trait, kind: 'eq', value: v.replace(/^@@/, '@') });
        } else if (typeof v === 'number' || typeof v === 'boolean') {
            out.tests.push({ trait, kind: 'eq', value: String(v) });
        } else if (Array.isArray(v)) {
            out.tests.push({ trait, kind: 'any', options: v.map(x => String(x)).map(s => (s.startsWith('@') && !s.startsWith('@@')) ? { list: s.slice(1) } : { value: s.replace(/^@@/, '@') }) });
        } else if (isPlainObject(v)) {
            const ops = [];
            for (const [op, n] of Object.entries(v)) {
                if (!COMPARE_OPS.has(op)) { add('error', where, `"${op}" isn't a comparison. Use <, <=, >, >=, = or !=.`); continue; }
                if (typeof n !== 'number') { add('error', where, `The comparison ${op} needs a number.`); continue; }
                ops.push({ op, n });
            }
            out.tests.push({ trait, kind: 'cmp', ops });
        } else {
            add('error', where, `The condition on "${k}" can't be read.`);
        }
    }
    return out;
}

// ---- Templates -----------------------------------------------------------------------------

function readTemplates(raw, cast, add) {
    if (raw === undefined) return;
    if (!isPlainObject(raw)) { add('error', 'templates', '"templates" should be an object of named templates.'); return; }
    for (const [id, text] of Object.entries(raw)) {
        const where = `template "${id}"`;
        if (typeof text !== 'string') { add('error', where, 'A template should be text.'); continue; }
        const parsed = parseTemplate(text);
        for (const p of parsed.problems) add('error', where, p);
        cast.templates[id] = { id, text, parts: parsed.parts };
    }
}

// ---- Body plans ----------------------------------------------------------------------------

/** Read body plans into target.bodyPlans (a dice cast, or a setting file: REQUIREMENTS.md F-3b). */
export function readBodyPlans(raw, cast, add) {
    if (!isPlainObject(raw) || !Object.keys(raw).length) {
        add('error', 'bodyPlans', 'The cast needs a "bodyPlans" object with at least one body plan.');
        return;
    }
    for (const [id, def] of Object.entries(raw)) {
        const where = `body plan "${id}"`;
        if (!isPlainObject(def)) { add('error', where, 'A body plan should be an object.'); continue; }
        const bp = {
            id,
            name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id,
            from: normalizeFieldName(def.from ?? 'weight'),
            density: 1,
            exponent: null,
            dims: {},
            height: null,
            limits: {},
            postures: {},
            capabilities: {},
            movement: typeof def.movement === 'string' ? def.movement.trim() : '',
            locations: {},
            formulas: [],
            reserved: {},
        };
        if (def.density !== undefined) {
            if (typeof def.density === 'number' && def.density > 0) bp.density = def.density;
            else add('error', where, '"density" must be a number above 0 (kg per litre; water is 1).');
        }
        if (def.exponent !== undefined) {
            if (typeof def.exponent === 'number' && def.exponent > 0) bp.exponent = def.exponent;
            else add('error', where, '"exponent" must be a number above 0.');
        }
        if (!isPlainObject(def.dimensions) || !Object.keys(def.dimensions).length) {
            add('error', where, 'A body plan needs "dimensions" (for example shoulder height, length, width), each with a "ratio", an "of" + "fraction", or a "formula".');
        } else {
            for (const [dn, dd] of Object.entries(def.dimensions)) {
                const dkey = normalizeFieldName(dn);
                const dw = `${where}, dimension "${dn}"`;
                if (!isPlainObject(dd)) { add('error', dw, 'Each dimension should be an object.'); continue; }
                const d = { key: dkey, ratio: null, of: null, fraction: null, formula: null, formulaText: null, variation: 0 };
                const forms = ['ratio' in dd, 'of' in dd || 'fraction' in dd, 'formula' in dd].filter(Boolean).length;
                if (forms !== 1) add('error', dw, 'Give exactly one of: "ratio", "of" with "fraction", or "formula".');
                if ('ratio' in dd) {
                    if (typeof dd.ratio === 'number' && dd.ratio > 0) d.ratio = dd.ratio;
                    else add('error', dw, '"ratio" must be a number above 0.');
                }
                if ('of' in dd || 'fraction' in dd) {
                    if (typeof dd.of !== 'string') add('error', dw, '"of" must name another dimension of this body plan.');
                    else d.of = normalizeFieldName(dd.of);
                    if (typeof dd.fraction === 'number' && dd.fraction > 0) d.fraction = dd.fraction;
                    else add('error', dw, '"fraction" must be a number above 0.');
                }
                if ('formula' in dd) {
                    const c = compileExpr(dd.formula);
                    if (!c.ok) add('error', dw, c.error);
                    else { d.formula = c; d.formulaText = String(dd.formula); bp.formulas.push(dkey); }
                }
                if (dd.variation !== undefined) {
                    if (typeof dd.variation === 'number' && dd.variation >= 0 && dd.variation < 1) d.variation = dd.variation;
                    else add('error', dw, '"variation" must be a number from 0 up to (not including) 1, for example 0.06 for plus or minus 6%.');
                }
                bp.dims[dkey] = d;
            }
        }
        if (def.height !== undefined) {
            const h = normalizeFieldName(def.height);
            if (!bp.dims[h]) add('error', where, `"height" names "${def.height}", which isn't one of this plan's dimensions.`);
            else bp.height = h;
        } else if (bp.dims.height) bp.height = 'height';
        else add('error', where, 'Say which dimension is this body plan\'s "height" (for a four-legged plan, usually shoulder height).');
        if (def.limits !== undefined) {
            if (!isPlainObject(def.limits)) add('error', where, '"limits" should be an object like { "weight": [0.01, 900] }.');
            else for (const [k, v] of Object.entries(def.limits)) {
                if (!Array.isArray(v) || v.length !== 2 || v.some(n => typeof n !== 'number') || v[0] > v[1]) add('error', where, `The limit for "${k}" should be [lowest, highest] in cm or kg.`);
                else bp.limits[normalizeFieldName(k)] = v;
            }
        }
        if (!isPlainObject(def.postures)) add('error', where, 'A body plan needs "postures": standing, sitting and lying, each { "length", "width", "height" }.');
        else for (const p of POSTURES) {
            const pd = def.postures[p];
            if (!isPlainObject(pd)) { add('error', where, `The "${p}" posture is missing.`); continue; }
            bp.postures[p] = {};
            for (const axis of ['length', 'width', 'height']) {
                const c = compileExpr(pd[axis] ?? '');
                if (!c.ok) add('error', `${where}, ${p} ${axis}`, pd[axis] === undefined ? `The ${p} posture has no ${axis}.` : c.error);
                else bp.postures[p][axis] = { text: String(pd[axis]), expr: c };
            }
        }
        if (def.capabilities !== undefined) {
            if (!isPlainObject(def.capabilities)) add('error', where, '"capabilities" should be an object like { "stairs": "yes" }.');
            else for (const [k, v] of Object.entries(def.capabilities)) {
                const cap = typeof v === 'string' ? { can: v, note: '' } : (isPlainObject(v) ? { can: v.can, note: typeof v.note === 'string' ? v.note : '' } : null);
                if (!cap || !['yes', 'no', 'limited'].includes(cap.can)) add('error', `${where}, capability "${k}"`, 'A capability is "yes", "no" or "limited", or { "can": "limited", "note": "..." }.');
                else bp.capabilities[normalizeFieldName(k)] = cap;
            }
        }
        if (def.locations !== undefined) {
            if (!isPlainObject(def.locations)) add('error', where, '"locations" should be named groups of body locations, like { "body": ["head", "tail"] }.');
            else for (const [g, list] of Object.entries(def.locations)) {
                if (!Array.isArray(list) || !list.length || list.some(x => typeof x !== 'string')) add('error', `${where}, locations "${g}"`, 'A location group is a list of location names.');
                else bp.locations[g.toLowerCase()] = list.map(s => s.trim());
            }
        }
        checkLocationSpelling(bp, where, add);
        for (const [key, who] of Object.entries(RESERVED_CAST_KEYS.bodyPlan)) {
            if (def[key] === undefined || def[key] === null) continue;
            bp.reserved[key] = def[key];
            add('info', where, `"${key}" is read by ${who}, which arrives in a later version; for now it is kept as it is.`);
        }
        for (const extra of Object.keys(def)) {
            if (!BODY_PLAN_KEYS.has(extra)) add('warn', where, `"${extra}" isn't a body plan setting, so it is ignored.`);
        }
        cast.bodyPlans[id] = bp;
    }
}

/**
 * A body plan's location names are its one vocabulary of body areas (features now; clothing,
 * visibility and contact later). The same area spelled two ways would split it in two.
 */
function checkLocationSpelling(bp, where, add) {
    const seen = new Map();
    for (const list of Object.values(bp.locations)) {
        for (const name of list) {
            const key = locationKey(name);
            const prev = seen.get(key);
            if (prev !== undefined && prev !== name) {
                add('warn', where, `The location "${name}" is also spelled "${prev}". Use one spelling: features, clothing and contact treat locations by name.`);
            }
            if (prev === undefined) seen.set(key, name);
        }
    }
}

export function locationKey(name) {
    return String(name).trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}

// ---- Modifiers (variant subtypes) ------------------------------------------------------------

/**
 * A modifier is a layer on a base character ("fire-touched", "star-born"): which bases and forms it
 * applies to, what it adds, replaces or restricts, how it adjusts the body, and how it stacks.
 * Defined only in the cast; the roller applies any modifier without code changes.
 */
function readModifiers(raw, cast, add) {
    if (raw === undefined) return;
    if (!isPlainObject(raw)) { add('error', 'modifiers', '"modifiers" should be an object of named modifiers.'); return; }
    for (const [id, def] of Object.entries(raw)) {
        const where = `modifier "${id}"`;
        if (!isPlainObject(def)) { add('error', where, 'A modifier should be an object.'); continue; }
        const m = {
            id,
            name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id,
            appliesTo: def.appliesTo !== undefined ? readWhen(def.appliesTo, `${where}, appliesTo`, add) : null,
            group: typeof def.group === 'string' && def.group.trim() ? def.group.trim().toLowerCase() : null,
            excludes: [],
            priority: 0,
            add: {},
            replace: {},
            restrict: {},
            body: { density: 1, dims: {} },
        };
        if (def.excludes !== undefined) {
            if (!Array.isArray(def.excludes)) add('error', where, '"excludes" should be a list of modifier names.');
            else m.excludes = def.excludes.map(x => String(x).toLowerCase());
        }
        if (def.priority !== undefined) {
            if (typeof def.priority === 'number') m.priority = def.priority;
            else add('error', where, '"priority" must be a number; when two modifiers replace the same trait, the higher one wins.');
        }
        for (const part of ['add', 'replace', 'restrict']) {
            if (def[part] === undefined) continue;
            if (!isPlainObject(def[part])) { add('error', where, `"${part}" should be an object of traits.`); continue; }
            for (const [k, v] of Object.entries(def[part])) {
                const key = normalizeFieldName(k);
                const w = `${where}, ${part} "${k}"`;
                if (part === 'restrict') {
                    const opts = Array.isArray(v) ? v.map(String) : (typeof v === 'string' ? [v] : null);
                    if (!opts || !opts.length) { add('error', w, '"restrict" lists the values that are still allowed, like ["black", "red"] or "@fire-colours".'); continue; }
                    m.restrict[key] = opts;
                } else if (part === 'replace') {
                    if (typeof v === 'string' || typeof v === 'number') m.replace[key] = { value: String(v) };
                    else if (Array.isArray(v) && v.length) m.replace[key] = { inline: v.map(String) };
                    else add('error', w, '"replace" gives a value, a list like "@ember-eyes", or a list of options.');
                } else {
                    if (typeof v === 'string' || typeof v === 'number') m.add[key] = { values: [String(v)], pick: [1, 1] };
                    else if (Array.isArray(v)) m.add[key] = { values: v.map(String), pick: null };
                    else if (isPlainObject(v) && typeof v.from === 'string') {
                        const p = v.pick ?? 1;
                        const pick = Array.isArray(p) && p.length === 2 ? p : (Number.isInteger(p) ? [p, p] : [1, 1]);
                        m.add[key] = { values: [v.from], pick, whereGroup: typeof v.where === 'string' ? v.where.toLowerCase() : null };
                    } else add('error', w, '"add" gives a value, a list of values, a list like "@fire-marks", or { "from": "@list", "pick": 1 }.');
                }
            }
        }
        if (def.body !== undefined) {
            if (!isPlainObject(def.body)) add('error', where, '"body" should be an object of multipliers, like { "density": 0.9, "dimensions": { "height": 1.05 } }.');
            else {
                for (const [k, v] of Object.entries(def.body)) {
                    if (k === 'density') {
                        if (typeof v === 'number' && v > 0) m.body.density = v;
                        else add('error', where, '"body.density" is a multiplier above 0 (0.9 makes the character 10% less dense).');
                    } else if (k === 'dimensions') {
                        if (!isPlainObject(v)) { add('error', where, '"body.dimensions" should map dimensions to multipliers.'); continue; }
                        for (const [dn, mult] of Object.entries(v)) {
                            if (typeof mult !== 'number' || mult <= 0) add('error', where, `"body.dimensions.${dn}" is a multiplier above 0 (1.05 makes it 5% bigger).`);
                            else m.body.dims[normalizeFieldName(dn)] = mult;
                        }
                    } else add('warn', where, `"body.${k}" isn't something a modifier can adjust; use "density" or "dimensions".`);
                }
            }
        }
        for (const extra of Object.keys(def)) {
            if (!['name', 'appliesTo', 'group', 'excludes', 'priority', 'add', 'replace', 'restrict', 'body', 'note'].includes(extra)) {
                add('warn', where, `"${extra}" isn't a modifier setting, so it is ignored.`);
            }
        }
        cast.modifiers[id.toLowerCase()] = m;
    }
}

/** Find a modifier by id or display name. */
export function findModifier(cast, value) {
    const v = String(value ?? '').trim().toLowerCase();
    if (!v) return null;
    if (cast.modifiers[v]) return cast.modifiers[v];
    for (const m of Object.values(cast.modifiers)) if (m.name.toLowerCase() === v) return m;
    return null;
}

// ---- Kinds ---------------------------------------------------------------------------------

function readKinds(raw, cast, add) {
    if (!isPlainObject(raw) || !Object.keys(raw).length) {
        add('error', 'kinds', 'The cast needs a "kinds" object with at least one kind of character (for example "student").');
        return;
    }
    for (const [id, def] of Object.entries(raw)) {
        const where = `kind "${id}"`;
        if (!isPlainObject(def)) { add('error', where, 'A kind should be an object with "steps".'); continue; }
        const kind = { id, name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id, steps: [], after: [] };
        if (!Array.isArray(def.steps) || !def.steps.length) add('error', where, 'A kind needs a list of "steps".');
        else def.steps.forEach((s, i) => {
            const st = readStep(s, `${where}, step ${i + 1}${s?.trait ? ` (${s.trait})` : ''}`, add);
            if (st) kind.steps.push(st);
        });
        if (def.after !== undefined) {
            if (!Array.isArray(def.after)) add('error', where, '"after" should be a list of after-roll rules.');
            else def.after.forEach((r, i) => {
                const ar = readAfter(r, `${where}, after-roll rule ${i + 1}${r?.trait ? ` (${r.trait})` : ''}`, add);
                if (ar) kind.after.push(ar);
            });
        }
        cast.kinds[id] = kind;
    }
}

function readSource(v, where, add, what = 'from') {
    if (Array.isArray(v)) return { inline: v.map(String) };
    if (typeof v !== 'string' || !v.startsWith('@')) {
        add('error', where, `"${what}" should name a list with @, like "@species", or a column of an earlier choice, like "@species.temperament".`);
        return null;
    }
    const body = v.slice(1);
    const dot = body.indexOf('.');
    if (dot !== -1) return { column: { trait: normalizeFieldName(body.slice(0, dot)), col: body.slice(dot + 1) } };
    return { list: body };
}

function readStep(s, where, add) {
    if (!isPlainObject(s)) { add('error', where, 'A step should be an object with a "trait".'); return null; }
    if (typeof s.trait !== 'string' || !s.trait.trim()) { add('error', where, 'A step needs a "trait".'); return null; }
    for (const k of Object.keys(s)) if (!STEP_KEYS.has(k)) add('warn', where, `"${k}" isn't a step setting, so it is ignored.`);
    const st = { trait: normalizeFieldName(s.trait), where, when: null, chance: null, form: null };
    if (s.when !== undefined) st.when = readWhen(s.when, where, add);
    if (s.chance !== undefined) {
        if (typeof s.chance === 'number' && s.chance >= 0 && s.chance <= 1) st.chance = s.chance;
        else add('error', where, '"chance" must be a number from 0 to 1 (0.3 means 30%).');
    }
    const forms = ['from', 'value', 'range', 'formula', 'template'].filter(k => s[k] !== undefined);
    if (forms.length !== 1) {
        add('error', where, forms.length ? `A step does one thing; this one has ${forms.join(' and ')}.` : 'A step needs one of: "from" (a list), "value", "range", "formula" or "template".');
        return null;
    }
    const form = forms[0];
    st.form = form;
    if (form === 'from') {
        st.source = readSource(s.from, where, add);
        if (!st.source) return null;
        if (s.pick !== undefined) {
            const p = s.pick;
            if (Array.isArray(p) && p.length === 2 && p.every(n => Number.isInteger(n) && n >= 0) && p[0] <= p[1]) st.pick = p;
            else if (Number.isInteger(p) && p >= 0) st.pick = [p, p];
            else add('error', where, '"pick" should be a count like 2, or [lowest, highest] like [2, 3].');
        }
        if (s.where !== undefined) {
            if (typeof s.where !== 'string') add('error', where, '"where" names a location group of the character\'s body plan, like "body".');
            else st.whereGroup = s.where.toLowerCase();
        }
    } else if (form === 'value') {
        st.value = String(s.value);
    } else if (form === 'range') {
        if (Array.isArray(s.range) && s.range.length === 2 && s.range.every(n => typeof n === 'number')) {
            if (s.range[0] > s.range[1]) add('error', where, `The range ${s.range[0]} to ${s.range[1]} runs backwards; put the lower number first.`);
            st.range = { fixed: s.range };
        } else if (typeof s.range === 'string') {
            const src = readSource(s.range, where, add, 'range');
            if (src?.column) st.range = { column: src.column };
            else add('error', where, '"range" should be [lowest, highest] or a column like "@species.weight".');
        } else add('error', where, '"range" should be [lowest, highest] or a column like "@species.weight".');
        st.unit = s.unit !== undefined ? String(s.unit) : null;
        st.shape = s.shape ?? 'uniform';
        if (!['uniform', 'bell'].includes(st.shape)) add('error', where, '"shape" must be "uniform" (any value equally likely) or "bell" (values near the middle more likely).');
        st.round = s.round;
        if (st.round !== undefined && (typeof st.round !== 'number' || st.round <= 0)) add('error', where, '"round" must be a number above 0 (1 rounds to whole numbers, 0.5 to halves).');
    } else if (form === 'formula') {
        const c = compileExpr(s.formula);
        if (!c.ok) add('error', where, c.error);
        st.formula = c.ok ? c : null;
        st.formulaText = String(s.formula);
        st.unit = s.unit !== undefined ? String(s.unit) : null;
        st.round = s.round;
    } else if (form === 'template') {
        if (typeof s.template !== 'string') add('error', where, '"template" names one of the cast\'s templates.');
        st.template = String(s.template);
    }
    if (form !== 'from' && s.pick !== undefined) add('warn', where, '"pick" only works with "from"; it is ignored here.');
    return st;
}

function readAfter(r, where, add) {
    if (!isPlainObject(r)) { add('error', where, 'An after-roll rule should be an object with a "trait".'); return null; }
    if (typeof r.trait !== 'string') { add('error', where, 'An after-roll rule needs a "trait".'); return null; }
    for (const k of Object.keys(r)) if (!AFTER_KEYS.has(k)) add('warn', where, `"${k}" isn't an after-roll setting, so it is ignored.`);
    const ar = { trait: normalizeFieldName(r.trait), where, when: null, chance: null, action: null };
    if (r.when !== undefined) ar.when = readWhen(r.when, where, add);
    if (r.chance !== undefined) {
        if (typeof r.chance === 'number' && r.chance >= 0 && r.chance <= 1) ar.chance = r.chance;
        else add('error', where, '"chance" must be a number from 0 to 1.');
    }
    const actions = ['add', 'set', 'shift'].filter(k => r[k] !== undefined);
    if (actions.length !== 1) { add('error', where, 'An after-roll rule does one of: "add", "set" or "shift".'); return null; }
    ar.action = actions[0];
    if (ar.action === 'add') {
        ar.source = readSource(r.add, where, add, 'add');
        if (!ar.source) return null;
        const p = r.pick ?? 1;
        if (Array.isArray(p) && p.length === 2 && p[0] <= p[1]) ar.pick = p;
        else if (Number.isInteger(p) && p >= 0) ar.pick = [p, p];
        else { add('error', where, '"pick" should be a count or [lowest, highest].'); ar.pick = [1, 1]; }
    } else if (ar.action === 'set') {
        ar.value = String(r.set);
    } else {
        if (!Number.isInteger(r.shift) || r.shift === 0) add('error', where, '"shift" must be a whole number of steps, like 1 or -1.');
        ar.shift = r.shift;
    }
    return ar;
}

// ---- Requests ------------------------------------------------------------------------------

function readRequests(raw, cast, add) {
    const req = cast.requests;
    if (raw === undefined) {
        req.vocabulary = Object.values(cast.traits).filter(t => t.request && t.type !== 'hidden').map(t => t.key);
        return;
    }
    if (!isPlainObject(raw)) { add('error', 'requests', '"requests" should be an object.'); return; }
    if (raw.vocabulary !== undefined) {
        if (!Array.isArray(raw.vocabulary)) add('error', 'requests.vocabulary', '"vocabulary" should be a list of trait names.');
        else req.vocabulary = raw.vocabulary.map(normalizeFieldName);
    } else req.vocabulary = Object.values(cast.traits).filter(t => t.request && t.type !== 'hidden').map(t => t.key);
    if (raw.aliases !== undefined) {
        if (!isPlainObject(raw.aliases)) add('error', 'requests.aliases', '"aliases" should map words to traits, like { "doggo": { "category": "canine" } }.');
        else for (const [word, m] of Object.entries(raw.aliases)) {
            if (!isPlainObject(m) || !Object.keys(m).length) { add('error', `alias "${word}"`, 'An alias maps a word to one or more traits, like { "species": "border collie" }.'); continue; }
            const out = {};
            for (const [k, v] of Object.entries(m)) {
                const key = normalizeFieldName(k);
                if (Array.isArray(v) && v.length === 2 && v.every(n => typeof n === 'number')) out[key] = { range: v };
                else out[key] = { value: String(v) };
            }
            req.aliases[word.toLowerCase().trim()] = out;
        }
    }
    if (raw.bounds !== undefined) {
        if (!isPlainObject(raw.bounds)) add('error', 'requests.bounds', '"bounds" should be an object like { "age": [18, 90] }.');
        else for (const [k, v] of Object.entries(raw.bounds)) {
            if (!Array.isArray(v) || v.length !== 2 || v.some(n => typeof n !== 'number') || v[0] > v[1]) add('error', `bounds "${k}"`, 'A bound should be [lowest, highest].');
            else req.bounds[normalizeFieldName(k)] = v;
        }
    }
    if (raw.groups !== undefined) {
        if (!isPlainObject(raw.groups)) add('error', 'requests.groups', '"groups" should be an object of named groups.');
        else for (const [g, d] of Object.entries(raw.groups)) {
            const where = `group "${g}"`;
            if (!isPlainObject(d)) { add('error', where, 'A group should be an object like { "kind": "student", "count": [1, 3] }.'); continue; }
            const count = Array.isArray(d.count) && d.count.length === 2 && d.count.every(Number.isInteger) && d.count[0] >= 1 && d.count[0] <= d.count[1]
                ? d.count : (Number.isInteger(d.count) && d.count >= 1 ? [d.count, d.count] : null);
            if (!count) add('error', where, '"count" should be a number like 2, or [lowest, highest] like [1, 3].');
            if (d.fromYou !== undefined && (!Array.isArray(d.fromYou) || !d.fromYou.every(x => typeof x === 'string'))) add('error', where, '"fromYou" should be a list of traits, like ["dorm", "room"].');
            const specifics = {};
            if (d.specifics !== undefined) {
                if (!isPlainObject(d.specifics)) add('error', where, '"specifics" should be an object of trait values.');
                else for (const [k, v] of Object.entries(d.specifics)) specifics[normalizeFieldName(k)] = String(v);
            }
            req.groups[g.toLowerCase()] = {
                id: g.toLowerCase(),
                kind: typeof d.kind === 'string' ? d.kind : null,
                count: count ?? [1, 1],
                shared: Array.isArray(d.shared) ? d.shared.map(normalizeFieldName) : [],
                // Traits the members take from your persona when its block has them (your roommates
                // live in your room). Without them, the trait is rolled (or shared) as usual.
                fromYou: Array.isArray(d.fromYou) ? d.fromYou.map(normalizeFieldName) : [],
                specifics,
            };
        }
    }
    if (raw.maxPerRequest !== undefined) {
        if (!Number.isInteger(raw.maxPerRequest) || raw.maxPerRequest < 1) add('error', 'requests.maxPerRequest', '"maxPerRequest" must be a whole number, 1 or more.');
        else req.maxPerRequest = raw.maxPerRequest;
    }
}

// ---- Encounter group kinds (F-1b, D-11a; rolled from Phase 3) ------------------------------

const GROUP_KIND_KEYS = ['name', 'size', 'memberName', 'memberLine', 'leader', 'temperament', 'want', 'factions', 'regions', 'note'];

/**
 * "encounterGroupKinds": { "<id>": { "name", "size": [min, max], "memberName": "@list",
 *   "memberLine": "@list", "leader": { "title": "...", "line": "@list" } | null,
 *   "temperament": "@list", "want": "@list", "factions": [ids], "regions": [ids] } }
 * Members are extras: a name and one line each. factions and regions are checked against the
 * setting file when both are loaded (F-14b).
 */
function readEncounterGroupKinds(raw, cast, add) {
    if (raw === undefined) return;
    if (!isPlainObject(raw)) { add('error', 'encounterGroupKinds', '"encounterGroupKinds" should be an object of encounter group kinds, keyed by id.'); return; }
    const listRef = (v, where, what, required = true) => {
        if (v === undefined || v === null) {
            if (required) add('error', where, `"${what}" should name a list with @, like "@trader-names".`);
            return null;
        }
        if (typeof v !== 'string' || !v.startsWith('@') || v.includes('.')) { add('error', where, `"${what}" should name a list with @, like "@trader-names".`); return null; }
        return v.slice(1);
    };
    for (const [id, def] of Object.entries(raw)) {
        const where = `encounter group kind "${id}"`;
        if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) add('error', where, `"${id}" isn't a usable id: lowercase letters, digits and dashes.`);
        if (!isPlainObject(def)) { add('error', where, 'An encounter group kind should be an object.'); continue; }
        for (const k of Object.keys(def)) if (!GROUP_KIND_KEYS.includes(k)) add('warn', where, `"${k}" isn't an encounter group kind setting, so it is ignored.`);
        const g = {
            id,
            name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id,
            size: null,
            memberName: listRef(def.memberName, where, 'memberName'),
            memberLine: listRef(def.memberLine, where, 'memberLine'),
            leader: null,
            temperament: listRef(def.temperament, where, 'temperament'),
            want: listRef(def.want, where, 'want'),
            factions: Array.isArray(def.factions) ? def.factions.filter(x => typeof x === 'string') : [],
            regions: Array.isArray(def.regions) ? def.regions.filter(x => typeof x === 'string') : [],
        };
        if (Array.isArray(def.size) && def.size.length === 2 && def.size.every(Number.isInteger) && def.size[0] >= 1 && def.size[0] <= def.size[1]) g.size = def.size;
        else if (Number.isInteger(def.size) && def.size >= 1) g.size = [def.size, def.size];
        else add('error', where, '"size" is how many members: a number like 4, or [lowest, highest] like [3, 8].');
        if (g.size && g.size[1] > cast.requests.maxPerRequest * 4) add('warn', where, `A group of up to ${g.size[1]} extras is large; the narrator is told about each member.`);
        if (def.leader !== undefined && def.leader !== null) {
            if (!isPlainObject(def.leader) || typeof def.leader.title !== 'string' || !def.leader.title.trim()) add('error', where, '"leader" is { "title": "caravan boss", "line": "@boss-lines" }, or null for no leader.');
            else g.leader = { title: def.leader.title.trim(), line: listRef(def.leader.line, where, 'leader.line') };
        }
        if (def.factions !== undefined && !Array.isArray(def.factions)) add('error', where, '"factions" is a list of faction ids from the setting file.');
        if (def.regions !== undefined && !Array.isArray(def.regions)) add('error', where, '"regions" is a list of region ids from the setting file where this group can be met.');
        cast.encounterGroupKinds[id] = g;
    }
}

// ---- Cross-references ----------------------------------------------------------------------

function crossCheck(cast, add) {
    const listIds = new Set(Object.keys(cast.lists));
    const checkList = (id, where) => {
        if (!listIds.has(id)) add('error', where, `There is no list called "${id}".`);
    };
    const checkTrait = (t, where) => {
        if (!cast.traits[t] && !isDimensionName(cast, t)) add('error', where, `There is no trait called "${t.replace(/_/g, ' ')}". Add it to "traits" or fix the spelling.`);
    };
    const checkWhen = (w, where) => {
        if (!w) return;
        for (const t of w.tests) {
            checkTrait(t.trait, where);
            if (t.kind === 'list') checkList(t.list, where);
            if (t.kind === 'any') for (const o of t.options) if (o.list) checkList(o.list, where);
        }
        checkWhen(w.not, where);
    };

    // Lists: references, cycles, conditions, set targets.
    for (const list of Object.values(cast.lists)) {
        list.entries.forEach((e, i) => {
            const where = `list "${list.id}", entry ${i + 1}`;
            if (e.ref) checkList(e.ref, where);
            checkWhen(e.when, where);
            for (const [k, v] of Object.entries(e.set ?? {})) {
                checkTrait(k, where);
                if (v.startsWith('@') && !v.startsWith('@@')) checkList(v.slice(1), where);
            }
        });
    }
    const cycle = findListCycle(cast);
    if (cycle) add('error', `list "${cycle[0]}"`, `These lists refer to each other in a loop, so rolling would never end: ${cycle.join(' → ')}.`);

    // Templates.
    for (const tpl of Object.values(cast.templates)) {
        const refs = templateRefs(tpl.parts);
        for (const l of refs.lists) checkList(l, `template "${tpl.id}"`);
        for (const t of refs.traits) checkTrait(t, `template "${tpl.id}"`);
        for (const t of refs.templates) if (!cast.templates[t]) add('error', `template "${tpl.id}"`, `There is no template called "${t}".`);
    }
    const tcycle = findTemplateCycle(cast);
    if (tcycle) add('error', `template "${tcycle[0]}"`, `These templates use each other in a loop: ${tcycle.join(' → ')}.`);

    // Body plans.
    for (const bp of Object.values(cast.bodyPlans)) {
        const where = `body plan "${bp.id}"`;
        if (!cast.traits[bp.from]) add('error', where, `"from" names "${bp.from}", which isn't a trait. Usually it is "weight".`);
        else {
            const t = cast.traits[bp.from];
            if (t.type !== 'measure') add('error', where, `"from" must be a measure trait (weight or a length); "${bp.from}" is a ${t.type} trait.`);
            else bp.fromDimension = t.dimension;
        }
        for (const d of Object.values(bp.dims)) {
            if (d.of && !bp.dims[d.of]) add('error', `${where}, dimension "${d.key}"`, `"of" names "${d.of}", which isn't a dimension of this plan.`);
            if (d.formula) {
                for (const n of d.formula.names) {
                    if (n !== 'weight' && n !== 'density' && n !== bp.from && !bp.dims[n]) add('error', `${where}, dimension "${d.key}"`, `The formula uses "${n}", which isn't weight, density or a dimension of this plan.`);
                }
            }
        }
        const dcycle = findDimCycle(bp);
        if (dcycle) add('error', where, `These dimensions depend on each other in a loop: ${dcycle.join(' → ')}.`);
        if (!Object.values(bp.dims).some(d => d.ratio !== null) && !Object.values(bp.dims).every(d => d.formula)) {
            add('error', where, 'At least one dimension needs a "ratio" (it sets the overall size from weight); the others can be fractions of it.');
        }
        for (const [p, axes] of Object.entries(bp.postures)) {
            for (const [axis, { expr }] of Object.entries(axes)) {
                for (const n of expr.names) if (!bp.dims[n]) add('error', `${where}, ${p} ${axis}`, `The posture uses "${n}", which isn't a dimension of this plan.`);
            }
        }
        if (bp.formulas.length) {
            add(bp.formulas.length > MAX_QUIET_FORMULAS ? 'warn' : 'info', where, `Uses its own formula for ${bp.formulas.map(f => `"${f.replace(/_/g, ' ')}"`).join(', ')} instead of the standard math. Check ${bp.formulas.length === 1 ? 'it' : 'them'} by hand.`);
        }
    }
    const allFormulas = Object.values(cast.bodyPlans).reduce((n, bp) => n + bp.formulas.length, 0);
    if (allFormulas > MAX_QUIET_FORMULAS) {
        add('warn', 'bodyPlans', `This cast uses ${allFormulas} custom body formulas. Keep them rare (${MAX_QUIET_FORMULAS} or fewer): the standard math (ratio, or a fraction of another dimension) is checked for you and stays right when the math is fixed; custom formulas don't.`);
    }

    // Modifiers.
    const modTraits = Object.values(cast.traits).filter(t => t.type === 'modifiers').map(t => t.key);
    if (Object.keys(cast.modifiers).length && !modTraits.length) {
        add('error', 'modifiers', 'The cast defines modifiers but no trait of type "modifiers" to hold them (for example "variant": { "type": "modifiers", "max": 2 }).');
    }
    for (const m of Object.values(cast.modifiers)) {
        const where = `modifier "${m.id}"`;
        checkWhen(m.appliesTo, `${where}, appliesTo`);
        for (const x of m.excludes) if (!findModifier(cast, x)) add('error', where, `"excludes" names "${x}", which isn't a modifier.`);
        for (const part of ['add', 'replace', 'restrict']) {
            for (const [t, spec] of Object.entries(m[part])) {
                checkTrait(t, `${where}, ${part}`);
                const vals = part === 'restrict' ? spec : (part === 'add' ? spec.values : (spec.inline ?? [spec.value]));
                for (const v of vals) if (v.startsWith('@') && !v.startsWith('@@')) checkList(v.slice(1), `${where}, ${part} "${t}"`);
                if (part === 'add') {
                    const tt = cast.traits[t];
                    if (tt && !['list', 'text', 'features', 'modifiers'].includes(tt.type)) add('error', `${where}, add "${t}"`, `"add" only works on list, text and features traits; "${t.replace(/_/g, ' ')}" is a ${tt.type} trait. Use "replace".`);
                    if (tt?.type === 'features' && !spec.whereGroup) add('error', `${where}, add "${t}"`, 'Features added by a modifier need a location group: { "from": "@list", "where": "body" }.');
                }
            }
        }
        for (const d of Object.keys(m.body.dims)) {
            if (!Object.values(cast.bodyPlans).some(bp => bp.dims[d])) add('error', `${where}, body`, `"${d}" isn't a dimension of any body plan.`);
        }
    }
    for (const t of modTraits) {
        for (const v of valuesForTrait(cast, t)) if (!findModifier(cast, v)) add('error', `trait "${t}"`, `"${v}" is rolled into ${t.replace(/_/g, ' ')}, but it isn't a modifier.`);
    }

    // Kinds.
    for (const kind of Object.values(cast.kinds)) {
        const seen = new Set();
        for (const st of kind.steps) {
            checkTrait(st.trait, st.where);
            if (cast.traits[st.trait]?.type === 'hidden') add('error', st.where, `"${st.trait}" is kept by Story Engine itself and can't be rolled by a step.`);
            if (st.when) {
                checkWhen(st.when, st.where);
                for (const t of whenTraits(st.when)) {
                    if (!seen.has(t) && cast.traits[t]) add('error', st.where, `The condition uses "${t.replace(/_/g, ' ')}", which is rolled later (or never) in this kind. Move this step after it.`);
                }
            }
            if (st.form === 'from' && st.source) checkSource(cast, st.source, st.where, seen, add);
            if (st.form === 'from' && st.whereGroup && st.trait !== 'features') add('warn', st.where, '"where" only matters for the features trait.');
            if (st.form === 'from' && st.trait === 'features' && !st.whereGroup) add('error', st.where, 'A features step needs "where": the location group of the body plan the features go on (for example "body").');
            if (st.form === 'range' && st.range?.column) {
                if (!seen.has(st.range.column.trait)) add('error', st.where, `The range comes from "${st.range.column.trait.replace(/_/g, ' ')}", which is rolled later (or never) in this kind.`);
            }
            if (st.form === 'range' || st.form === 'formula') {
                const t = cast.traits[st.trait];
                if (t && t.type !== 'measure' && t.type !== 'number') add('error', st.where, `A ${st.form} step makes a number, but "${st.trait.replace(/_/g, ' ')}" is a ${t.type} trait.`);
                if (t?.type === 'measure') {
                    const unit = st.unit ?? traitUnit(cast, st.trait);
                    const ok = t.dimension === 'mass' ? MASS_UNITS.has(unit) : LENGTH_UNITS.has(unit) && unit !== 'ft-in';
                    if (!ok) add('error', st.where, `"${unit}" isn't a ${t.dimension} unit a step can roll in. Use ${t.dimension === 'mass' ? 'kg, g or lb' : 'cm, m, mm, in or ft'}.`);
                }
            }
            if (st.form === 'formula' && st.formula) {
                for (const n of st.formula.names) if (!seen.has(n)) add('error', st.where, `The formula uses "${n}", which isn't rolled earlier in this kind.`);
            }
            if (st.form === 'template') {
                if (!cast.templates[st.template]) add('error', st.where, `There is no template called "${st.template}".`);
            }
            if (st.form === 'value' && st.value.startsWith('@') && !st.value.startsWith('@@')) checkList(st.value.slice(1), st.where);
            seen.add(st.trait);
            // Choices set by entries become known too.
            if (st.form === 'from' && st.source?.list) for (const t of setTargets(cast, st.source.list)) seen.add(t);
        }
        for (const req of ['name', 'body_plan']) {
            if (!seen.has(req)) add('error', `kind "${kind.id}"`, `No step sets "${req.replace(/_/g, ' ')}". Every character needs a name and a body plan.`);
        }
        // A modifier can only replace or restrict traits rolled after the step that picks it.
        const order = kind.steps.map(s => s.trait);
        for (const mt of modTraits) {
            const at = order.indexOf(mt);
            if (at === -1) continue;
            for (const m of Object.values(cast.modifiers)) {
                for (const t of [...Object.keys(m.replace), ...Object.keys(m.restrict)]) {
                    const tAt = order.indexOf(t);
                    if (tAt !== -1 && tAt < at) add('warn', `kind "${kind.id}"`, `Modifier "${m.id}" changes "${t.replace(/_/g, ' ')}", but this kind rolls ${t.replace(/_/g, ' ')} before ${mt.replace(/_/g, ' ')}. Move the ${mt.replace(/_/g, ' ')} step earlier, or the change only applies when the modifier is requested.`);
                }
            }
        }
        for (const ar of kind.after) {
            checkTrait(ar.trait, ar.where);
            checkWhen(ar.when, ar.where);
            if (ar.action === 'add' && ar.source) checkSource(cast, ar.source, ar.where, seen, add);
            if (ar.action === 'add') {
                const t = cast.traits[ar.trait];
                if (t && !['list', 'text', 'features'].includes(t.type)) add('error', ar.where, `"add" only works on list, text and features traits; "${ar.trait.replace(/_/g, ' ')}" is a ${t.type} trait.`);
            }
            if (ar.action === 'shift') {
                const lists = listsForTrait(cast, kind, ar.trait);
                if (!lists.some(l => cast.lists[l]?.ordered)) add('error', ar.where, `"shift" moves along an ordered list, but "${ar.trait.replace(/_/g, ' ')}" isn't rolled from one. Mark its list "ordered": true.`);
            }
        }
    }

    // Body plan values must exist.
    for (const kind of Object.values(cast.kinds)) {
        for (const st of kind.steps) {
            if (st.trait !== 'body_plan') continue;
            for (const v of possibleValues(cast, st)) {
                if (!cast.bodyPlans[v]) add('error', st.where, `"${v}" isn't one of the cast's body plans (${Object.keys(cast.bodyPlans).join(', ')}).`);
            }
        }
    }
    for (const list of Object.values(cast.lists)) {
        list.entries.forEach((e, i) => {
            if (e.set?.body_plan && !e.set.body_plan.startsWith('@') && !cast.bodyPlans[e.set.body_plan]) {
                add('error', `list "${list.id}", entry ${i + 1}`, `"${e.set.body_plan}" isn't one of the cast's body plans.`);
            }
            const body = e.data?.body;
            if (body !== undefined) {
                if (!isPlainObject(body)) add('error', `list "${list.id}", entry ${i + 1}`, '"data.body" should be an object of body-plan settings to adjust.');
                else checkBodyOverride(cast, body, `list "${list.id}", entry ${i + 1}`, add);
            }
        });
    }

    // Requests.
    const req = cast.requests;
    for (const t of req.vocabulary) {
        if (!cast.traits[t]) add('error', 'requests.vocabulary', `"${t.replace(/_/g, ' ')}" isn't a trait.`);
        else if (!cast.traits[t].request) add('warn', 'requests.vocabulary', `"${t.replace(/_/g, ' ')}" is in the vocabulary but its trait has no "request" setting, so a request for it is treated as "replace".`);
    }
    for (const [word, m] of Object.entries(req.aliases)) {
        for (const [t, spec] of Object.entries(m)) {
            if (!cast.traits[t] && !isDimensionName(cast, t)) add('error', `alias "${word}"`, `"${t.replace(/_/g, ' ')}" isn't a trait.`);
            else if (spec.value !== undefined && cast.traits[t] && ['choice'].includes(cast.traits[t].type)) {
                const all = valuesForTrait(cast, t);
                if (all.size && !all.has(spec.value.toLowerCase())) add('error', `alias "${word}"`, `"${spec.value}" isn't a possible ${t.replace(/_/g, ' ')} in this cast.`);
            }
        }
    }
    for (const [t, b] of Object.entries(req.bounds)) {
        if (!cast.traits[t] && !isDimensionName(cast, t)) add('error', `bounds "${t}"`, `"${t.replace(/_/g, ' ')}" isn't a trait or body dimension.`);
        void b;
    }
    for (const g of Object.values(req.groups)) {
        if (!g.kind || !cast.kinds[g.kind]) add('error', `group "${g.id}"`, `"kind" must name one of the cast's kinds (${Object.keys(cast.kinds).join(', ')}).`);
        for (const t of [...g.shared, ...g.fromYou, ...Object.keys(g.specifics)]) if (!cast.traits[t]) add('error', `group "${g.id}"`, `"${t.replace(/_/g, ' ')}" isn't a trait.`);
    }
    for (const g of Object.values(cast.encounterGroupKinds)) {
        const where = `encounter group kind "${g.id}"`;
        for (const [what, id] of [['memberName', g.memberName], ['memberLine', g.memberLine], ['temperament', g.temperament], ['want', g.want], ['leader.line', g.leader?.line]]) {
            if (id) checkList(id, `${where}, ${what}`);
        }
    }
    if (!Object.keys(cast.kinds).length && !Object.keys(cast.encounterGroupKinds).length) {
        add('error', 'kinds', 'A dice cast needs at least one character kind ("kinds") or one encounter group kind ("encounterGroupKinds").');
    }
}

export const MAX_QUIET_FORMULAS = 3;

function checkBodyOverride(cast, body, where, add, inPlan = false) {
    for (const [k, v] of Object.entries(body)) {
        if (!inPlan && cast.bodyPlans[k]) {
            // Settings for one body plan only: { "feral": { "density": 1.1 } }.
            if (!isPlainObject(v)) add('error', where, `"data.body.${k}" should be an object of settings for the ${cast.bodyPlans[k].name} body plan.`);
            else checkBodyOverride(cast, v, `${where} (${k})`, add, true);
        } else if (k === 'density' || k === 'exponent') {
            if (typeof v !== 'number' || v <= 0) add('error', where, `"data.body.${k}" must be a number above 0.`);
        } else if (k === 'dimensions') {
            if (!isPlainObject(v)) { add('error', where, '"data.body.dimensions" should be an object.'); continue; }
            for (const [dn, dv] of Object.entries(v)) {
                const dk = normalizeFieldName(dn);
                if (!Object.values(cast.bodyPlans).some(bp => bp.dims[dk])) add('error', where, `"data.body.dimensions.${dn}" isn't a dimension of any body plan.`);
                if (!isPlainObject(dv)) { add('error', where, `"data.body.dimensions.${dn}" should be an object like { "ratio": 1.9 }.`); continue; }
                for (const [pk, pv] of Object.entries(dv)) {
                    if (!['ratio', 'fraction', 'variation'].includes(pk)) add('error', where, `"${pk}" can't be adjusted per species; only ratio, fraction and variation can.`);
                    else if (typeof pv !== 'number' || pv < 0) add('error', where, `"data.body.dimensions.${dn}.${pk}" must be a number, 0 or more.`);
                }
            }
        } else if (k === 'variation') {
            if (typeof v !== 'number' || v < 0 || v >= 1) add('error', where, '"data.body.variation" must be a number from 0 up to 1 (it scales every dimension\'s variation).');
        } else add('warn', where, `"data.body.${k}" isn't a body setting that can be adjusted per species${inPlan ? '' : ' or a body plan'}, so it is ignored.`);
    }
}

function checkSource(cast, src, where, seen, add) {
    if (src.list && !cast.lists[src.list]) add('error', where, `There is no list called "${src.list}".`);
    if (src.column && !seen.has(src.column.trait)) add('error', where, `"@${src.column.trait}.${src.column.col}" reads a column of "${src.column.trait.replace(/_/g, ' ')}", which is rolled later (or never) in this kind.`);
}

export function whenTraits(w, out = new Set()) {
    if (!w) return out;
    for (const t of w.tests) out.add(t.trait);
    whenTraits(w.not, out);
    return out;
}

function isDimensionName(cast, name) {
    return Object.values(cast.bodyPlans).some(bp => bp.dims[name]) || name === 'height';
}

/** Traits that entries of a list (and the lists it refers to) can set. */
function setTargets(cast, listId, seen = new Set()) {
    const out = new Set();
    if (seen.has(listId)) return out;
    seen.add(listId);
    for (const e of cast.lists[listId]?.entries ?? []) {
        for (const k of Object.keys(e.set ?? {})) out.add(k);
        if (e.ref) for (const k of setTargets(cast, e.ref, seen)) out.add(k);
    }
    return out;
}

function listsForTrait(cast, kind, trait) {
    return kind.steps.filter(s => s.trait === trait && s.form === 'from' && s.source?.list).map(s => s.source.list);
}

/** Every value a list can produce (following references). Lower-cased. */
export function listValues(cast, listId, seen = new Set()) {
    const out = new Set();
    if (seen.has(listId)) return out;
    seen.add(listId);
    for (const e of cast.lists[listId]?.entries ?? []) {
        if (e.ref) for (const v of listValues(cast, e.ref, seen)) out.add(v);
        else out.add(e.value.toLowerCase());
    }
    return out;
}

/** Display-case values of a list (following references), in order, without repeats. */
export function listValuesDisplay(cast, listId, seen = new Set(), out = new Map()) {
    if (seen.has(listId)) return out;
    seen.add(listId);
    for (const e of cast.lists[listId]?.entries ?? []) {
        if (e.ref) listValuesDisplay(cast, e.ref, seen, out);
        else if (!out.has(e.value.toLowerCase())) out.set(e.value.toLowerCase(), e.value);
    }
    return out;
}

function possibleValues(cast, st) {
    if (st.form === 'value') return st.value.startsWith('@') ? [...listValues(cast, st.value.slice(1))] : [st.value];
    if (st.form === 'from' && st.source?.list) return [...listValuesDisplay(cast, st.source.list).values()];
    return [];
}

/** Every value a trait can take in this cast: from its steps, and from entries that set it. Lower-cased. */
export function valuesForTrait(cast, trait) {
    const out = new Set();
    for (const kind of Object.values(cast.kinds)) {
        for (const st of kind.steps) {
            if (st.trait !== trait) continue;
            if (st.form === 'from' && st.source?.list) for (const v of listValues(cast, st.source.list)) out.add(v);
            if (st.form === 'from' && st.source?.inline) for (const v of st.source.inline) out.add(v.toLowerCase());
            if (st.form === 'from' && st.source?.column) for (const v of columnValues(cast, kind, st.source.column)) out.add(v.toLowerCase());
            if (st.form === 'value') for (const v of possibleValues(cast, st)) out.add(v.toLowerCase());
        }
        for (const ar of kind.after) if (ar.trait === trait && ar.action === 'set') out.add(ar.value.toLowerCase());
    }
    for (const list of Object.values(cast.lists)) {
        for (const e of list.entries) {
            const v = e.set?.[trait];
            if (v === undefined) continue;
            if (v.startsWith('@') && !v.startsWith('@@')) for (const x of listValues(cast, v.slice(1))) out.add(x);
            else out.add(v.toLowerCase());
        }
    }
    if (trait === 'body_plan') for (const id of Object.keys(cast.bodyPlans)) out.add(id.toLowerCase());
    return out;
}

/** Values a column ("@species.coats") can give: the column of every entry the trait is rolled from. */
function columnValues(cast, kind, { trait, col }) {
    const out = [];
    const visit = (listId, seen = new Set()) => {
        if (seen.has(listId)) return;
        seen.add(listId);
        for (const e of cast.lists[listId]?.entries ?? []) {
            if (e.ref) visit(e.ref, seen);
            const v = e.data?.[col];
            if (Array.isArray(v)) for (const x of v) { if (typeof x === 'string') out.push(x); }
            else if (typeof v === 'string') out.push(v);
        }
    };
    for (const st of kind.steps) if (st.trait === trait && st.form === 'from' && st.source?.list) visit(st.source.list);
    return out;
}

/** The same, with the cast's own spelling, sorted. */
export function valuesForTraitDisplay(cast, trait) {
    const out = new Map();
    for (const kind of Object.values(cast.kinds)) {
        for (const st of kind.steps) {
            if (st.trait !== trait) continue;
            if (st.form === 'from' && st.source?.list) listValuesDisplay(cast, st.source.list, new Set(), out);
            if (st.form === 'from' && st.source?.inline) for (const v of st.source.inline) if (!out.has(v.toLowerCase())) out.set(v.toLowerCase(), v);
            if (st.form === 'from' && st.source?.column) for (const v of columnValues(cast, kind, st.source.column)) if (!out.has(v.toLowerCase())) out.set(v.toLowerCase(), v);
            if (st.form === 'value' && !st.value.startsWith('@')) out.set(st.value.toLowerCase(), st.value);
            if (st.form === 'value' && st.value.startsWith('@')) listValuesDisplay(cast, st.value.slice(1), new Set(), out);
        }
    }
    for (const list of Object.values(cast.lists)) {
        for (const e of list.entries) {
            const v = e.set?.[trait];
            if (v === undefined) continue;
            if (v.startsWith('@') && !v.startsWith('@@')) listValuesDisplay(cast, v.slice(1), new Set(), out);
            else if (!out.has(v.toLowerCase())) out.set(v.toLowerCase(), v);
        }
    }
    if (trait === 'body_plan') for (const id of Object.keys(cast.bodyPlans)) if (!out.has(id.toLowerCase())) out.set(id.toLowerCase(), id);
    return [...out.values()].sort((a, b) => a.localeCompare(b));
}

function findListCycle(cast) {
    const state = new Map();
    const stack = [];
    const visit = (id) => {
        state.set(id, 1);
        stack.push(id);
        for (const e of cast.lists[id]?.entries ?? []) {
            if (!e.ref || !cast.lists[e.ref]) continue;
            if (state.get(e.ref) === 1) return [...stack.slice(stack.indexOf(e.ref)), e.ref];
            if (!state.has(e.ref)) {
                const c = visit(e.ref);
                if (c) return c;
            }
        }
        stack.pop();
        state.set(id, 2);
        return null;
    };
    for (const id of Object.keys(cast.lists)) {
        if (!state.has(id)) {
            const c = visit(id);
            if (c) return c;
        }
    }
    return null;
}

function findTemplateCycle(cast) {
    const state = new Map();
    const stack = [];
    const visit = (id) => {
        state.set(id, 1);
        stack.push(id);
        for (const t of templateRefs(cast.templates[id]?.parts ?? []).templates) {
            if (!cast.templates[t]) continue;
            if (state.get(t) === 1) return [...stack.slice(stack.indexOf(t)), t];
            if (!state.has(t)) {
                const c = visit(t);
                if (c) return c;
            }
        }
        stack.pop();
        state.set(id, 2);
        return null;
    };
    for (const id of Object.keys(cast.templates)) {
        if (!state.has(id)) {
            const c = visit(id);
            if (c) return c;
        }
    }
    return null;
}

function findDimCycle(bp) {
    const deps = (d) => {
        if (d.of) return [d.of];
        if (d.formula) return d.formula.names.filter(n => bp.dims[n]);
        return [];
    };
    const state = new Map();
    const stack = [];
    const visit = (k) => {
        state.set(k, 1);
        stack.push(k);
        for (const n of deps(bp.dims[k])) {
            if (state.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
            if (!state.has(n) && bp.dims[n]) {
                const c = visit(n);
                if (c) return c;
            }
        }
        stack.pop();
        state.set(k, 2);
        return null;
    };
    for (const k of Object.keys(bp.dims)) {
        if (!state.has(k)) {
            const c = visit(k);
            if (c) return c;
        }
    }
    return null;
}

/** Structural counts, used by the panel, the validator report and the mock-cast tests. */
export function countCast(cast) {
    const lists = Object.values(cast.lists);
    const pickLists = new Set();
    const dependentLists = new Set();
    let ranges = 0;
    let steps = 0;
    for (const kind of Object.values(cast.kinds)) {
        for (const st of kind.steps) {
            steps++;
            if (st.form === 'from' && st.pick && st.source?.list) pickLists.add(st.source.list);
            if (st.form === 'range') ranges++;
        }
        for (const ar of kind.after) if (ar.action === 'add' && ar.source?.list && (ar.pick?.[1] ?? 1) > 1) pickLists.add(ar.source.list);
    }
    for (const l of lists) if (l.entries.some(e => e.when)) dependentLists.add(l.id);
    let speciesTables = 0;
    let bodyOverrides = 0;
    for (const l of lists) {
        if (l.entries.some(e => e.data && Object.keys(e.data).some(k => k !== 'body'))) speciesTables++;
        for (const e of l.entries) if (e.data?.body) bodyOverrides++;
    }
    return {
        lists: lists.length,
        options: lists.reduce((n, l) => n + l.entries.length, 0),
        largestList: lists.reduce((n, l) => Math.max(n, l.entries.length), 0),
        weightedLists: lists.filter(l => l.entries.some(e => e.weight !== 1)).length,
        noRepeatLists: lists.filter(l => l.repeats !== 'yes' && (pickLists.has(l.id) || l.repeats === 'chat')).length,
        chatUniqueLists: lists.filter(l => l.repeats === 'chat').length,
        exclusiveLists: lists.filter(l => l.entries.some(e => e.group)).length,
        pickSeveralLists: pickLists.size,
        dependentLists: dependentLists.size,
        orderedLists: lists.filter(l => l.ordered).length,
        speciesTables,
        bodyOverrides,
        ranges,
        steps,
        templates: Object.keys(cast.templates).length,
        bodyPlans: Object.keys(cast.bodyPlans).length,
        kinds: Object.keys(cast.kinds).length,
        aliases: Object.keys(cast.requests.aliases).length,
        groups: Object.keys(cast.requests.groups).length,
        afterRules: Object.values(cast.kinds).reduce((n, k) => n + k.after.length, 0),
        formulas: Object.values(cast.bodyPlans).reduce((n, bp) => n + bp.formulas.length, 0),
        modifiers: Object.keys(cast.modifiers).length,
        encounterGroupKinds: Object.keys(cast.encounterGroupKinds ?? {}).length,
    };
}
