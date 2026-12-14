// Injection line formats: REQUIREMENTS.md section 7.3, defined once (I-4). Every line Story Engine
// injects is rendered here from structured slots, so each kind of line has one fixed shape and one
// reading (I-1 to I-3). Modules hand the core structured lines; they never write line text.
//
// A structured line: { format: 'LF-4', slots: {...}, names: [character ids], changedAt: message index }
//   LF-1  slots { weekday, date, time, timeOfDay, season, weather, temperature }
//   LF-2  slots { space, names: [name, ...] }   the player's character's name first
//   LF-3  slots { name, status, place }
//   LF-4  slots { name, kind, pairs: [[label, value], ...] }
//   LF-5  slots { name, pairs }
//   LF-6  slots { name, pairs }
// test/lines.test.js checks this table against docs/REQUIREMENTS.md 7.3 word for word.

/** The fact block's first line (I-11a). */
export const FACT_BLOCK_HEADER = 'Story state, true now; overrides older card and lorebook descriptions. Do not repeat these lines.';
/** The instruction block's first line (I-11b, Phase 4d). */
export const INSTRUCTION_BLOCK_HEADER = 'For this reply only:';

/**
 * Every line format of 7.3: its tag, the exact format, priority and worst-case tokens as written there.
 * `built` marks the formats Story Engine renders now; the others are listed so their tags are known
 * (a reply that starts with any of them is not read as a HUD, C-R14).
 */
export const LINE_FORMATS = Object.freeze({
    'LF-1': { tag: '[Time]', priority: 1000, worstCase: '40', built: true, format: '[Time] It is <weekday> <date>, <time> (<time of day>, <season>). Weather: <weather>, <temperature> °F.' },
    'LF-2': { tag: '[Present]', priority: 950, worstCase: '13 + 9n', built: true, format: '[Present] In <Space>: <player\'s character>, <Name>, <Name>.' },
    'LF-3': { tag: '[Absent]', priority: 750, worstCase: '28', built: true, format: '[Absent] <Name> is <status>; whereabouts: <place>.' },
    'LF-4': { tag: '[New character]', priority: 800, worstCase: '18 + 35p', built: true, format: '[New character] <Name> (<character kind or encounter group kind>): <label>: <value>; <label>: <value>.' },
    'LF-5': { tag: '[New character details]', priority: 400, worstCase: '15 + 35p', built: true, format: '[New character details] <Name>: <label>: <value>; <label>: <value>.' },
    'LF-6': { tag: '[Promoted]', priority: 800, worstCase: '19 + 35p', built: true, format: '[Promoted] <Name> is now a recurring character: <label>: <value>; <label>: <value>.' },
    'LF-7': { tag: '[Space]', priority: 650, worstCase: '28 + 35p', format: '[Space] <Space> (<space kind>, <Region>): <label>: <value>; <label>: <value>.' },
    'LF-8': { tag: '[Continuity]', priority: 300, worstCase: '34', format: '[Continuity] <one sentence of 15 words or fewer naming its characters>.' },
    'LF-9': { tag: '[Profile]', priority: 450, worstCase: '13 + 35p', format: '[Profile] <Name>: <label>: <value>; <label>: <value>.' },
    'LF-10': { tag: '[Condition]', priority: 420, worstCase: '22', format: '[Condition] <Name> is <level label>.' },
    'LF-11a': { tag: '[Item]', priority: 350, worstCase: '42', format: '[Item] <Item> (owned by <Name>) is held by <Name>; condition: <item condition>.' },
    'LF-11b': { tag: '[Item]', priority: 350, worstCase: '42', format: '[Item] <Item> (owned by <Name>) is set down at <place>; condition: <item condition>.' },
    'LF-11c': { tag: '[Item]', priority: 350, worstCase: '27', format: '[Item] <Item> (owned by <Name>) is lost.' },
    'LF-11d': { tag: '[Item]', priority: 350, worstCase: '27', format: '[Item] <Item> (owned by <Name>) is destroyed.' },
    'LF-12a': { tag: '[Secret]', priority: 500, worstCase: '36 + 9n', format: '[Secret] <Name>, <Name> and <Name> know: <secret text>.' },
    'LF-12b': { tag: '[Secret]', priority: 500, worstCase: '49 + 9n', format: '[Secret] <player\'s character> knows: <secret text>. <Name>, <Name> do not know it.' },
    'LF-13a': { tag: '[Scene]', priority: 600, worstCase: '24', format: '[Scene] <Name> cannot fit through <opening>.' },
    'LF-13b': { tag: '[Scene]', priority: 600, worstCase: '32', format: '[Scene] <Name>\'s eyes are level with <Name>\'s <body area>.' },
    'LF-13c': { tag: '[Scene]', priority: 600, worstCase: '24', format: '[Scene] The <surface> cannot hold <Name>.' },
    'LF-14': { tag: '[Relationship]', priority: 550, worstCase: '87 + 7 per slot track', format: '[Relationship] <Name>\'s feelings toward <Name>: affection <label>, trust <label>, respect <label>; stage: <stage>. Last change: <reason>.' },
    'LF-15': { tag: '[Bond]', priority: 540, worstCase: '82', format: '[Bond] <Name> about <Name>: <defining moment>.' },
    'LF-16a': { tag: '[Region]', priority: 700, worstCase: '65', format: '[Region] <Region>: controlled by <Faction>; danger <n> of 5; <time of day>: <activity>.' },
    'LF-16b': { tag: '[Region]', priority: 700, worstCase: '75', format: '[Region] <Region>: contested by <Faction> and <Faction>; danger <n> of 5; <time of day>: <activity>.' },
    'LF-16c': { tag: '[Region]', priority: 700, worstCase: '57', format: '[Region] <Region>: no controller; danger <n> of 5; <time of day>: <activity>.' },
    'LF-17a': { tag: '[Recognition]', priority: 850, worstCase: '32', format: '[Recognition] <Name or encounter group> recognizes <player\'s character> as <identity>.' },
    'LF-17b': { tag: '[Recognition]', priority: 850, worstCase: '25', format: '[Recognition] <Name or encounter group> does not recognize <player\'s character>.' },
    'LF-18a': { tag: '[Instruction]', priority: 900, worstCase: '48', format: '[Instruction] In this reply, <Name> brings up <open thread line>.' },
    'LF-18b': { tag: '[Instruction]', priority: 900, worstCase: '40', format: '[Instruction] In this reply, show this: <beat headline>.' },
    'LF-18c': { tag: '[Instruction]', priority: 900, worstCase: '40', format: '[Instruction] In this reply, show this: <hook headline>.' },
    'LF-18d': { tag: '[Instruction]', priority: 900, worstCase: '30', format: '[Instruction] In this reply, <Name or encounter group> arrives in <Space>.' },
});

/** Every tag a line of 7.3 can start with. */
export const LINE_TAGS = Object.freeze([...new Set(Object.values(LINE_FORMATS).map(f => f.tag))]);

/** Whether a line of text is an injection line (any 7.3 tag) or a block header (C-R14). */
export function isInjectionLine(text) {
    const t = String(text ?? '').trim();
    if (!t) return false;
    if (t.startsWith(FACT_BLOCK_HEADER.slice(0, 'Story state, true now'.length)) || t.startsWith(INSTRUCTION_BLOCK_HEADER)) return true;
    return LINE_TAGS.some(tag => t.startsWith(`${tag} `) || t === tag);
}

/** Worst-case tokens of a line (7.3): p = label-value pairs, n = names in a list. */
export function worstCaseTokens(id, { p = 0, n = 0, slotTracks = 0 } = {}) {
    const w = LINE_FORMATS[id].worstCase;
    const m = w.match(/^(\d+)(?: \+ (\d+)(p|n| per slot track))?$/);
    if (!m) throw new Error(`${id}: unreadable worst case "${w}"`);
    const k = Number(m[2] ?? 0);
    const times = m[3] === 'p' ? p : m[3] === 'n' ? n : m[3] ? slotTracks : 0;
    return Number(m[1]) + k * times;
}

/** Slot limits in tokens (I-13). */
export const SLOT_LIMITS = Object.freeze({ name: 8, label: 4, value: 30, freeText: 30 });

/** Which limit each slot of a built format has (I-13). Pairs: label and value. */
export const SLOT_KINDS = Object.freeze({
    'LF-1': { weekday: 'label', date: 'value', time: 'value', timeOfDay: 'label', season: 'label', weather: 'value', temperature: 'value' },
    'LF-2': { space: 'name', names: 'name' },
    'LF-3': { name: 'name', status: 'label', place: 'freeText' },
    'LF-4': { name: 'name', kind: 'label' },
    'LF-5': { name: 'name' },
    'LF-6': { name: 'name' },
});

/** Slots code writes in a fixed shape, which I-12c leaves alone ("8:05 AM"). */
export const CODE_SLOTS = Object.freeze({ 'LF-1': ['time'] });

/** I-12c: ";" and ":" inside a value become ","; whitespace is collapsed. */
export function cleanValue(v) {
    return String(v ?? '').replace(/[;:]/g, ',').replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim();
}

const PAIRS = (pairs) => pairs.map(([l, v]) => `${l}: ${v}`).join('; ');

/** Render one structured line (slots already cleaned and checked). Returns the text. */
export function renderLine(line) {
    const s = line.slots;
    switch (line.format) {
        case 'LF-1': return `[Time] It is ${s.weekday} ${s.date}, ${s.time} (${s.timeOfDay}, ${s.season}). Weather: ${s.weather}, ${s.temperature} °F.`;
        case 'LF-2': return `[Present] In ${s.space}: ${s.names.join(', ')}.`;
        case 'LF-3': return `[Absent] ${s.name} is ${s.status}; whereabouts: ${s.place}.`;
        case 'LF-4': return `[New character] ${s.name} (${s.kind}): ${PAIRS(s.pairs)}.`;
        case 'LF-5': return `[New character details] ${s.name}: ${PAIRS(s.pairs)}.`;
        case 'LF-6': return `[Promoted] ${s.name} is now a recurring character: ${PAIRS(s.pairs)}.`;
        default: throw new Error(`Line format ${line.format} is not built.`);
    }
}

/** Render a line whose slots are not cleaned yet (the panel's roll preview). */
export function renderCleaned(line) {
    const slots = {};
    for (const [k, v] of Object.entries(line.slots)) {
        slots[k] = k === 'pairs' ? v.map(([l, x]) => [cleanValue(l), cleanValue(x)])
            : Array.isArray(v) ? v.map(cleanValue)
                : (CODE_SLOTS[line.format]?.includes(k) ? String(v) : cleanValue(v));
    }
    return renderLine({ ...line, slots });
}

const PAIR_RE = '[^:;]+: [^:;]+';
const PAIRS_RE = `(${PAIR_RE}(?:; ${PAIR_RE})*)`;
/** The pattern each built format's rendered line must match (I-7). */
export const LINE_PATTERNS = Object.freeze({
    'LF-1': /^\[Time\] It is ([^,:;()]+?) ([^,:;()]+), (\d{1,2}:\d{2} [AP]M) \(([^,:;()]+), ([^,:;()]+)\)\. Weather: ([^:;]+), (-?\d+(?:\.\d+)?) °F\.$/,
    'LF-2': /^\[Present\] In ([^:;]+): ([^:;,]+(?:, [^:;,]+)*)\.$/,
    'LF-3': /^\[Absent\] ([^:;()]+?) is ([^:;,()]+); whereabouts: ([^:;]+)\.$/,
    'LF-4': new RegExp(`^\\[New character\\] ([^:;()]+) \\(([^:;()]+)\\): ${PAIRS_RE}\\.$`),
    'LF-5': new RegExp(`^\\[New character details\\] ([^:;()]+): ${PAIRS_RE}\\.$`),
    'LF-6': new RegExp(`^\\[Promoted\\] ([^:;()]+) is now a recurring character: ${PAIRS_RE}\\.$`),
});

/** Read a rendered line back: { format, subject, pairs } or null. */
export function parseLine(text) {
    for (const [id, re] of Object.entries(LINE_PATTERNS)) {
        const m = String(text).match(re);
        if (!m) continue;
        if (id === 'LF-1') {
            return { format: id, subject: 'the in-world time', pairs: [['weekday', m[1]], ['date', m[2]], ['time', m[3]], ['time of day', m[4]], ['season', m[5]], ['weather', m[6]], ['temperature', m[7]]], names: [], values: [m[6]] };
        }
        if (id === 'LF-2') {
            const names = m[2].split(', ');
            return { format: id, subject: m[1], pairs: [], names: [m[1], ...names], values: [], n: names.length };
        }
        if (id === 'LF-3') {
            return { format: id, subject: m[1], pairs: [['status', m[2]], ['whereabouts', m[3]]], names: [m[1]], values: [m[3]] };
        }
        const name = m[1];
        const pairs = m[id === 'LF-4' ? 3 : 2].split('; ').map(x => { const i = x.indexOf(': '); return [x.slice(0, i), x.slice(i + 2)]; });
        if (id === 'LF-4') pairs.unshift(['character kind', m[2]]);
        return { format: id, subject: name, pairs, names: [name], values: pairs.map(p => p[1]) };
    }
    return null;
}

/** "8:05 AM" from minutes after midnight. */
export function clockTime(minute) {
    const h = Math.floor(minute / 60);
    const m = String(minute % 60).padStart(2, '0');
    return `${((h + 11) % 12) + 1}:${m} ${h < 12 ? 'AM' : 'PM'}`;
}
