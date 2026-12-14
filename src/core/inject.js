// Build the injection: the fact block (I-11a) of lines in the fixed formats of REQUIREMENTS.md 7.3,
// under a hard token cap (I-8). See docs/injection-lines.md.
//
// 1. collectLines: the core's [Time] line (LF-1) and every enabled module's structured lines.
// 2. prepareLines: clean the slots (I-12c), refuse pronouns and hedge words (I-12b), enforce the slot
//    limits (I-13), keep one value per subject and label (I-6), render each line (I-4).
// 3. assemble: sort (I-9a), add each line that fits under the cap with the block's first line, skip the
//    rest (I-8), and count the tokens per module (C-R11).

import { CODE_SLOTS, FACT_BLOCK_HEADER, LINE_FORMATS, SLOT_KINDS, SLOT_LIMITS, cleanValue, clockTime, renderLine, worstCaseTokens } from './lines.js';

export const CORE_PRIORITY = { hud: LINE_FORMATS['LF-1'].priority };

/** I-12b: the words a slot may not hold. */
export const PRONOUNS = ['he', 'she', 'they', 'him', 'her', 'them', 'his', 'hers', 'their'];
export const HEDGES = ['maybe', 'perhaps', 'probably', 'possibly', 'somewhat', 'seems', 'might'];
const BANNED = new RegExp(`\\b(${[...PRONOUNS, ...HEDGES].join('|')})\\b`, 'i');
const HEDGE_ONLY = new RegExp(`\\b(${HEDGES.join('|')})\\b`, 'i');
/** I-7, I-12b (2026-12-13): only a trait labeled "pronouns" may have the listed pronouns as its value. */
export const PRONOUNS_LABEL = 'pronouns';

/** The banned word a text holds (I-12b), or null. With `pronounsAllowed`, only hedge words count. */
export function bannedWord(text, { pronounsAllowed = false } = {}) {
    const m = String(text ?? '').match(pronounsAllowed ? HEDGE_ONLY : BANNED);
    return m ? m[1].toLowerCase() : null;
}

const lowerFirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);

/**
 * LF-1 from the in-world clock and the HUD. The weekday, season and time of day come from the
 * setting's calendar and times of day (P-7c): the HUD's own season and time of day field is never used.
 */
export function timeLine(state) {
    const now = state.clock?.now;
    const hud = state.hud;
    if (!now || !hud || !now.weekday) return null;
    const temperature = Number.isFinite(hud.temperatureF) ? hud.temperatureF : hud.lastTemperatureF;
    if (!hud.weather || !Number.isFinite(temperature)) return null;
    return {
        format: 'LF-1',
        module: 'core',
        names: [],
        changedAt: now.fromMessage,
        slots: {
            weekday: now.weekday,
            date: now.dateText,
            time: clockTime(now.minute),
            timeOfDay: now.timeOfDay,
            season: now.season,
            weather: lowerFirst(String(hud.weather).trim()),
            temperature: String(temperature),
        },
    };
}

/**
 * Collect the structured lines: the core's [Time] line and every enabled module's lines.
 * @returns {Array<{ format, slots, module, names, changedAt, order }>}
 */
export function collectLines({ state, registry, enabledIds, log = [], ctx = {} }) {
    const lines = [];
    let order = 0;
    const time = timeLine(state);
    if (time) lines.push({ ...time, order: order++ });
    else if (state.clock?.now && state.hud) log.push({ kind: 'inject', level: 'warn', at: null, text: 'No [Time] line: no HUD so far gave the temperature as a number in °F.' });
    for (const mod of registry.list()) {
        if (typeof mod.inject !== 'function') continue;
        if (!mod.core && !enabledIds.has(mod.id)) continue;
        let out = [];
        try {
            out = mod.inject(state, { ...ctx, registry, log }) ?? [];
        } catch (e) {
            log.push({ kind: 'inject', level: 'error', at: null, text: `${mod.name ?? mod.id} failed to produce its prompt lines: ${e.message}` });
            continue;
        }
        for (const l of out) {
            if (!l || !LINE_FORMATS[l.format]?.built || !l.slots) {
                // I-4: a module injects only the line formats of 7.3 that are built.
                log.push({ kind: 'inject', level: 'error', at: null, text: `${mod.name ?? mod.id} sent a line in no built line format (${l?.format ?? 'none'}); it was left out.` });
                continue;
            }
            lines.push({ ...l, module: l.module ?? mod.id, names: l.names ?? [], changedAt: l.changedAt ?? null, order: order++ });
        }
    }
    return lines;
}

const subjectOf = (line) => (line.format === 'LF-1' ? 'the in-world time' : line.format === 'LF-2' ? line.slots.space : line.slots.name);

/**
 * Clean, check and render every line. Returns the rendered lines and what was refused, with reasons.
 * @param {(s: string) => Promise<number>|number} countTokens  SillyTavern's tokenizer (I-8, I-13)
 */
export async function prepareLines(lines, countTokens) {
    const refused = [];
    const out = [];
    const refuse = (line, why, what = null) => refused.push({ format: line.format, module: line.module, subject: subjectOf(line) ?? null, what, why });
    for (const line of lines) {
        const kinds = SLOT_KINDS[line.format];
        const slots = {};
        let ok = true;
        for (const [k, v] of Object.entries(line.slots)) {
            if (k === 'pairs') continue;
            if (Array.isArray(v)) {
                // A list of names (LF-2): each name is checked on its own; a name that fails is left out of the
                // list. A name may not hold a comma, which separates the names.
                const list = [];
                for (const one of v) {
                    const text = cleanValue(one);
                    const bad = bannedWord(text);
                    if (!text) continue;
                    if (text.includes(',')) { refuse(line, `the name "${text}" holds a comma`, text); continue; }
                    if (bad) { refuse(line, `the name "${text}" holds "${bad}"`, text); continue; }
                    if (await countTokens(text) > SLOT_LIMITS[kinds[k] ?? 'name']) { refuse(line, `the name "${text}" is longer than ${SLOT_LIMITS[kinds[k] ?? 'name']} tokens`, text); continue; }
                    list.push(text);
                }
                if (!list.length) { refuse(line, `its ${k} list is empty`); ok = false; break; }
                slots[k] = list;
                continue;
            }
            const text = CODE_SLOTS[line.format]?.includes(k) ? String(v).trim() : cleanValue(v);
            if (!text) { refuse(line, `its ${k} is empty`); ok = false; break; }
            const bad = bannedWord(text);
            if (bad) { refuse(line, `its ${k} "${text}" holds "${bad}"`); ok = false; break; }
            const limit = SLOT_LIMITS[kinds[k] ?? 'value'];
            if (await countTokens(text) > limit) { refuse(line, `its ${k} "${text}" is longer than ${limit} tokens`); ok = false; break; }
            slots[k] = text;
        }
        if (!ok) continue;
        if (line.slots.pairs) {
            slots.pairs = [];
            for (const [l, v] of line.slots.pairs) {
                const label = cleanValue(l);
                const value = cleanValue(v);
                if (!label || !value) continue;
                const bad = bannedWord(label) ?? bannedWord(value, { pronounsAllowed: label.toLowerCase() === PRONOUNS_LABEL });
                if (bad) { refuse(line, `"${label}: ${value}" holds "${bad}"`, label); continue; }
                if (await countTokens(label) > SLOT_LIMITS.label) { refuse(line, `the label "${label}" is longer than ${SLOT_LIMITS.label} tokens`, label); continue; }
                if (await countTokens(value) > SLOT_LIMITS.value) { refuse(line, `"${label}: ${value}" is longer than ${SLOT_LIMITS.value} tokens`, label); continue; }
                slots.pairs.push([label, value]);
            }
        }
        out.push({ ...line, slots });
    }
    // I-6: one value per subject and label. Lines are taken in the order they will be sorted, so the
    // line that would be kept first keeps its value; a later different value is left out.
    const seen = new Map();
    const kept = [];
    for (const line of [...out].sort(byPriority())) {
        if (line.slots.pairs) {
            const subject = subjectOf(line).toLowerCase();
            const pairs = [];
            if (line.format === 'LF-4') {
                const key = `${subject}|character kind`;
                if (seen.has(key) && seen.get(key) !== line.slots.kind.toLowerCase()) { refuse(line, `${subjectOf(line)} already has another character kind in a line kept first`); continue; }
                seen.set(key, line.slots.kind.toLowerCase());
            }
            for (const [l, v] of line.slots.pairs) {
                const key = `${subject}|${l.toLowerCase()}`;
                if (seen.has(key) && seen.get(key) !== v.toLowerCase()) { refuse(line, `${subjectOf(line)}'s ${l} has another value in a line kept first`, l); continue; }
                seen.set(key, v.toLowerCase());
                pairs.push([l, v]);
            }
            if (!pairs.length) { refuse(line, 'nothing was left to say'); continue; }
            line.slots.pairs = pairs;
        }
        const text = renderLine(line);
        // I-7: every line is within its line format's worst-case tokens (7.3).
        const limit = worstCaseTokens(line.format, { p: line.slots.pairs?.length ?? 0, n: line.slots.names?.length ?? 0 });
        if (await countTokens(text) > limit) { refuse(line, `the line is longer than its ${limit}-token worst case`); continue; }
        kept.push({ ...line, text });
    }
    kept.sort((a, b) => a.order - b.order);
    return { lines: kept, refused };
}

/**
 * I-9a: by priority, then lines naming the player's character first, then the most recently changed,
 * then the order the lines were made in.
 */
function byPriority(playerId = null) {
    const names = (l) => (playerId && (l.names ?? []).includes(playerId) ? 1 : 0);
    const at = (l) => (Number.isFinite(l.changedAt) ? l.changedAt : -1);
    return (a, b) => (b.priority ?? LINE_FORMATS[b.format]?.priority ?? 0) - (a.priority ?? LINE_FORMATS[a.format]?.priority ?? 0)
        || names(b) - names(a)
        || at(b) - at(a)
        || a.order - b.order;
}

/**
 * Add each line that fits under the cap, highest first (I-9a); a line that doesn't fit is skipped and
 * the next one tried (I-8: lines are never cut). The block starts with its header line (I-11a).
 * @param {Array<{text, format?, priority?, module, order, names?, changedAt?}>} lines
 * @param {number} cap                       maximum tokens for the whole block
 * @param {(s: string) => Promise<number>|number} countTokens
 * @param {{ header?: string, playerId?: string|null }} [opts]
 * @returns {Promise<{ text, kept, dropped, tokens, byModule }>}
 */
export async function assemble(lines, cap, countTokens, { header = FACT_BLOCK_HEADER, playerId = null } = {}) {
    const order = byPriority(playerId);
    const sorted = [...lines].sort(order);
    const join = (list) => [header, ...list.map(l => l.text)].filter(Boolean).join('\n');
    const kept = [];
    const dropped = [];
    let tokens = 0;
    for (const line of sorted) {
        const n = await countTokens(join([...kept, line]));
        if (n <= cap) {
            kept.push(line);
            tokens = n;
        } else {
            dropped.push(line);
        }
    }
    const text = kept.length ? join(kept) : '';
    const byModule = {};
    if (kept.length) {
        if (header) byModule['first line'] = await countTokens(header);
        for (const m of [...new Set(kept.map(l => l.module))]) byModule[m] = await countTokens(kept.filter(l => l.module === m).map(l => l.text).join('\n'));
    }
    return { text, kept, dropped, tokens: text ? tokens : 0, byModule };
}
