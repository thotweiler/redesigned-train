// Setting files, format 1 (REQUIREMENTS.md F-3a to F-3c, F-6b, F-18 to F-24, SP-1, SP-2, SP-7b,
// SP-9c, P-7b, P-7c, I-12d): read a setting file (already parsed from JSON, or its text), check every
// section, and normalize it into the shape the engine and later modules use. Every section is
// defined and checked now, so later phases need no format change; most of it does nothing in play yet.
//
// Pure; no SillyTavern imports. Bundled into the standalone validator, so every message here is
// written for a reader who has never seen the code. Format spec: the author's guide (handoff/).

import { lengthFt, normalizeFieldName, parseMeasurement, weightLb } from '../fields.js';
import { isPlainObject } from '../util.js';
import { readBodyPlans } from '../cast/load.js';
import { CORE_EMITTER_TYPES, CORE_STATUSES, CORE_TRACKS, DEFAULT_FAME, LIGHT, VENTILATION, freeTextProblems, parseDuration } from '../profile-keys.js';
import { DEFAULT_SEASONS, gregorianCalendar, parseDate, parseMonthDay } from './calendar.js';
import { DEFAULT_DELTAS, DEFAULT_SIZE_CLASS, DEFAULT_TIMES_OF_DAY, GENERIC_SPACE_KINDS, builtInSettingRaw } from './defaults.js';

export const SETTING_FORMAT = 1;

/** Stances toward the player's character (REQUIREMENTS.md 5.3). Fixed: code decides from them. */
export const STANCES = Object.freeze(['kill on sight', 'hostile', 'wary', 'neutral', 'friendly', 'unaware']);
/** Relationship categories with a delta (5.3; "none" has none). */
export const DELTA_CATEGORIES = Object.freeze(['slight', 'notable', 'major']);
/** Condition intensities (5.3). */
export const INTENSITIES = Object.freeze(['slight', 'notable', 'major']);
/** Accommodation effects (SP-7b). Anything else an accommodation does is an open field. */
export const ACCOMMODATION_EFFECTS = Object.freeze(['count as built-for', 'multiply load', 'add opening']);
/** Core inputs of a space a derivation can set or multiply (F-22). */
const SPACE_NUMERIC = ['floorLength', 'floorWidth', 'ceilingHeight', 'loadLimit'];
const SPACE_WORDS = { ventilation: VENTILATION, light: LIGHT };
/** Core inputs of a character a setting file derivation can set or multiply (F-22). */
const CHARACTER_NUMERIC = ['weight', 'height'];

/** Sections whose ids can be renamed or removed by a new edition (F-24b): section -> where its ids are. */
export const ID_SECTIONS = Object.freeze({
    sizeClasses: s => s.rules.sizeClasses,
    accommodations: s => s.rules.accommodations,
    wornDisplays: s => s.rules.wornDisplays,
    timesOfDay: s => s.rules.timesOfDay,
    statuses: s => s.rules.statuses,
    seasons: s => Object.fromEntries(s.rules.calendar.seasons.map(x => [x.name, x])),
    spaceKinds: s => s.spaceKinds,
    spaceFields: s => s.spaceFields,
    characterFields: s => s.characterFields,
    regions: s => s.regions,
    factions: s => s.factions,
    secrets: s => s.secrets,
    slotTracks: s => Object.fromEntries(s.relationships.slotTracks.map(t => [t.id, t])),
    linkContexts: s => s.relationships.linkContexts,
    ladders: s => s.relationships.ladders,
    conditions: s => s.conditions,
    emitterTypes: s => s.senses.emitterTypes,
    bodyPlans: s => s.bodyPlans,
    fronts: s => s.plot.fronts,
    clockTemplates: s => s.plot.clockTemplates,
    hookTables: s => s.plot.hookTables,
    encounterTables: s => s.plot.encounterTables,
});

export const TOP_KEYS = new Set(['storyEngineSetting', 'id', 'name', 'edition', 'note', 'defaultRegion', 'renamedFrom', 'removed',
    'rules', 'spaceKinds', 'spaceFields', 'characterFields', 'regions', 'factions', 'reputation', 'secrets', 'relationships',
    'conditions', 'senses', 'bodyPlans', 'plot']);
// A setting file holds no characters and no finished spaces (glossary: setting file).
const CHARACTER_KEYS = new Set(['npcs', 'characters', 'roster', 'people', 'cast']);
const SPACE_KEYS = new Set(['spaces', 'places', 'library']);
// Dice cast sections (glossary: dice cast).
const CAST_KEYS = new Set(['storyEngineCast', 'traits', 'lists', 'templates', 'modifiers', 'kinds', 'requests', 'encounterGroupKinds', 'groupKinds']);
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Read a setting file.
 * @returns {{ ok: boolean, setting: object|null, problems: Array<{level: 'error'|'warn'|'info', where: string, text: string}>, refused: string|null }}
 */
export function loadSetting(input) {
    const problems = [];
    const add = (level, where, text) => problems.push({ level, where, text });
    let raw = input;
    if (typeof input === 'string') {
        try {
            raw = JSON.parse(input);
        } catch (e) {
            const msg = /\[story-engine/i.test(input)
                ? 'This file holds [story-engine] blocks (a profiles file or a persona), not a setting file. Load it as a profiles file.'
                : jsonErrorText(input, e);
            return { ok: false, setting: null, problems: [{ level: 'error', where: 'file', text: msg }], refused: msg };
        }
    }
    if (!isPlainObject(raw)) {
        const msg = 'This file isn\'t a Story Engine setting file: it should be one JSON object { ... }.';
        return { ok: false, setting: null, problems: [{ level: 'error', where: 'file', text: msg }], refused: msg };
    }
    const fmt = settingFormatCheck(raw);
    if (fmt) return { ok: false, setting: null, problems: [{ level: 'error', where: 'storyEngineSetting', text: fmt }], refused: fmt };

    for (const k of Object.keys(raw)) {
        if (CHARACTER_KEYS.has(k)) add('error', k, `A setting file holds no characters. Move the characters in "${k}" to a profiles file of [story-engine npc] blocks, and delete "${k}".`);
        else if (SPACE_KEYS.has(k)) add('error', k, `A setting file holds no finished spaces, only space kinds. Move the places in "${k}" to a profiles file of [story-engine space] blocks, and delete "${k}".`);
        else if (CAST_KEYS.has(k)) add('warn', k, `"${k}" belongs in a dice cast, not a setting file, so it is ignored here.`);
        else if (!TOP_KEYS.has(k)) add('warn', k, `"${k}" isn't part of setting file format ${SETTING_FORMAT}, so it is ignored. Check the spelling against the author's guide.`);
    }

    const s = emptySetting();
    if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) add('error', 'id', 'The setting file needs an "id" made of lowercase letters, digits and dashes (for example "maple-hall"). Chats and the library find the setting by it, so never change it.');
    else s.id = raw.id;
    if (typeof raw.name !== 'string' || !raw.name.trim()) add('error', 'name', 'The setting file needs a "name" (shown in the panel).');
    else s.name = raw.name.trim();
    if (raw.edition !== undefined) {
        if (typeof raw.edition === 'string' || typeof raw.edition === 'number') s.edition = String(raw.edition);
        else add('error', 'edition', '"edition" should be a label like "2" or "2026-12 revision".');
    }
    if (typeof raw.note === 'string') s.note = raw.note;

    readRules(raw.rules, s, add);
    readFieldSpecs(raw.spaceFields, s.spaceFields, 'spaceFields', add, { roll: true });
    readFieldSpecs(raw.characterFields, s.characterFields, 'characterFields', add, { roll: false });
    readCharacterDerive(raw.characterFields, s, add);
    readSpaceKinds(raw.spaceKinds, s, add);
    readRegions(raw.regions, s, add);
    if (raw.defaultRegion === undefined) add('error', 'defaultRegion', 'The setting file needs a "defaultRegion": the id of the region a chat\'s first scene is in when its Location names no region.');
    else if (typeof raw.defaultRegion !== 'string') add('error', 'defaultRegion', '"defaultRegion" should be a region id.');
    else s.defaultRegion = raw.defaultRegion;
    readFactions(raw.factions, s, add);
    readReputation(raw.reputation, s, add);
    readSecrets(raw.secrets, s, add);
    readRelationships(raw.relationships, s, add);
    readConditions(raw.conditions, s, add);
    readSenses(raw.senses, s, add);
    if (raw.bodyPlans !== undefined) {
        if (!isPlainObject(raw.bodyPlans) || !Object.keys(raw.bodyPlans).length) add('error', 'bodyPlans', '"bodyPlans" should be an object with at least one body plan, written as in a dice cast (author\'s guide).');
        else readBodyPlans(raw.bodyPlans, s, add);
    }
    readPlot(raw.plot, s, add);
    readEditionLists(raw, s, add);
    crossCheck(s, add);
    s.counts = countSetting(s);
    const ok = !problems.some(p => p.level === 'error');
    return { ok, setting: s, problems, refused: null };
}

/** The format-number check, shared with the extension's import and the validator (F-6b). */
export function settingFormatCheck(raw) {
    if (!isPlainObject(raw) || !('storyEngineSetting' in raw)) {
        if (isPlainObject(raw) && 'storyEngineCast' in raw) return 'This file is a dice cast, not a setting file. Import it under Dice cast file.';
        return 'This file isn\'t a Story Engine setting file: it has no "storyEngineSetting" format number at the top.';
    }
    const n = raw.storyEngineSetting;
    if (n !== SETTING_FORMAT && String(n) !== String(SETTING_FORMAT)) {
        return `This setting file is written for setting file format ${n}; this version of Story Engine reads setting file format ${SETTING_FORMAT}. Update Story Engine, or ask your SillyTavern project for a format ${SETTING_FORMAT} setting file.`;
    }
    return null;
}

/** The built-in default setting, normalized (used when a chat has no setting file). */
let builtIn = null;
export function builtInSetting() {
    if (!builtIn) {
        const r = loadSetting(builtInSettingRaw());
        if (!r.ok) throw new Error(`The built-in setting has errors: ${r.problems.map(p => p.text).join(' ')}`);
        r.setting.builtIn = true;
        builtIn = r.setting;
    }
    return builtIn;
}

function emptySetting() {
    return {
        format: SETTING_FORMAT,
        builtIn: false,
        id: '',
        name: '',
        edition: '',
        note: '',
        defaultRegion: null,
        rules: { calendar: null, timesOfDay: {}, sizeClasses: {}, accommodations: {}, defaultAccommodations: [], wornDisplays: {}, statuses: {} },
        spaceKinds: {},
        spaceKindsGeneric: false,
        spaceFields: {},
        characterFields: {},
        characterDerive: [],
        regions: {},
        factions: {},
        reputation: { fame: [...DEFAULT_FAME], towardPlayer: {} },
        secrets: {},
        relationships: { slotTracks: [], deltas: { ...DEFAULT_DELTAS }, valueModifiers: [], linkContexts: {}, ladders: {} },
        conditions: {},
        senses: { emitterTypes: {} },
        bodyPlans: {},
        plot: { fronts: {}, clockTemplates: {}, hookTables: {}, encounterTables: {} },
        renamedFrom: {},
        removed: {},
        counts: {},
    };
}

function jsonErrorText(text, e) {
    const m = String(e.message).match(/position (\d+)/i);
    if (m) {
        const pos = Number(m[1]);
        const before = text.slice(0, pos);
        return `The file isn't valid JSON: problem at line ${before.split('\n').length}, column ${pos - before.lastIndexOf('\n')} (${e.message}). Common causes: a missing comma, a trailing comma, or a quote that isn't closed.`;
    }
    return `The file isn't valid JSON (${e.message}). Common causes: a missing comma, a trailing comma, or a quote that isn't closed.`;
}

// ---- Small readers ----------------------------------------------------------------------------

const words = (v) => (Array.isArray(v) ? v : []).filter(x => typeof x === 'string' && x.trim()).map(x => x.trim());
const r2 = n => Math.round(n * 100) / 100;

function checkKeys(obj, allowed, where, add, what) {
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) add('warn', where, `"${k}" isn't ${what} setting, so it is ignored.`);
}

function idSection(raw, section, add, what) {
    if (raw === undefined) return [];
    if (!isPlainObject(raw)) { add('error', section, `"${section}" should be an object of ${what}, keyed by id.`); return []; }
    const out = [];
    for (const [id, def] of Object.entries(raw)) {
        const where = `${section}.${id}`;
        if (!ID_RE.test(id)) add('error', where, `"${id}" isn't a usable id. Ids are lowercase letters, digits and dashes, and never change once a chat uses them.`);
        if (!isPlainObject(def)) { add('error', where, `Each entry of "${section}" should be an object.`); continue; }
        out.push([id, def, where]);
    }
    return out;
}

/** A length: a number (ft) or text with a unit ("20 ft", "6 m"). Returns ft or null. */
function readLength(v) {
    if (typeof v === 'number') return v > 0 ? v : null;
    if (typeof v !== 'string') return null;
    const ft = lengthFt(parseMeasurement(v));
    return ft !== null && ft > 0 ? r2(ft) : null;
}

/** A weight: a number (lb) or text with a unit ("80,000 lb", "1,360 t"). Returns lb or null. */
function readWeight(v, { zero = false } = {}) {
    if (typeof v === 'number') return v > 0 || (zero && v === 0) ? v : null;
    if (typeof v !== 'string') return null;
    const lb = weightLb(parseMeasurement(v));
    return lb !== null && (lb > 0 || (zero && lb === 0)) ? Math.round(lb) : null;
}

/** One value or [lowest, highest] of lengths or weights. Returns [lo, hi] or null. */
function readRange(v, read) {
    if (Array.isArray(v)) {
        if (v.length !== 2) return null;
        const a = read(v[0]);
        const b = read(v[1]);
        return a !== null && b !== null && a <= b ? [a, b] : null;
    }
    const x = read(v);
    return x === null ? null : [x, x];
}

function checkFreeText(text, where, add, what) {
    for (const p of freeTextProblems(text)) add('error', where, `${what}: ${p}. Text the narrator may read is one plain sentence of 15 words or fewer, naming its characters.`);
}

/** "HH:MM-HH:MM" -> { from, to } minutes. */
function readHourRange(v) {
    const m = String(v ?? '').trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const from = Number(m[1]) * 60 + Number(m[2]);
    const to = Number(m[3]) * 60 + Number(m[4]);
    if (Number(m[1]) > 24 || Number(m[3]) > 24 || Number(m[2]) > 59 || Number(m[4]) > 59 || from > 1440 || to > 1440 || from === to) return null;
    return { from: from % 1440, to: to % 1440 };
}

const hhmm = n => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

// ---- rules ------------------------------------------------------------------------------------

function readRules(raw, s, add) {
    const rules = raw === undefined ? {} : raw;
    if (!isPlainObject(rules)) { add('error', 'rules', '"rules" should be an object (calendar, times of day, size classes, accommodations, worn displays, statuses).'); }
    const r = isPlainObject(rules) ? rules : {};
    checkKeys(r, ['calendar', 'timesOfDay', 'sizeClasses', 'accommodations', 'defaultAccommodations', 'wornDisplays', 'statuses', 'note'], 'rules', add, 'a rules');
    readCalendar(r.calendar, s, add);
    readTimesOfDay(r.timesOfDay, s, add);
    readSizeClasses(r.sizeClasses, s, add);
    readAccommodations(r.accommodations, s, add);
    if (r.defaultAccommodations !== undefined) {
        if (!Array.isArray(r.defaultAccommodations)) add('error', 'rules.defaultAccommodations', '"defaultAccommodations" should be a list of accommodation ids that every space has.');
        else s.rules.defaultAccommodations = words(r.defaultAccommodations);
    }
    for (const [id, def, where] of idSection(r.wornDisplays, 'rules.wornDisplays', add, 'worn displays')) {
        checkKeys(def, ['name', 'worn', 'bodyArea', 'shows', 'readableFrom', 'note'], where, add, 'a worn display');
        const d = { id, name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id, worn: 'worn', bodyArea: null, shows: '', readableFrom: null };
        if (def.worn !== undefined) {
            if (def.worn === 'worn' || def.worn === 'carried') d.worn = def.worn;
            else add('error', where, '"worn" is "worn" or "carried".');
        }
        if (def.bodyArea !== undefined) {
            if (typeof def.bodyArea === 'string' && def.bodyArea.trim()) d.bodyArea = def.bodyArea.trim();
            else add('error', where, '"bodyArea" should name the body area it is worn on, for example "chest".');
        }
        if (typeof def.shows !== 'string' || !def.shows.trim()) add('error', where, 'A worn display needs "shows": what it shows, for example "the wearer\'s name, year and major".');
        else d.shows = def.shows.trim();
        if (def.readableFrom !== undefined) {
            const ft = readLength(def.readableFrom);
            if (ft === null) add('error', where, '"readableFrom" should be a distance, for example "10 ft".');
            else d.readableFrom = ft;
        }
        s.rules.wornDisplays[id] = d;
    }
    if (r.statuses !== undefined) {
        if (!isPlainObject(r.statuses)) add('error', 'rules.statuses', '"statuses" should map each setting status to the core status it counts as, like { "in hiding": "away" }.');
        else for (const [word, core] of Object.entries(r.statuses)) {
            const w = word.trim().toLowerCase();
            if (CORE_STATUSES.includes(w)) add('error', `rules.statuses.${word}`, `"${word}" is already a core status; a setting status needs its own word.`);
            else if (!CORE_STATUSES.includes(core)) add('error', `rules.statuses.${word}`, `"${word}" must count as one core status: ${CORE_STATUSES.join(', ')}.`);
            else s.rules.statuses[w] = core;
        }
    }
}

function readCalendar(raw, s, add) {
    const where = 'rules.calendar';
    const cal = gregorianCalendar();
    s.rules.calendar = cal;
    const def = raw === undefined ? { type: 'gregorian' } : raw;
    if (!isPlainObject(def)) { add('error', where, '"calendar" should be an object: { "type": "gregorian" } or a custom calendar (author\'s guide).'); return; }
    checkKeys(def, ['type', 'months', 'weekdays', 'firstWeekday', 'leapDay', 'seasons', 'note'], where, add, 'a calendar');
    const type = def.type ?? 'gregorian';
    if (type === 'custom') {
        cal.type = 'custom';
        cal.months = [];
        cal.weekdays = [];
        if (!Array.isArray(def.months) || !def.months.length) add('error', where, 'A custom calendar needs "months": a list like [{ "name": "Thawmonth", "short": ["Thaw"], "days": 30 }].');
        else def.months.forEach((m, i) => {
            if (!isPlainObject(m) || typeof m.name !== 'string' || !m.name.trim() || !Number.isInteger(m.days) || m.days < 1) { add('error', `${where}.months[${i + 1}]`, 'Each month needs a "name" and a whole number of "days".'); return; }
            cal.months.push({ name: m.name.trim(), short: words(m.short), days: m.days });
        });
        if (!Array.isArray(def.weekdays) || !def.weekdays.length) add('error', where, 'A custom calendar needs "weekdays": a list like [{ "name": "Moonday", "short": ["Moon"] }].');
        else def.weekdays.forEach((w, i) => {
            const name = typeof w === 'string' ? w : w?.name;
            if (typeof name !== 'string' || !name.trim()) { add('error', `${where}.weekdays[${i + 1}]`, 'Each weekday needs a "name".'); return; }
            cal.weekdays.push({ name: name.trim(), short: typeof w === 'string' ? [] : words(w.short) });
        });
        const names = [...cal.months.flatMap(m => [m.name, ...m.short]), ...cal.weekdays.flatMap(w => [w.name, ...w.short])].map(x => x.toLowerCase());
        const dup = names.find((n, i) => names.indexOf(n) !== i);
        if (dup) add('error', where, `"${dup}" names two months or weekdays; every month and weekday name (and short form) must be different, or HUD dates have two readings.`);
        const fw = cal.weekdays.findIndex(w => typeof def.firstWeekday === 'string' && w.name.toLowerCase() === def.firstWeekday.trim().toLowerCase());
        if (fw < 0) add('error', where, 'A custom calendar needs "firstWeekday": the weekday of the first day of year 1.');
        else cal.epochWeekday = fw;
        if (def.leapDay !== undefined) {
            const mi = cal.months.findIndex(m => typeof def.leapDay?.month === 'string' && m.name.toLowerCase() === def.leapDay.month.trim().toLowerCase());
            if (!isPlainObject(def.leapDay) || !Number.isInteger(def.leapDay.every) || def.leapDay.every < 1 || mi < 0) add('error', where, '"leapDay" should be { "every": 4, "month": "<a month name>" }: every that many years, that month has one more day.');
            else cal.leapDay = { every: def.leapDay.every, month: mi };
        }
    } else if (type !== 'gregorian') {
        add('error', where, `"type" is "gregorian" (the default) or "custom", not "${type}".`);
    } else {
        for (const k of ['months', 'weekdays', 'firstWeekday', 'leapDay']) if (def[k] !== undefined) add('warn', where, `"${k}" is only for a custom calendar ("type": "custom"), so it is ignored.`);
    }
    // Seasons (P-7c): season name -> the date it starts; each lasts until the next one starts.
    let seasons = def.seasons;
    if (seasons === undefined) {
        if (cal.type === 'custom') { add('error', where, 'A custom calendar needs "seasons": each season\'s name and the date it starts, like { "cold": "Frostmonth 1" }.'); return; }
        seasons = DEFAULT_SEASONS;
    }
    if (!isPlainObject(seasons) || !Object.keys(seasons).length) { add('error', `${where}.seasons`, '"seasons" should map each season to the date it starts, like { "winter": "December 1", "spring": "March 1" }.'); return; }
    const seen = new Map();
    for (const [name, start] of Object.entries(seasons)) {
        if (!cal.months.length) break;
        const md = parseMonthDay(cal, start);
        if (!md) { add('error', `${where}.seasons.${name}`, `"${start}" isn't a date of this calendar. Write the month and day the season starts, for example "December 1".`); continue; }
        const key = md.month * 100 + md.day;
        if (seen.has(key)) { add('error', `${where}.seasons.${name}`, `"${name}" starts on the same day as "${seen.get(key)}"; each day must have one season.`); continue; }
        seen.set(key, name);
        cal.seasons.push({ name: name.trim().toLowerCase(), month: md.month, day: md.day });
    }
    cal.seasons.sort((a, b) => a.month * 100 + a.day - (b.month * 100 + b.day));
}

function readTimesOfDay(raw, s, add) {
    const where = 'rules.timesOfDay';
    const src = raw === undefined ? DEFAULT_TIMES_OF_DAY : raw;
    if (!isPlainObject(src) || !Object.keys(src).length) { add('error', where, '"timesOfDay" should name the parts of the day with hour ranges covering the whole day, like { "night": "21:00-05:00", "morning": "05:00-12:00" }.'); return; }
    const cover = new Array(1440).fill(null);
    let ok = true;
    for (const [name, range] of Object.entries(src)) {
        const id = name.trim().toLowerCase();
        const r = readHourRange(range);
        if (!r) { add('error', `${where}.${name}`, `"${range}" isn't an hour range. Write it as "HH:MM-HH:MM" in 24-hour time, for example "21:00-05:00".`); ok = false; continue; }
        s.rules.timesOfDay[id] = { from: r.from, to: r.to, text: `${hhmm(r.from)}-${hhmm(r.to)}` };
        for (let t = r.from; t !== r.to; t = (t + 1) % 1440) {
            if (cover[t] !== null) { add('error', `${where}.${name}`, `"${name}" and "${cover[t]}" both cover ${hhmm(t)}. Every minute of the day must belong to exactly one time of day.`); ok = false; break; }
            cover[t] = id;
        }
    }
    if (ok) {
        const gap = cover.indexOf(null);
        if (gap !== -1) {
            let end = gap;
            while (end < 1440 && cover[end] === null) end++;
            add('error', where, `No time of day covers ${hhmm(gap)} to ${hhmm(end % 1440)}. Every minute of the day must belong to exactly one time of day.`);
        }
    }
}

function readSizeClasses(raw, s, add) {
    const where = 'rules.sizeClasses';
    if (raw === undefined) {
        s.rules.sizeClasses.human = { ...DEFAULT_SIZE_CLASS };
        return;
    }
    const entries = idSection(raw, where, add, 'size classes');
    if (!entries.length) add('error', where, 'A setting needs at least one size class.');
    for (const [id, def, w] of entries) {
        checkKeys(def, ['name', 'from', 'to', 'reference', 'note'], w, add, 'a size class');
        const c = { id, name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id, from: 0, to: null, reference: null };
        if (def.from !== undefined) {
            const v = readWeight(def.from, { zero: true });
            if (v === null) add('error', w, '"from" should be a weight, for example "100 lb" or 0.');
            else c.from = v;
        }
        if (def.to !== undefined && def.to !== null) {
            const v = readWeight(def.to);
            if (v === null) add('error', w, '"to" should be a weight, for example "3,000,000 lb", or null for no upper limit.');
            else c.to = v;
        }
        const ref = readWeight(def.reference);
        if (ref === null) add('error', w, 'A size class needs a "reference" weight: the weight space kinds written for this class are built for, for example "180 lb".');
        else c.reference = ref;
        if (c.to !== null && c.to <= c.from) add('error', w, `"to" (${c.to} lb) must be above "from" (${c.from} lb).`);
        if (c.reference !== null && (c.reference < c.from || (c.to !== null && c.reference > c.to))) add('error', w, `The reference weight (${c.reference} lb) must be inside the class (${c.from} lb to ${c.to === null ? 'no limit' : `${c.to} lb`}).`);
        s.rules.sizeClasses[id] = c;
    }
    // Weight bands must not overlap: a weight in two classes would have two readings.
    const list = Object.values(s.rules.sizeClasses).sort((a, b) => a.from - b.from);
    for (let i = 1; i < list.length; i++) {
        const prev = list[i - 1];
        const cur = list[i];
        if (prev.to === null || prev.to > cur.from) add('error', where, `The size classes "${prev.id}" and "${cur.id}" overlap. A weight must belong to at most one size class: end one where the next starts.`);
        else if (prev.to < cur.from) add('warn', where, `No size class covers ${prev.to} lb to ${cur.from} lb.`);
    }
}

function readAccommodations(raw, s, add) {
    for (const [id, def, where] of idSection(raw, 'rules.accommodations', add, 'accommodations')) {
        checkKeys(def, ['name', 'effect', 'surface', 'by', 'opening', 'fields', 'note'], where, add, 'an accommodation');
        const a = { id, name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id, effect: null, surface: null, by: null, opening: null, fields: {} };
        if (!ACCOMMODATION_EFFECTS.includes(def.effect)) {
            add('error', where, `An accommodation does exactly one of these ("effect"): ${ACCOMMODATION_EFFECTS.map(e => `"${e}"`).join(', ')}. Anything else it does is an open field under "fields".`);
        } else a.effect = def.effect;
        if (a.effect === 'multiply load') {
            if (typeof def.surface !== 'string' || !def.surface.trim()) add('error', where, '"multiply load" needs "surface": the surface whose load limit it multiplies, for example "floor".');
            else a.surface = def.surface.trim().toLowerCase();
            if (typeof def.by !== 'number' || !(def.by > 0)) add('error', where, '"multiply load" needs "by": a number above 0, for example 20.');
            else a.by = def.by;
        } else if (a.effect === 'add opening') {
            const o = readOpening(def.opening, where, add);
            if (!o) add('error', where, '"add opening" needs "opening": { "name": "great door", "width": "20 ft", "height": "30 ft" }.');
            else a.opening = { name: o.name, width: o.width[0], height: o.height[0] };
        }
        if (a.effect !== 'multiply load' && (def.surface !== undefined || def.by !== undefined)) add('warn', where, '"surface" and "by" only go with "multiply load", so they are ignored.');
        if (a.effect !== 'add opening' && def.opening !== undefined) add('warn', where, '"opening" only goes with "add opening", so it is ignored.');
        if (def.fields !== undefined) {
            if (!isPlainObject(def.fields)) add('error', where, '"fields" should be an object of open fields, like { "ward color": "blue" }.');
            else for (const [k, v] of Object.entries(def.fields)) a.fields[k] = String(v);
        }
        s.rules.accommodations[id] = a;
    }
}

// ---- open fields (F-21, F-23) and derivations (F-22) --------------------------------------------

/**
 * An open field definition:
 *   { "roll": ["oak", "stone"] } or { "roll": { "oak": 3, "stone": 1 } }   rolled (weights optional)
 *   { "value": "rustic" }                                                  always this value
 *   { "options": ["red", "blue"] }                                         authors pick one; not rolled
 *   {}                                                                     any text; not rolled
 */
function readFieldSpec(def, where, add, { roll }) {
    if (!isPlainObject(def)) { add('error', where, 'An open field is an object: { "roll": [...] }, { "value": "..." }, { "options": [...] } or {} for any text.'); return null; }
    checkKeys(def, ['roll', 'value', 'options', 'note'], where, add, 'an open field');
    const forms = ['roll', 'value', 'options'].filter(k => def[k] !== undefined);
    if (forms.length > 1) { add('error', where, `An open field has one of "roll", "value" or "options", not ${forms.join(' and ')}.`); return null; }
    if (forms[0] === 'roll') {
        if (!roll) { add('error', where, 'Open fields for characters aren\'t rolled by the setting file: the dice cast rolls characters. Use "options" here, or add the field to the dice cast.'); return null; }
        const r = readWeighted(def.roll);
        if (!r) { add('error', where, '"roll" should be a list of values, or an object of values with weights, like { "oak": 3, "stone": 1 }.'); return null; }
        return { roll: r };
    }
    if (forms[0] === 'value') {
        if (typeof def.value !== 'string' && typeof def.value !== 'number') { add('error', where, '"value" should be text or a number.'); return null; }
        return { value: String(def.value) };
    }
    if (forms[0] === 'options') {
        const o = words(def.options);
        if (!o.length || o.length !== def.options.length) { add('error', where, '"options" should be a list of values.'); return null; }
        return { options: o };
    }
    return { text: true };
}

function readWeighted(v) {
    if (Array.isArray(v)) {
        const w = words(v);
        return w.length && w.length === v.length ? w.map(value => ({ value, weight: 1 })) : null;
    }
    if (isPlainObject(v)) {
        const out = Object.entries(v).map(([value, weight]) => ({ value, weight }));
        return out.length && out.every(e => typeof e.weight === 'number' && e.weight > 0) ? out : null;
    }
    return null;
}

function readFieldSpecs(raw, into, section, add, opts) {
    if (raw === undefined) return;
    if (!isPlainObject(raw)) { add('error', section, `"${section}" should be an object of open fields, like { "ward type": { "roll": ["none", "minor"] } }.`); return; }
    for (const [name, def] of Object.entries(raw)) {
        if (name === 'derive') continue;
        const key = normalizeFieldName(name);
        const spec = readFieldSpec(def, `${section}.${name}`, add, opts);
        if (spec) into[key] = { name, ...spec };
    }
}

/**
 * One derivation (F-22), keyed on one open-field value:
 *   { "when": { "field": "style", "is": "cathedral" }, "set": "ceilingHeight", "to": 60 }
 *   { "when": { ... }, "multiply": "loadLimit", "surface": "floor", "by": 3 }
 * No expressions.
 */
function readDerive(list, where, add, numeric, wordInputs, fieldsKnown) {
    const out = [];
    if (list === undefined) return out;
    if (!Array.isArray(list)) { add('error', where, '"derive" should be a list of derivations.'); return out; }
    list.forEach((d, i) => {
        const w = `${where}.derive[${i + 1}]`;
        if (!isPlainObject(d)) { add('error', w, 'A derivation is an object with "when" and either "set" + "to" or "multiply" + "by".'); return; }
        checkKeys(d, ['when', 'set', 'to', 'multiply', 'by', 'surface', 'note'], w, add, 'a derivation');
        const when = d.when;
        if (!isPlainObject(when) || typeof when.field !== 'string' || (typeof when.is !== 'string' && typeof when.is !== 'number')) { add('error', w, '"when" names one open field and one of its values: { "field": "style", "is": "cathedral" }.'); return; }
        const field = normalizeFieldName(when.field);
        if (fieldsKnown && !fieldsKnown(field)) add('error', w, `"${when.field}" isn't an open field defined here, so this derivation can never apply.`);
        const has = ['set', 'multiply'].filter(k => d[k] !== undefined);
        if (has.length !== 1) { add('error', w, 'A derivation does one thing: "set" a core input "to" a value, or "multiply" a core input "by" a number.'); return; }
        const op = has[0];
        const target = d[op];
        const isNum = numeric.includes(target);
        const isWord = Object.hasOwn(wordInputs, target);
        if (!isNum && !isWord) { add('error', w, `"${target}" isn't a core input a derivation can change. Use one of: ${[...numeric, ...Object.keys(wordInputs)].join(', ')}.`); return; }
        const der = { field, is: String(when.is), op, target, value: null, surface: null };
        if (target === 'loadLimit') {
            if (typeof d.surface !== 'string' || !d.surface.trim()) { add('error', w, '"loadLimit" needs "surface": which surface, for example "floor".'); return; }
            der.surface = d.surface.trim().toLowerCase();
        }
        if (op === 'set') {
            if (isWord) {
                if (!wordInputs[target].includes(d.to)) { add('error', w, `"${target}" is set to one of: ${wordInputs[target].join(', ')}.`); return; }
                der.value = d.to;
            } else {
                const v = target === 'loadLimit' || target === 'weight' ? readWeight(d.to) : readLength(d.to);
                if (v === null) { add('error', w, `"to" should be a ${target === 'loadLimit' || target === 'weight' ? 'weight' : 'length'}, for example ${target === 'loadLimit' || target === 'weight' ? '"80,000 lb"' : '"60 ft"'}.`); return; }
                der.value = v;
            }
        } else {
            if (isWord) { add('error', w, `"${target}" is a word, so it can only be set, not multiplied.`); return; }
            if (typeof d.by !== 'number' || !(d.by > 0)) { add('error', w, '"by" should be a number above 0.'); return; }
            der.value = d.by;
        }
        out.push(der);
    });
    return out;
}

function readCharacterDerive(raw, s, add) {
    if (!isPlainObject(raw) || raw.derive === undefined) return;
    s.characterDerive = readDerive(raw.derive, 'characterFields', add, CHARACTER_NUMERIC, {}, f => Object.hasOwn(s.characterFields, f));
}

// ---- space kinds (F-19a, F-20, SP-1, SP-2, SP-4, SP-7a) ----------------------------------------

export const SPACE_KIND_KEYS = ['name', 'matchWords', 'defaultSizeClass', 'builtForOwner', 'outdoor', 'floorLength', 'floorWidth', 'ceilingHeight', 'openings', 'surfaces',
    'ventilation', 'light', 'sightlineBlockers', 'fixedObjects', 'accommodations', 'fields', 'derive', 'note'];

function readOpening(o, where, add) {
    if (!isPlainObject(o) || typeof o.name !== 'string' || !o.name.trim()) return null;
    const width = readRange(o.width, readLength);
    const height = readRange(o.height, readLength);
    if (!width || !height) { add('error', where, `The opening "${o.name}" needs "width" and "height": a length or [lowest, highest], for example "3 ft" or [3, 4].`); return null; }
    return { name: o.name.trim(), width, height };
}

function readNamedBoxes(list, where, add, axes, what, example) {
    const out = [];
    if (list === undefined) return out;
    if (!Array.isArray(list)) { add('error', where, `"${what}" should be a list, like [${example}].`); return out; }
    list.forEach((o, i) => {
        const w = `${where}[${i + 1}]`;
        if (!isPlainObject(o) || typeof o.name !== 'string' || !o.name.trim()) { add('error', w, `Each entry needs a "name" and ${axes.map(a => `"${a}"`).join(', ')}, like ${example}.`); return; }
        const e = { name: o.name.trim() };
        for (const a of axes) {
            const r = readRange(o[a], readLength);
            if (!r) { add('error', w, `"${o.name}" needs "${a}": a length or [lowest, highest].`); return; }
            e[a] = r;
        }
        out.push(e);
    });
    return out;
}

function readWordChoice(v, allowed, where, add, what) {
    if (v === undefined) return null;
    const list = Array.isArray(v) ? v : [v];
    if (!list.length || list.some(x => !allowed.includes(x))) { add('error', where, `"${what}" is one of ${allowed.join(', ')}, or a list of them to roll from.`); return null; }
    return [...new Set(list)];
}

function readSpaceKinds(raw, s, add) {
    if (raw === undefined) {
        add('info', 'spaceKinds', 'This setting file has no space kinds, so improvised places use the five generic space kinds (room, large room, hall, outdoors, vehicle).');
        s.spaceKindsGeneric = true;
        raw = JSON.parse(JSON.stringify(GENERIC_SPACE_KINDS));
    }
    const entries = idSection(raw, 'spaceKinds', add, 'space kinds');
    if (!entries.length && !s.spaceKindsGeneric) add('error', 'spaceKinds', '"spaceKinds" is empty. Leave it out to use the generic space kinds, or add at least one.');
    for (const [id, def, where] of entries) {
        checkKeys(def, SPACE_KIND_KEYS, where, add, 'a space kind');
        const k = {
            id,
            name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id,
            matchWords: [],
            defaultSizeClass: null,
            builtForOwner: false,
            outdoor: false,
            core: { floorLength: null, floorWidth: null, ceilingHeight: null, openings: [], surfaces: [], ventilation: null, light: null, sightlineBlockers: [], fixedObjects: [], accommodations: [] },
            defaulted: [],
            fields: {},
            derive: [],
        };
        if (!Array.isArray(def.matchWords)) add('error', where, 'A space kind needs "matchWords": a list of words that name it in a HUD Location (its name is always one of them). Use [] for none.');
        else k.matchWords = [...new Set(words(def.matchWords).map(x => x.toLowerCase()))];
        if (typeof def.defaultSizeClass !== 'string') add('error', where, 'A space kind needs "defaultSizeClass": the size class its ranges are written for.');
        else k.defaultSizeClass = def.defaultSizeClass;
        // SP-7c: a place of this space kind with an owner is built for its owner unless a size class is named.
        if (def.builtForOwner !== undefined) {
            if (typeof def.builtForOwner !== 'boolean') add('error', where, '"builtForOwner" is true or false: true when a place of this space kind is built to fit its owner (a cabin, a den).');
            else k.builtForOwner = def.builtForOwner;
        }
        if (def.outdoor !== undefined) {
            if (typeof def.outdoor !== 'boolean') add('error', where, '"outdoor" is true or false.');
            else k.outdoor = def.outdoor;
        }
        for (const dim of ['floorLength', 'floorWidth', 'ceilingHeight']) {
            if (def[dim] === undefined || def[dim] === null) continue;
            const r = readRange(def[dim], readLength);
            if (!r) add('error', where, `"${dim}" should be a length or [lowest, highest] in ft (or with units, like "6 m").`);
            else k.core[dim] = r;
        }
        if (k.outdoor) {
            if (k.core.ceilingHeight) add('warn', where, 'An outdoor space kind has no ceiling, so "ceilingHeight" is ignored.');
            k.core.ceilingHeight = null;
        } else {
            for (const dim of ['floorLength', 'floorWidth', 'ceilingHeight']) if (!k.core[dim]) add('error', where, `An indoor space kind needs "${dim}" (a length or [lowest, highest] in ft). Outdoor space kinds ("outdoor": true) have no walls or ceiling.`);
        }
        if (def.openings !== undefined) {
            if (!Array.isArray(def.openings)) add('error', where, '"openings" should be a list, like [{ "name": "door", "width": 3, "height": 7 }].');
            else def.openings.forEach((o, i) => {
                const op = readOpening(o, `${where}.openings[${i + 1}]`, add);
                if (op) k.core.openings.push(op);
                else if (!isPlainObject(o) || typeof o?.name !== 'string') add('error', `${where}.openings[${i + 1}]`, 'Each opening needs a "name", "width" and "height".');
            });
        } else k.defaulted.push('openings (none)');
        if (!k.outdoor && !k.core.openings.length) add('warn', where, 'This indoor space kind has no openings, so nobody could get in or out. Add at least a door.');
        if (!Array.isArray(def.surfaces) || !def.surfaces.length) add('error', where, 'A space kind needs "surfaces": at least the floor (or the ground outdoors), each with a "loadLimit" and "absorbent", like [{ "name": "floor", "loadLimit": [6000, 9000], "absorbent": false }].');
        else def.surfaces.forEach((o, i) => {
            const w = `${where}.surfaces[${i + 1}]`;
            if (!isPlainObject(o) || typeof o.name !== 'string' || !o.name.trim()) { add('error', w, 'Each surface needs a "name", a "loadLimit" and "absorbent".'); return; }
            const load = readRange(o.loadLimit, readWeight);
            if (!load) { add('error', w, `"${o.name}" needs "loadLimit": a weight or [lowest, highest] in lb, like [6000, 9000] or "80,000 lb".`); return; }
            if (typeof o.absorbent !== 'boolean') add('error', w, `"${o.name}" needs "absorbent": true (carpet, soil, grass) or false (tile, stone, wood).`);
            k.core.surfaces.push({ name: o.name.trim().toLowerCase(), loadLimit: load, absorbent: o.absorbent === true });
        });
        const vent = readWordChoice(def.ventilation, VENTILATION, where, add, 'ventilation');
        k.core.ventilation = vent ?? [k.outdoor ? 'open air' : 'normal'];
        if (!vent && def.ventilation === undefined) k.defaulted.push(`ventilation (${k.core.ventilation[0]})`);
        const light = readWordChoice(def.light, LIGHT, where, add, 'light');
        k.core.light = light ?? ['normal'];
        if (!light && def.light === undefined) k.defaulted.push('light (normal)');
        k.core.sightlineBlockers = readNamedBoxes(def.sightlineBlockers, `${where}.sightlineBlockers`, add, ['width', 'height'], 'sightlineBlockers', '{ "name": "bookshelf", "width": 4, "height": 7 }');
        if (def.sightlineBlockers === undefined) k.defaulted.push('sightline blockers (none)');
        k.core.fixedObjects = readNamedBoxes(def.fixedObjects, `${where}.fixedObjects`, add, ['length', 'width', 'height'], 'fixedObjects', '{ "name": "desk", "length": 5, "width": 2.5, "height": 2.5 }');
        if (def.fixedObjects === undefined) k.defaulted.push('fixed objects (none)');
        if (def.accommodations !== undefined) {
            if (!Array.isArray(def.accommodations)) add('error', where, '"accommodations" should be a list of accommodation ids.');
            else k.core.accommodations = words(def.accommodations);
        } else k.defaulted.push('accommodations (the setting\'s default accommodations)');
        if (def.fields !== undefined) {
            if (!isPlainObject(def.fields)) add('error', where, '"fields" should be an object of open fields.');
            else for (const [name, fd] of Object.entries(def.fields)) {
                const spec = readFieldSpec(fd, `${where}.fields.${name}`, add, { roll: true });
                if (spec) k.fields[normalizeFieldName(name)] = { name, ...spec };
            }
        }
        k.derive = readDerive(def.derive, where, add, SPACE_NUMERIC, SPACE_WORDS, f => Object.hasOwn(k.fields, f) || Object.hasOwn(s.spaceFields, f));
        s.spaceKinds[id] = k;
    }
}

// ---- regions (SP-9, PL-13) ----------------------------------------------------------------------

function readRegions(raw, s, add) {
    if (raw === undefined) { add('error', 'regions', 'The setting file needs "regions" with at least one region: every space belongs to a region.'); return; }
    const entries = idSection(raw, 'regions', add, 'regions');
    if (!entries.length) add('error', 'regions', 'The setting file needs at least one region: every space belongs to a region.');
    for (const [id, def, where] of entries) {
        checkKeys(def, ['name', 'aliases', 'districts', 'controller', 'contestedBy', 'hidden', 'times', 'movesThrough', 'found', 'outdoorKind', 'note'], where, add, 'a region');
        const r = { id, name: '', aliases: words(def.aliases), districts: words(def.districts), controller: 'none', contestedBy: [], hidden: null, times: {}, movesThrough: [], found: words(def.found), outdoorKind: null };
        if (typeof def.name !== 'string' || !def.name.trim()) add('error', where, 'A region needs a "name".');
        else r.name = def.name.trim();
        if (def.controller !== undefined) {
            if (typeof def.controller !== 'string') add('error', where, '"controller" is a faction id, "contested" or "none".');
            else r.controller = def.controller;
        }
        if (def.contestedBy !== undefined) r.contestedBy = words(def.contestedBy);
        if (r.controller === 'contested' && r.contestedBy.length < 2) add('error', where, 'A contested region needs "contestedBy": at least two faction ids.');
        if (r.controller !== 'contested' && r.contestedBy.length) add('warn', where, '"contestedBy" only counts when "controller" is "contested", so it is ignored.');
        if (def.hidden !== undefined && def.hidden !== null) {
            if (typeof def.hidden !== 'string') add('error', where, '"hidden" is the id of the secret that hides this region, or null.');
            else r.hidden = def.hidden;
        }
        if (def.times !== undefined) {
            if (!isPlainObject(def.times)) add('error', where, '"times" maps each time of day to { "danger": 0 to 5, "activity": "..." }.');
            else for (const [t, td] of Object.entries(def.times)) {
                const w = `${where}.times.${t}`;
                if (!isPlainObject(td)) { add('error', w, 'Each time of day is { "danger": 0 to 5, "activity": "..." }.'); continue; }
                checkKeys(td, ['danger', 'activity', 'favors', 'note'], w, add, 'a region time');
                const e = { danger: null, activity: '', favors: null };
                if (!Number.isInteger(td.danger) || td.danger < 0 || td.danger > 5) add('error', w, '"danger" is a whole number from 0 (safe) to 5 (deadly).');
                else e.danger = td.danger;
                if (typeof td.activity !== 'string' || !td.activity.trim()) add('error', w, '"activity" says what goes on there at that time, in one short sentence.');
                else { e.activity = td.activity.trim(); checkFreeText(e.activity, w, add, 'activity'); }
                if (td.favors !== undefined) e.favors = typeof td.favors === 'string' ? td.favors : null;
                r.times[t.trim().toLowerCase()] = e;
            }
        }
        if (def.movesThrough !== undefined) {
            if (!Array.isArray(def.movesThrough)) add('error', where, '"movesThrough" should be a list like [{ "what": "watch patrol", "faction": "day-watch", "when": ["morning"] }].');
            else def.movesThrough.forEach((m, i) => {
                const w = `${where}.movesThrough[${i + 1}]`;
                if (!isPlainObject(m) || typeof m.what !== 'string' || !m.what.trim()) { add('error', w, 'Each entry needs "what" (for example "supply run"), and may name a "faction" and "when" (times of day).'); return; }
                r.movesThrough.push({ what: m.what.trim(), faction: typeof m.faction === 'string' ? m.faction : null, when: words(Array.isArray(m.when) ? m.when : m.when ? [m.when] : []).map(x => x.toLowerCase()) });
            });
        }
        if (def.outdoorKind !== undefined) {
            if (typeof def.outdoorKind !== 'string') add('error', where, '"outdoorKind" is the id of the space kind used for this region\'s open ground.');
            else r.outdoorKind = def.outdoorKind;
        }
        s.regions[id] = r;
    }
}

// ---- factions (PL-17) and reputation (PL-18, F-5c) -----------------------------------------------

function readFactions(raw, s, add) {
    for (const [id, def, where] of idSection(raw, 'factions', add, 'factions')) {
        checkKeys(def, ['name', 'aliases', 'size', 'structure', 'territory', 'goals', 'times', 'attitudes', 'encounterGroupKinds', 'hidden', 'note'], where, add, 'a faction');
        const f = { id, name: '', aliases: words(def.aliases), size: '', structure: '', roles: {}, territory: words(def.territory), goals: words(def.goals), times: {}, attitudes: {}, encounterGroupKinds: words(def.encounterGroupKinds), hidden: null };
        if (typeof def.name !== 'string' || !def.name.trim()) add('error', where, 'A faction needs a "name".');
        else f.name = def.name.trim();
        if (def.size !== undefined) f.size = String(def.size);
        if (def.structure !== undefined) {
            if (!isPlainObject(def.structure)) add('error', where, '"structure" should be { "type": "command chain", "roles": { "commander": { "unique": true }, "sergeant": { "max": 6 } } }.');
            else {
                checkKeys(def.structure, ['type', 'roles', 'note'], `${where}.structure`, add, 'a faction structure');
                f.structure = typeof def.structure.type === 'string' ? def.structure.type : '';
                if (def.structure.roles !== undefined) {
                    if (!isPlainObject(def.structure.roles)) add('error', `${where}.structure`, '"roles" should map each role to { "unique": true } or { "max": n }.');
                    else for (const [role, rd] of Object.entries(def.structure.roles)) {
                        const w = `${where}.structure.roles.${role}`;
                        if (!isPlainObject(rd)) { add('error', w, 'A role is { "unique": true }, { "max": n } or {} (any number).'); continue; }
                        if (rd.unique !== undefined && typeof rd.unique !== 'boolean') add('error', w, '"unique" is true or false.');
                        if (rd.max !== undefined && (!Number.isInteger(rd.max) || rd.max < 1)) add('error', w, '"max" is a whole number, 1 or more.');
                        if (rd.unique === true && rd.max !== undefined) add('error', w, 'A role is either "unique" or has a "max", not both.');
                        f.roles[role.trim().toLowerCase()] = { unique: rd.unique === true, max: rd.unique === true ? 1 : (Number.isInteger(rd.max) ? rd.max : null) };
                    }
                }
            }
        }
        if (def.times !== undefined) {
            if (!isPlainObject(def.times)) add('error', where, '"times" maps each time of day to what the faction is doing then.');
            else for (const [t, doing] of Object.entries(def.times)) {
                if (typeof doing !== 'string' || !doing.trim()) { add('error', `${where}.times.${t}`, 'Say what the faction is doing at that time of day, in one short sentence.'); continue; }
                checkFreeText(doing, `${where}.times.${t}`, add, 'what the faction is doing');
                f.times[t.trim().toLowerCase()] = doing.trim();
            }
        }
        if (def.attitudes !== undefined) {
            if (!isPlainObject(def.attitudes)) add('error', where, '"attitudes" maps other faction ids to a stance word.');
            else for (const [other, st] of Object.entries(def.attitudes)) {
                if (!STANCES.includes(st)) add('error', `${where}.attitudes.${other}`, `"${st}" isn't a stance. Use one of: ${STANCES.join(', ')}.`);
                else f.attitudes[other] = st;
            }
        }
        if (def.hidden !== undefined && def.hidden !== null) {
            if (typeof def.hidden !== 'string') add('error', where, '"hidden" is the id of the secret that hides this faction, or null.');
            else f.hidden = def.hidden;
        }
        s.factions[id] = f;
    }
}

function readReputation(raw, s, add) {
    if (raw === undefined) return;
    if (!isPlainObject(raw)) { add('error', 'reputation', '"reputation" should be an object with "fame" and "towardPlayer".'); return; }
    checkKeys(raw, ['fame', 'towardPlayer', 'note'], 'reputation', add, 'a reputation');
    if (raw.fame !== undefined) {
        const f = words(raw.fame).map(x => x.toLowerCase());
        if (!f.length || f.length !== raw.fame.length || new Set(f).size !== f.length) add('error', 'reputation.fame', '"fame" is a list of different words from least to most known, like ["unknown", "local", "known", "famous"].');
        else s.reputation.fame = f;
    }
    if (raw.towardPlayer !== undefined) {
        if (!isPlainObject(raw.towardPlayer)) { add('error', 'reputation.towardPlayer', '"towardPlayer" maps faction ids to { "stance": "...", "reason": "...", "byAssociation": true or false }.'); return; }
        for (const [fid, d] of Object.entries(raw.towardPlayer)) {
            const w = `reputation.towardPlayer.${fid}`;
            if (!isPlainObject(d)) { add('error', w, 'Each entry is { "stance": "...", "reason": "..." }.'); continue; }
            checkKeys(d, ['stance', 'reason', 'byAssociation', 'note'], w, add, 'a stance');
            const e = { stance: 'unaware', reason: '', byAssociation: d.byAssociation === true };
            if (!STANCES.includes(d.stance)) add('error', w, `"stance" is one of: ${STANCES.join(', ')}.`);
            else e.stance = d.stance;
            if (e.stance !== 'unaware' && e.stance !== 'neutral') {
                if (typeof d.reason !== 'string' || !d.reason.trim()) add('error', w, 'Give the "reason" for this stance in one short sentence.');
            }
            if (typeof d.reason === 'string' && d.reason.trim()) { e.reason = d.reason.trim(); checkFreeText(e.reason, w, add, 'reason'); }
            s.reputation.towardPlayer[fid] = e;
        }
    }
}

// ---- secrets (K-1, K-4a) ------------------------------------------------------------------------

function readSecrets(raw, s, add) {
    for (const [id, def, where] of idSection(raw, 'secrets', add, 'secrets')) {
        if (def.lorebook !== undefined || def.lorebookEntries !== undefined) add('error', where, 'A setting file never names lorebook entries. To tie a lorebook entry to this secret, start the entry\'s title with [secret:' + id + '] (author\'s guide).');
        checkKeys(def, ['text', 'knownBy', 'hides', 'note', 'lorebook', 'lorebookEntries'], where, add, 'a secret');
        const sec = { id, text: '', knownBy: words(def.knownBy), hides: words(def.hides) };
        if (typeof def.text !== 'string' || !def.text.trim()) add('error', where, 'A secret needs "text": the secret itself, in one plain sentence.');
        else { sec.text = def.text.trim(); checkFreeText(sec.text, where, add, 'text'); }
        for (const h of sec.hides) if (!/^(faction|region|space):[a-z0-9][a-z0-9-]*$/.test(h)) add('error', where, `"${h}" in "hides" should be "faction:<id>", "region:<id>" or "space:<id>".`);
        s.secrets[id] = sec;
    }
}

// ---- relationships (RL-3 to RL-7, RL-10c) -------------------------------------------------------

function readRelationships(raw, s, add) {
    if (raw === undefined) return;
    if (!isPlainObject(raw)) { add('error', 'relationships', '"relationships" should be an object.'); return; }
    const rel = s.relationships;
    checkKeys(raw, ['slotTracks', 'deltas', 'valueModifiers', 'linkContexts', 'ladders', 'note'], 'relationships', add, 'a relationships');
    if (raw.slotTracks !== undefined) {
        if (!Array.isArray(raw.slotTracks)) add('error', 'relationships.slotTracks', '"slotTracks" is a list of 0, 1 or 2 tracks.');
        else {
            if (raw.slotTracks.length > 2) add('error', 'relationships.slotTracks', `A setting has at most 2 slot tracks; this one has ${raw.slotTracks.length}.`);
            raw.slotTracks.slice(0, 2).forEach((t, i) => {
                const w = `relationships.slotTracks[${i + 1}]`;
                if (!isPlainObject(t)) { add('error', w, 'A slot track is { "id", "name", "means", "labels" }.'); return; }
                checkKeys(t, ['id', 'name', 'means', 'labels', 'note'], w, add, 'a slot track');
                const tr = { id: '', name: '', means: '', labels: [] };
                if (typeof t.id !== 'string' || !ID_RE.test(t.id)) add('error', w, 'A slot track needs an "id" of lowercase letters, digits and dashes.');
                else if (CORE_TRACKS.includes(t.id)) add('error', w, `"${t.id}" is a core track already.`);
                else tr.id = t.id;
                tr.name = typeof t.name === 'string' && t.name.trim() ? t.name.trim() : tr.id;
                if (typeof t.means !== 'string' || !t.means.trim()) add('error', w, 'A slot track needs "means": its one-line definition, so the utility model and the narrator read it the same way.');
                else { tr.means = t.means.trim(); checkFreeText(tr.means, w, add, 'means'); }
                const labels = words(t.labels);
                if (labels.length !== 5 || labels.length !== (t.labels?.length ?? 0)) add('error', w, '"labels" is a list of exactly 5 labels, for the bands -10 to -6, -5 to -2, -1 to 1, 2 to 5 and 6 to 10.');
                else tr.labels = labels;
                if (tr.id) rel.slotTracks.push(tr);
            });
        }
    }
    if (raw.deltas !== undefined) {
        if (!isPlainObject(raw.deltas)) add('error', 'relationships.deltas', '"deltas" maps slight, notable and major to a number.');
        else for (const [c, v] of Object.entries(raw.deltas)) {
            if (!DELTA_CATEGORIES.includes(c)) add('error', `relationships.deltas.${c}`, `"${c}" isn't a category. Use slight, notable or major.`);
            else if (typeof v !== 'number' || !(v > 0) || v > 20) add('error', `relationships.deltas.${c}`, 'A delta is a number above 0 (the scale runs from -10 to +10).');
            else rel.deltas[c] = v;
        }
        if (!(rel.deltas.slight <= rel.deltas.notable && rel.deltas.notable <= rel.deltas.major)) add('error', 'relationships.deltas', 'Deltas must grow: slight at most notable, notable at most major.');
    }
    const tracks = () => [...CORE_TRACKS, ...rel.slotTracks.map(t => t.id)];
    if (raw.valueModifiers !== undefined) {
        if (!Array.isArray(raw.valueModifiers)) add('error', 'relationships.valueModifiers', '"valueModifiers" is a list like [{ "value": "honesty", "track": "trust", "direction": "down", "times": 2 }].');
        else raw.valueModifiers.forEach((m, i) => {
            const w = `relationships.valueModifiers[${i + 1}]`;
            if (!isPlainObject(m)) { add('error', w, 'A value modifier is { "value", "track", "direction", "times" }.'); return; }
            checkKeys(m, ['value', 'track', 'direction', 'times', 'note'], w, add, 'a value modifier');
            const ok = typeof m.value === 'string' && m.value.trim() && tracks().includes(m.track) && ['up', 'down', 'both'].includes(m.direction) && typeof m.times === 'number' && m.times > 0;
            if (!ok) { add('error', w, `A value modifier needs "value" (a value word), "track" (${tracks().join(', ')}), "direction" (up, down or both) and "times" (a number above 0).`); return; }
            rel.valueModifiers.push({ value: m.value.trim().toLowerCase(), track: m.track, direction: m.direction, times: m.times });
        });
    }
    for (const [id, def, where] of idSection(raw.linkContexts, 'relationships.linkContexts', add, 'link contexts')) {
        checkKeys(def, ['text', 'requestGroup', 'sameTrait', 'start', 'note'], where, add, 'a link context');
        const lc = { id, text: '', requestGroup: null, sameTrait: null, start: {} };
        if (typeof def.text !== 'string' || !def.text.trim()) add('error', where, 'A link context needs "text": what the two share, in one short sentence (for example "The two share a dorm room.").');
        else { lc.text = def.text.trim(); checkFreeText(lc.text, where, add, 'text'); }
        const forms = ['requestGroup', 'sameTrait'].filter(k => def[k] !== undefined);
        if (forms.length !== 1) add('error', where, 'A link context is either "requestGroup" (characters rolled together, like roommates) or "sameTrait" (the same value of a trait, like "team").');
        else if (typeof def[forms[0]] !== 'string' || !def[forms[0]].trim()) add('error', where, `"${forms[0]}" should name ${forms[0] === 'requestGroup' ? 'a request group' : 'a trait'}.`);
        else lc[forms[0]] = forms[0] === 'sameTrait' ? normalizeFieldName(def[forms[0]]) : def[forms[0]].trim().toLowerCase();
        if (def.start !== undefined) {
            if (!isPlainObject(def.start)) add('error', where, '"start" maps tracks to starting values, like { "affection": 3 }.');
            else for (const [t, v] of Object.entries(def.start)) {
                if (!tracks().includes(t)) add('error', `${where}.start`, `"${t}" isn't a track (${tracks().join(', ')}).`);
                else if (typeof v !== 'number' || v < -10 || v > 10) add('error', `${where}.start`, `The start value of ${t} is a number from -10 to 10.`);
                else lc.start[t] = v;
            }
        }
        rel.linkContexts[id] = lc;
    }
    for (const [id, def, where] of idSection(raw.ladders, 'relationships.ladders', add, 'ladders')) {
        checkKeys(def, ['track', 'stages', 'note'], where, add, 'a ladder');
        const l = { id, track: null, stages: [] };
        if (!tracks().includes(def.track)) add('error', where, `A ladder needs "track": its one driving track (${tracks().join(', ')}).`);
        else l.track = def.track;
        if (!Array.isArray(def.stages) || def.stages.length < 2) add('error', where, 'A ladder needs "stages": at least two, from the first stage up.');
        else def.stages.forEach((st, i) => {
            const w = `${where}.stages[${i + 1}]`;
            if (!isPlainObject(st) || typeof st.stage !== 'string' || !st.stage.trim()) { add('error', w, 'Each stage needs "stage": its label, like "civil, watching".'); return; }
            checkKeys(st, ['stage', 'atLeast', 'gate', 'note'], w, add, 'a stage');
            const e = { stage: st.stage.trim(), atLeast: null, gate: null };
            if (i === 0) {
                if (st.atLeast !== undefined || st.gate !== undefined) add('warn', w, 'The first stage is where every pair starts, so "atLeast" and "gate" are ignored on it.');
            } else {
                if (typeof st.atLeast !== 'number' || st.atLeast < -10 || st.atLeast > 10) add('error', w, '"atLeast" is the driving track\'s entry value for this stage, from -10 to 10.');
                else e.atLeast = st.atLeast;
                if (st.gate !== undefined) {
                    const d = parseDuration(st.gate);
                    if (d === null) add('error', w, '"gate" is the in-world time since the previous stage, like "2 weeks" or "4 to 8 weeks".');
                    else e.gate = d;
                }
            }
            if (e.stage.split(/\s+/).length > 4) add('warn', w, `The stage label "${e.stage}" is long; a label the narrator reads should be at most 4 tokens (I-13).`);
            l.stages.push(e);
        });
        for (let i = 2; i < l.stages.length; i++) {
            if (l.stages[i].atLeast !== null && l.stages[i - 1].atLeast !== null && l.stages[i].atLeast <= l.stages[i - 1].atLeast) add('error', where, `Stage "${l.stages[i].stage}" must need more ${l.track ?? 'track'} than "${l.stages[i - 1].stage}".`);
        }
        rel.ladders[id] = l;
    }
}

// ---- conditions (PR-6a, PR-6b, PR-7) --------------------------------------------------------------

function readConditions(raw, s, add) {
    for (const [id, def, where] of idSection(raw, 'conditions', add, 'conditions')) {
        checkKeys(def, ['name', 'levels', 'threshold', 'rise', 'recovery', 'playerControlled', 'events', 'note'], where, add, 'a condition');
        const c = { id, name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id, levels: [], threshold: null, rise: {}, recovery: 0, playerControlled: def.playerControlled === true, events: {} };
        const levels = words(def.levels);
        if (levels.length < 2 || levels.length !== (def.levels?.length ?? 0)) add('error', where, '"levels" is the list of level labels from 0 up, at least two, like ["fine", "chilled", "cold", "freezing"].');
        else c.levels = levels;
        for (const l of c.levels) if (l.split(/\s+/).length > 4) add('warn', where, `The level label "${l}" is long; a label the narrator reads should be at most 4 tokens (I-13).`);
        if (!Number.isInteger(def.threshold) || def.threshold < 1 || (c.levels.length && def.threshold > c.levels.length - 1)) add('error', where, `"threshold" is the level (1 to ${Math.max(1, c.levels.length - 1)}) from which the narrator is told.`);
        else c.threshold = def.threshold;
        if (def.playerControlled !== undefined && typeof def.playerControlled !== 'boolean') add('error', where, '"playerControlled" is true or false.');
        if (def.rise !== undefined) {
            if (!isPlainObject(def.rise)) add('error', where, '"rise" maps each exposure category to levels per in-world hour, like { "outdoors in the cold": 0.5 }.');
            else for (const [cat, v] of Object.entries(def.rise)) {
                if (typeof v !== 'number' || v < 0) add('error', `${where}.rise.${cat}`, 'A rise rate is a number of levels per in-world hour, 0 or more.');
                else c.rise[cat.trim().toLowerCase()] = v;
            }
        }
        if (def.recovery !== undefined) {
            if (typeof def.recovery !== 'number' || def.recovery < 0) add('error', where, '"recovery" is a number of levels per in-world hour, 0 or more.');
            else c.recovery = def.recovery;
        }
        if (def.events !== undefined) {
            if (!isPlainObject(def.events)) add('error', where, '"events" maps each event word to amounts by intensity, like { "soaked": { "slight": 0.5, "notable": 1, "major": 2 } }, or to "reset".');
            else for (const [word, amt] of Object.entries(def.events)) {
                const w = `${where}.events.${word}`;
                if (amt === 'reset') { c.events[word.trim().toLowerCase()] = 'reset'; continue; }
                if (!isPlainObject(amt) || !INTENSITIES.every(i => typeof amt[i] === 'number')) { add('error', w, 'An event word maps to { "slight": n, "notable": n, "major": n } (levels, negative to lower) or to "reset".'); continue; }
                c.events[word.trim().toLowerCase()] = { slight: amt.slight, notable: amt.notable, major: amt.major };
            }
        }
        if (c.playerControlled && Object.keys(c.events).length) add('info', where, 'This condition is player-controlled: the utility call never reports its event words; they are for hand changes only.');
        s.conditions[id] = c;
    }
}

// ---- senses (F-19b emitters) ---------------------------------------------------------------------

function readSenses(raw, s, add) {
    if (raw === undefined) return;
    if (!isPlainObject(raw)) { add('error', 'senses', '"senses" should be { "emitterTypes": { ... } }.'); return; }
    checkKeys(raw, ['emitterTypes', 'note'], 'senses', add, 'a senses');
    if (raw.emitterTypes === undefined) return;
    if (!isPlainObject(raw.emitterTypes)) { add('error', 'senses.emitterTypes', '"emitterTypes" maps each extra emitter type to the sense that notices it, like { "chill": "touch" }.'); return; }
    for (const [id, sense] of Object.entries(raw.emitterTypes)) {
        const w = `senses.emitterTypes.${id}`;
        if (!ID_RE.test(id)) { add('error', w, 'An emitter type id is lowercase letters, digits and dashes.'); continue; }
        if (CORE_EMITTER_TYPES.includes(id)) { add('warn', w, `"${id}" is a core emitter type already, so it needs no entry.`); continue; }
        if (typeof sense !== 'string' || !sense.trim()) { add('error', w, 'Say which sense notices it, for example "touch".'); continue; }
        s.senses.emitterTypes[id] = sense.trim();
    }
}

// ---- plot (PL-1, PL-2, PL-10, PL-12, PL-15) --------------------------------------------------------

const OUTCOME_KEYS = ['regionControl', 'stance', 'reveal', 'wake', 'status', 'advance'];

function readNeeds(n, where, add) {
    if (n === undefined || n === null) return null;
    if (!isPlainObject(n)) { add('error', where, '"needs" is a request, like { "characterKind": "student", "count": 1 }, or { "character": "<profile id>" }.'); return null; }
    if (n.character !== undefined) {
        if (typeof n.character !== 'string' || !n.character.trim()) { add('error', where, '"character" names a character profile id.'); return null; }
        return { character: n.character.trim() };
    }
    if (typeof n.characterKind !== 'string') { add('error', where, 'A needed character is a request: "characterKind" (a character kind of the dice cast), and optionally "count", "requestGroup" and "specifics".'); return null; }
    const count = n.count === undefined ? 1 : n.count;
    if (!Number.isInteger(count) || count < 1) add('error', where, '"count" is a whole number, 1 or more.');
    return { characterKind: n.characterKind, count, requestGroup: typeof n.requestGroup === 'string' ? n.requestGroup.toLowerCase() : null, specifics: isPlainObject(n.specifics) ? Object.fromEntries(Object.entries(n.specifics).map(([k, v]) => [normalizeFieldName(k), String(v)])) : {} };
}

function readOutcomes(list, where, add) {
    const out = [];
    if (list === undefined) return out;
    if (!Array.isArray(list)) { add('error', where, '"outcomes" is a list of outcomes.'); return out; }
    list.forEach((o, i) => {
        const w = `${where}.outcomes[${i + 1}]`;
        const keys = isPlainObject(o) ? Object.keys(o).filter(k => k !== 'note') : [];
        if (keys.length !== 1 || !OUTCOME_KEYS.includes(keys[0])) { add('error', w, `An outcome does one thing: ${OUTCOME_KEYS.map(k => `"${k}"`).join(', ')}.`); return; }
        const k = keys[0];
        const v = o[k];
        const need = {
            regionControl: ['region', 'to'], stance: ['faction', 'to'], reveal: ['secret', 'to'], status: ['character', 'to'], advance: ['front', 'clock', 'by'],
        }[k];
        if (k === 'wake') {
            if (typeof v !== 'string') { add('error', w, '"wake" names a dormant front id.'); return; }
            out.push({ wake: v });
            return;
        }
        if (!isPlainObject(v) || need.some(x => v[x] === undefined)) { add('error', w, `"${k}" needs ${need.map(x => `"${x}"`).join(', ')}.`); return; }
        if (k === 'stance' && !STANCES.includes(v.to)) add('error', w, `A stance outcome sets "to" one of: ${STANCES.join(', ')}.`);
        if (k === 'advance' && (!Number.isInteger(v.by) || v.by === 0)) add('error', w, '"by" is a whole number of clock segments (negative to set it back).');
        out.push({ [k]: { ...v } });
    });
    return out;
}

function readClock(c, where, add) {
    if (!isPlainObject(c)) { add('error', where, 'A clock is { "segments": n, "advances": { "every": "2 days" } }.'); return null; }
    checkKeys(c, ['segments', 'advances', 'note'], where, add, 'a clock');
    const clock = { segments: null, every: null };
    if (!Number.isInteger(c.segments) || c.segments < 2 || c.segments > 24) add('error', where, '"segments" is a whole number from 2 to 24.');
    else clock.segments = c.segments;
    if (c.advances !== undefined && c.advances !== null) {
        const d = isPlainObject(c.advances) ? parseDuration(c.advances.every) : null;
        if (d === null || Array.isArray(d)) add('error', where, '"advances" is { "every": "2 days" } (one segment per that much in-world time), or null for a clock only beat outcomes advance.');
        else clock.every = d;
    }
    return clock;
}

function readBeats(list, where, add, clockIds) {
    const out = [];
    if (list === undefined) return out;
    if (!Array.isArray(list)) { add('error', where, '"beats" is a list of beats.'); return out; }
    list.forEach((b, i) => {
        const w = `${where}.beats[${i + 1}]`;
        if (!isPlainObject(b)) { add('error', w, 'A beat is { "clock", "at", "headline", "urgent", "needs", "outcomes" }.'); return; }
        checkKeys(b, ['id', 'clock', 'at', 'headline', 'urgent', 'needs', 'outcomes', 'note'], w, add, 'a beat');
        const beat = { id: typeof b.id === 'string' ? b.id : null, clock: null, at: null, headline: '', urgent: b.urgent === true, needs: null, outcomes: [] };
        if (!clockIds.includes(b.clock)) add('error', w, `"clock" names one of this front's clocks (${clockIds.join(', ') || 'none defined'}).`);
        else beat.clock = b.clock;
        if (!Number.isInteger(b.at) || b.at < 1) add('error', w, '"at" is the clock segment the beat fires at, 1 or more.');
        else beat.at = b.at;
        if (typeof b.headline !== 'string' || !b.headline.trim()) add('error', w, 'A beat needs a "headline": what happens, one sentence of 15 words or fewer.');
        else { beat.headline = b.headline.trim(); checkFreeText(beat.headline, w, add, 'headline'); }
        if (b.urgent !== undefined && typeof b.urgent !== 'boolean') add('error', w, '"urgent" is true or false.');
        beat.needs = readNeeds(b.needs, `${w}.needs`, add);
        beat.outcomes = readOutcomes(b.outcomes, w, add);
        out.push(beat);
    });
    return out;
}

function readTrigger(t, where, add) {
    if (!isPlainObject(t)) { add('error', where, 'A trigger is one condition, or { "all": [...] } / { "any": [...] } of conditions.'); return null; }
    if (t.all !== undefined || t.any !== undefined) {
        const op = t.all !== undefined ? 'all' : 'any';
        if (!Array.isArray(t[op]) || !t[op].length) { add('error', where, `"${op}" is a list of conditions.`); return null; }
        const parts = t[op].map((x, i) => readTrigger(x, `${where}.${op}[${i + 1}]`, add)).filter(Boolean);
        return { [op]: parts };
    }
    const forms = {
        known: ['known', 'by'], stage: ['stage', 'of', 'toward'], controller: ['region', 'controller'], date: ['date'], frontBeat: ['front', 'clock', 'at'],
    };
    if (t.known !== undefined) return need(t, forms.known) ? { known: t.known, by: t.by } : bad();
    if (t.stage !== undefined) return need(t, forms.stage) ? { stage: t.stage, of: t.of, toward: t.toward } : bad();
    if (t.region !== undefined) return need(t, forms.controller) ? { region: t.region, controller: t.controller } : bad();
    if (t.date !== undefined) return typeof t.date === 'string' ? { date: t.date } : bad();
    if (t.front !== undefined) return need(t, forms.frontBeat) && Number.isInteger(t.at) ? { front: t.front, clock: t.clock, at: t.at } : bad();
    return bad();
    function need(o, ks) { return ks.every(k => o[k] !== undefined && o[k] !== null && o[k] !== ''); }
    function bad() {
        add('error', where, 'A trigger condition is one of: { "known": "<secret id>", "by": "<character id>" }, { "stage": "<stage>", "of": "<character id>", "toward": "<character id>" }, { "region": "<region id>", "controller": "<faction id, contested or none>" }, { "date": "September 30, 2024" } (on or after), or { "front": "<front id>", "clock": "<clock id>", "at": n }.');
        return null;
    }
}

function readPlot(raw, s, add) {
    if (raw === undefined) return;
    if (!isPlainObject(raw)) { add('error', 'plot', '"plot" should be an object with "fronts", "clockTemplates", "hookTables" and "encounterTables".'); return; }
    checkKeys(raw, ['fronts', 'clockTemplates', 'hookTables', 'encounterTables', 'note'], 'plot', add, 'a plot');
    for (const [id, def, where] of idSection(raw.fronts, 'plot.fronts', add, 'fronts')) {
        checkKeys(def, ['name', 'factions', 'status', 'wants', 'limits', 'trigger', 'clocks', 'beats', 'note'], where, add, 'a front');
        const f = { id, name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id, factions: words(def.factions), status: 'active', wants: '', limits: '', trigger: null, clocks: {}, beats: [] };
        if (def.status !== undefined && !['active', 'dormant'].includes(def.status)) add('error', where, '"status" is "active" or "dormant".');
        else if (def.status) f.status = def.status;
        if (typeof def.wants === 'string') f.wants = def.wants.trim();
        if (typeof def.limits === 'string') f.limits = def.limits.trim();
        if (!f.wants) add('warn', where, 'Say what this front\'s side "wants", so the 4d plan can drive it.');
        if (f.status === 'dormant') {
            if (def.trigger === undefined) add('error', where, 'A dormant front needs a "trigger": what wakes it.');
            else f.trigger = readTrigger(def.trigger, `${where}.trigger`, add);
        } else if (def.trigger !== undefined) add('warn', where, 'Only a dormant front has a "trigger", so it is ignored.');
        if (!isPlainObject(def.clocks) || !Object.keys(def.clocks).length) add('error', where, 'A front needs "clocks": at least one, keyed by id.');
        else for (const [cid, c] of Object.entries(def.clocks)) {
            const clock = readClock(c, `${where}.clocks.${cid}`, add);
            if (clock) f.clocks[cid] = clock;
        }
        f.beats = readBeats(def.beats, where, add, Object.keys(f.clocks));
        for (const b of f.beats) if (b.clock && b.at && f.clocks[b.clock]?.segments && b.at > f.clocks[b.clock].segments) add('error', where, `A beat at ${b.at} can never fire: the clock "${b.clock}" has ${f.clocks[b.clock].segments} segments.`);
        s.plot.fronts[id] = f;
    }
    for (const [id, def, where] of idSection(raw.clockTemplates, 'plot.clockTemplates', add, 'clock templates')) {
        checkKeys(def, ['name', 'segments', 'advances', 'beats', 'note'], where, add, 'a clock template');
        const clock = readClock({ segments: def.segments, advances: def.advances }, where, add);
        const t = { id, name: typeof def.name === 'string' && def.name.trim() ? def.name.trim() : id, segments: clock?.segments ?? null, every: clock?.every ?? null, beats: [] };
        t.beats = readBeats((def.beats ?? []).map(b => (isPlainObject(b) ? { clock: 'main', ...b } : b)), where, add, ['main']);
        s.plot.clockTemplates[id] = t;
    }
    for (const [id, def, where] of idSection(raw.hookTables, 'plot.hookTables', add, 'hook tables')) {
        checkKeys(def, ['regions', 'when', 'hooks', 'note'], where, add, 'a hook table');
        const t = { id, regions: words(def.regions), when: words(def.when).map(x => x.toLowerCase()), hooks: [] };
        if (!Array.isArray(def.hooks) || !def.hooks.length) add('error', where, 'A hook table needs "hooks": a list of headlines.');
        else def.hooks.forEach((h, i) => {
            if (typeof h !== 'string' || !h.trim()) { add('error', `${where}.hooks[${i + 1}]`, 'A hook is a headline: one sentence of 15 words or fewer.'); return; }
            checkFreeText(h, `${where}.hooks[${i + 1}]`, add, 'hook');
            t.hooks.push(h.trim());
        });
        s.plot.hookTables[id] = t;
    }
    for (const [id, def, where] of idSection(raw.encounterTables, 'plot.encounterTables', add, 'encounter tables')) {
        checkKeys(def, ['regions', 'when', 'entries', 'note'], where, add, 'an encounter table');
        const t = { id, regions: words(def.regions), when: words(def.when).map(x => x.toLowerCase()), entries: [] };
        if (!Array.isArray(def.entries) || !def.entries.length) add('error', where, 'An encounter table needs "entries".');
        else def.entries.forEach((e, i) => {
            const w = `${where}.entries[${i + 1}]`;
            if (!isPlainObject(e) || typeof e.weight !== 'number' || !(e.weight > 0)) { add('error', w, 'Each entry needs a "weight" above 0 and either "encounterGroupKind" or "faction" with "what".'); return; }
            if (typeof e.encounterGroupKind === 'string') t.entries.push({ weight: e.weight, encounterGroupKind: e.encounterGroupKind });
            else if (typeof e.faction === 'string' && typeof e.what === 'string' && e.what.trim()) t.entries.push({ weight: e.weight, faction: e.faction, what: e.what.trim() });
            else add('error', w, 'Each entry is { "weight", "encounterGroupKind" } or { "weight", "faction", "what" }.');
        });
        s.plot.encounterTables[id] = t;
    }
}

// ---- editions (F-24b) --------------------------------------------------------------------------

function readEditionLists(raw, s, add) {
    if (raw.renamedFrom !== undefined) {
        if (!isPlainObject(raw.renamedFrom)) add('error', 'renamedFrom', '"renamedFrom" maps sections to { "<new id>": "<old id>" or ["<old id>", ...] }.');
        else for (const [section, map] of Object.entries(raw.renamedFrom)) {
            if (!ID_SECTIONS[section]) { add('error', `renamedFrom.${section}`, `"${section}" isn't a section with ids. Use one of: ${Object.keys(ID_SECTIONS).join(', ')}.`); continue; }
            if (!isPlainObject(map)) { add('error', `renamedFrom.${section}`, 'Map each new id to its old id (or a list of old ids).'); continue; }
            const out = {};
            for (const [newId, old] of Object.entries(map)) {
                const olds = Array.isArray(old) ? old : [old];
                for (const o of olds) {
                    if (typeof o !== 'string' || !o) { add('error', `renamedFrom.${section}.${newId}`, 'An old id is text.'); continue; }
                    if (out[o]) add('error', `renamedFrom.${section}`, `"${o}" is renamed twice (to "${out[o]}" and "${newId}").`);
                    out[o] = newId;
                }
            }
            s.renamedFrom[section] = out;
        }
    }
    if (raw.removed !== undefined) {
        if (!isPlainObject(raw.removed)) add('error', 'removed', '"removed" maps sections to lists of removed ids, like { "factions": ["old-guard"] }.');
        else for (const [section, list] of Object.entries(raw.removed)) {
            if (!ID_SECTIONS[section]) { add('error', `removed.${section}`, `"${section}" isn't a section with ids. Use one of: ${Object.keys(ID_SECTIONS).join(', ')}.`); continue; }
            if (!Array.isArray(list)) { add('error', `removed.${section}`, 'List the removed ids.'); continue; }
            s.removed[section] = words(list);
        }
    }
}

// ---- cross-references inside the setting file ---------------------------------------------------

function crossCheck(s, add) {
    const times = new Set(Object.keys(s.rules.timesOfDay));
    const factionOk = id => Object.hasOwn(s.factions, id);
    const regionOk = id => Object.hasOwn(s.regions, id);
    const secretOk = id => Object.hasOwn(s.secrets, id);
    const kindOk = id => Object.hasOwn(s.spaceKinds, id);
    const accOk = id => Object.hasOwn(s.rules.accommodations, id);

    for (const a of s.rules.defaultAccommodations) if (!accOk(a)) add('error', 'rules.defaultAccommodations', `"${a}" isn't an accommodation in rules.accommodations.`);
    for (const k of Object.values(s.spaceKinds)) {
        const where = `spaceKinds.${k.id}`;
        if (k.defaultSizeClass && !s.rules.sizeClasses[k.defaultSizeClass]) add('error', where, `"defaultSizeClass" "${k.defaultSizeClass}" isn't a size class (${Object.keys(s.rules.sizeClasses).join(', ')}).`);
        for (const a of k.core.accommodations) if (!accOk(a)) add('error', where, `The accommodation "${a}" isn't in rules.accommodations.`);
        for (const a of [...k.core.accommodations, ...s.rules.defaultAccommodations]) {
            const acc = s.rules.accommodations[a];
            if (acc?.effect === 'multiply load' && acc.surface && !k.core.surfaces.some(x => x.name === acc.surface)) add('warn', where, `The accommodation "${a}" multiplies the "${acc.surface}" load limit, but this space kind has no surface called "${acc.surface}".`);
        }
        for (const d of k.derive) if (d.target === 'loadLimit' && !k.core.surfaces.some(x => x.name === d.surface)) add('error', where, `A derivation changes the "${d.surface}" load limit, but this space kind has no surface called "${d.surface}".`);
        // F-20: every core input is present or defaulted.
        if (k.defaulted.length) add('info', where, `Defaulted core inputs: ${k.defaulted.join('; ')}.`);
    }
    // Match words: one word naming two space kinds gives a Location two readings (SP-3a, SP-4).
    const owner = new Map();
    for (const k of Object.values(s.spaceKinds)) for (const w of new Set([k.name.toLowerCase(), ...k.matchWords])) {
        if (owner.has(w) && owner.get(w) !== k.id) add('error', `spaceKinds.${k.id}`, `The match word "${w}" also names the space kind "${owner.get(w)}". Each match word must name one space kind.`);
        else owner.set(w, k.id);
    }
    if (s.defaultRegion && !regionOk(s.defaultRegion)) add('error', 'defaultRegion', `"${s.defaultRegion}" isn't a region in "regions".`);
    const names = new Map();
    for (const r of Object.values(s.regions)) {
        const where = `regions.${r.id}`;
        if (r.controller !== 'none' && r.controller !== 'contested' && !factionOk(r.controller)) add('error', where, `"controller" "${r.controller}" isn't a faction, "contested" or "none".`);
        for (const f of r.contestedBy) if (!factionOk(f)) add('error', where, `"contestedBy" names "${f}", which isn't a faction.`);
        if (r.hidden && !secretOk(r.hidden)) add('error', where, `"hidden" names the secret "${r.hidden}", which isn't in "secrets".`);
        for (const [t, e] of Object.entries(r.times)) {
            if (!times.has(t)) add('error', `${where}.times`, `"${t}" isn't a time of day (${[...times].join(', ')}).`);
            if (e.favors && !factionOk(e.favors)) add('error', `${where}.times.${t}`, `"favors" names "${e.favors}", which isn't a faction.`);
        }
        if (Object.keys(r.times).length && Object.keys(r.times).length < times.size) add('warn', where, `"times" leaves out ${[...times].filter(t => !r.times[t]).join(', ')}; at those times the region has no danger or activity line.`);
        for (const m of r.movesThrough) {
            if (m.faction && !factionOk(m.faction)) add('error', `${where}.movesThrough`, `"${m.faction}" isn't a faction.`);
            for (const t of m.when) if (!times.has(t)) add('error', `${where}.movesThrough`, `"${t}" isn't a time of day.`);
        }
        if (r.outdoorKind && !kindOk(r.outdoorKind)) add('error', where, `"outdoorKind" "${r.outdoorKind}" isn't a space kind.`);
        else if (r.outdoorKind && !s.spaceKinds[r.outdoorKind].outdoor) add('warn', where, `"outdoorKind" "${r.outdoorKind}" isn't an outdoor space kind.`);
        // Region names, aliases and districts are matched against HUD Locations (SP-3a): one word, one region.
        for (const n of [r.name, ...r.aliases, ...r.districts].map(x => x.toLowerCase()).filter(Boolean)) {
            if (names.has(n) && names.get(n) !== r.id) add('error', where, `"${n}" also names the region "${names.get(n)}". Each region name, alias and district must name one region.`);
            else names.set(n, r.id);
        }
    }
    for (const f of Object.values(s.factions)) {
        const where = `factions.${f.id}`;
        for (const r of f.territory) if (!regionOk(r)) add('error', where, `"territory" names "${r}", which isn't a region.`);
        for (const t of Object.keys(f.times)) if (!times.has(t)) add('error', `${where}.times`, `"${t}" isn't a time of day.`);
        for (const o of Object.keys(f.attitudes)) if (!factionOk(o)) add('error', `${where}.attitudes`, `"${o}" isn't a faction.`);
        if (f.hidden && !secretOk(f.hidden)) add('error', where, `"hidden" names the secret "${f.hidden}", which isn't in "secrets".`);
    }
    for (const fid of Object.keys(s.reputation.towardPlayer)) if (!factionOk(fid)) add('error', 'reputation.towardPlayer', `"${fid}" isn't a faction.`);
    for (const sec of Object.values(s.secrets)) {
        for (const k of sec.knownBy) if (k.startsWith('faction:') && !factionOk(k.slice(8))) add('error', `secrets.${sec.id}`, `"knownBy" names "${k}", and "${k.slice(8)}" isn't a faction.`);
        for (const h of sec.hides) {
            const [type, id] = h.split(':');
            if (type === 'faction' && !factionOk(id)) add('error', `secrets.${sec.id}`, `"hides" names the faction "${id}", which isn't in "factions".`);
            if (type === 'region' && !regionOk(id)) add('error', `secrets.${sec.id}`, `"hides" names the region "${id}", which isn't in "regions".`);
        }
    }
    for (const c of Object.values(s.conditions)) if (!c.playerControlled && !Object.keys(c.rise).length && !Object.keys(c.events).length) add('warn', `conditions.${c.id}`, 'Nothing raises this condition: give it "rise" rates or "events".');
    for (const f of Object.values(s.plot.fronts)) {
        const where = `plot.fronts.${f.id}`;
        for (const x of f.factions) if (!factionOk(x)) add('error', where, `"factions" names "${x}", which isn't a faction.`);
        for (const b of f.beats) for (const o of b.outcomes) checkOutcome(o, where);
        if (f.trigger) checkTrigger(f.trigger, `${where}.trigger`);
    }
    for (const t of Object.values(s.plot.clockTemplates)) for (const b of t.beats) for (const o of b.outcomes) checkOutcome(o, `plot.clockTemplates.${t.id}`);
    for (const t of [...Object.values(s.plot.hookTables), ...Object.values(s.plot.encounterTables)]) {
        const where = `plot.${s.plot.hookTables[t.id] === t ? 'hookTables' : 'encounterTables'}.${t.id}`;
        for (const r of t.regions) if (!regionOk(r)) add('error', where, `"regions" names "${r}", which isn't a region.`);
        for (const w of t.when) if (!times.has(w)) add('error', where, `"when" names "${w}", which isn't a time of day.`);
        for (const e of t.entries ?? []) if (e.faction && !factionOk(e.faction)) add('error', where, `"${e.faction}" isn't a faction.`);
    }
    // Renames and removals point at ids this edition has, and never at ones it doesn't (F-24b).
    for (const [section, map] of Object.entries(s.renamedFrom)) {
        const ids = ID_SECTIONS[section](s);
        for (const [old, now] of Object.entries(map)) {
            if (!Object.hasOwn(ids, now)) add('error', `renamedFrom.${section}`, `"${old}" is renamed to "${now}", but there is no "${now}" in ${section}.`);
            if (Object.hasOwn(ids, old)) add('error', `renamedFrom.${section}`, `"${old}" is listed as renamed, but it is still in ${section}.`);
        }
    }
    for (const [section, list] of Object.entries(s.removed)) {
        const ids = ID_SECTIONS[section](s);
        for (const id of list) if (Object.hasOwn(ids, id)) add('error', `removed.${section}`, `"${id}" is listed as removed, but it is still in ${section}.`);
    }

    function checkOutcome(o, where) {
        if (o.regionControl) {
            if (!regionOk(o.regionControl.region)) add('error', where, `An outcome names the region "${o.regionControl.region}", which isn't a region.`);
            const to = o.regionControl.to;
            if (to !== 'none' && to !== 'contested' && !factionOk(to)) add('error', where, `An outcome hands a region to "${to}", which isn't a faction, "contested" or "none".`);
        }
        if (o.stance && !factionOk(o.stance.faction)) add('error', where, `An outcome names the faction "${o.stance.faction}", which isn't a faction.`);
        if (o.reveal && !secretOk(o.reveal.secret)) add('error', where, `An outcome reveals "${o.reveal.secret}", which isn't a secret.`);
        if (o.wake) {
            const f = s.plot.fronts[o.wake];
            if (!f) add('error', where, `An outcome wakes "${o.wake}", which isn't a front.`);
            else if (f.status !== 'dormant') add('warn', where, `An outcome wakes "${o.wake}", which is already active.`);
        }
        if (o.status) {
            const statuses = [...CORE_STATUSES, ...Object.keys(s.rules.statuses)];
            if (!statuses.includes(o.status.to)) add('error', where, `A status outcome sets "${o.status.to}", which isn't a status (${statuses.join(', ')}).`);
        }
        if (o.advance) {
            const f = s.plot.fronts[o.advance.front];
            if (!f) add('error', where, `An outcome advances "${o.advance.front}", which isn't a front.`);
            else if (!f.clocks[o.advance.clock]) add('error', where, `An outcome advances the clock "${o.advance.clock}", which the front "${o.advance.front}" doesn't have.`);
        }
    }
    function checkTrigger(t, where) {
        if (t.all || t.any) { for (const x of t.all ?? t.any) checkTrigger(x, where); return; }
        if (t.known !== undefined && !secretOk(t.known)) add('error', where, `The trigger names the secret "${t.known}", which isn't a secret.`);
        if (t.region !== undefined) {
            if (!regionOk(t.region)) add('error', where, `The trigger names the region "${t.region}", which isn't a region.`);
            if (t.controller !== 'none' && t.controller !== 'contested' && !factionOk(t.controller)) add('error', where, `The trigger names the controller "${t.controller}", which isn't a faction, "contested" or "none".`);
        }
        if (t.date !== undefined && s.rules.calendar && !parseDate(s.rules.calendar, t.date)) add('error', where, `"${t.date}" isn't a date of this setting's calendar. Write it like "September 30, 2024".`);
        if (t.front !== undefined) {
            const f = s.plot.fronts[t.front];
            if (!f) add('error', where, `The trigger names the front "${t.front}", which isn't a front.`);
            else if (!f.clocks[t.clock]) add('error', where, `The trigger names the clock "${t.clock}", which the front "${t.front}" doesn't have.`);
        }
        if (t.stage !== undefined && !Object.values(s.relationships.ladders).some(l => l.stages.some(st => st.stage === t.stage))) add('warn', where, `The stage "${t.stage}" isn't a stage of any ladder here; it can still be a stage a profile writes itself.`);
    }
}

/** Counts for the panel and the validator. */
export function countSetting(s) {
    return {
        spaceKinds: Object.keys(s.spaceKinds).length,
        sizeClasses: Object.keys(s.rules.sizeClasses).length,
        accommodations: Object.keys(s.rules.accommodations).length,
        wornDisplays: Object.keys(s.rules.wornDisplays).length,
        regions: Object.keys(s.regions).length,
        factions: Object.keys(s.factions).length,
        secrets: Object.keys(s.secrets).length,
        conditions: Object.keys(s.conditions).length,
        ladders: Object.keys(s.relationships.ladders).length,
        slotTracks: s.relationships.slotTracks.length,
        fronts: Object.keys(s.plot.fronts).length,
        bodyPlans: Object.keys(s.bodyPlans).length,
    };
}

/** Every time of day of a setting, for messages. */
export function timesOfDayList(s) {
    return Object.keys(s?.rules?.timesOfDay ?? DEFAULT_TIMES_OF_DAY);
}
