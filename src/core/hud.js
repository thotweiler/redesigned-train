// HUD reader. Code only, never an LLM.
//
// The format is defined in ONE place, src/core/hud-format.js (decided 2026-12-10; one-definition
// rule 2026-12-11). Everything here is compiled from that template: finding the HUD line,
// reading it, explaining problems, and writing a HUD line back out (render).
//
// Out-of-character replies skip it. Values carry forward when a reply has no readable HUD.
// Also bundled into the standalone validator, so keep it dependency-free (hud-format.js is
// bundled with it).

import { HUD_FORMAT } from './hud-format.js';
import { isInjectionLine } from './lines.js';

export const HUD_FIELDS = Object.freeze(['date', 'time', 'location', 'season', 'weather', 'temperature']);
const TEXT_FIELDS = ['date', 'time', 'location', 'season', 'weather'];
// Characters that may appear inside values even when the template uses them between fields.
const VALUE_SAFE = /[\w\s\-\u2013\u2014,.:'°]/;
const DASHES = '-\u2013\u2014';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A literal from the template as a regex: dashes match -, – or —; spaces are required (strict) or optional (loose). */
function literalRe(lit, loose) {
    let out = '';
    for (const ch of lit) {
        if (/\s/.test(ch)) {
            const sp = loose ? '\\s*' : '\\s+';
            if (!out.endsWith(sp)) out += sp;
        } else if (DASHES.includes(ch)) {
            out += `[${DASHES}]`;
        } else {
            out += escapeRe(ch);
        }
    }
    return out;
}

const compiled = new Map();

/**
 * Compile a HUD format (see hud-format.js) into everything the reader and writer need.
 * Cached per format object.
 */
export function compileHudFormat(format = HUD_FORMAT) {
    if (compiled.has(format)) return compiled.get(format);
    const tokens = [];
    const re = /\{(\w+)\}/g;
    let last = 0;
    let m;
    while ((m = re.exec(format.template)) !== null) {
        tokens.push({ lit: format.template.slice(last, m.index) });
        tokens.push({ field: m[1] });
        last = m.index + m[0].length;
    }
    tokens.push({ lit: format.template.slice(last) });
    const fields = tokens.filter(t => t.field).map(t => t.field);
    for (const f of HUD_FIELDS) {
        if (fields.filter(x => x === f).length !== 1) throw new Error(`HUD template must contain {${f}} exactly once: ${format.template}`);
    }
    for (let i = 2; i < tokens.length - 1; i += 2) {
        if (!tokens[i].lit.trim()) {
            throw new Error(`HUD template needs a symbol, not just a space, between {${tokens[i - 1].field}} and {${tokens[i + 1].field}}: ${format.template}`);
        }
    }
    const open = tokens[0].lit.trim();
    const close = tokens[tokens.length - 1].lit.trim();
    const inner = tokens.slice(1, -1).filter(t => t.lit !== undefined).map(t => t.lit.trim()).filter(Boolean);
    // The separator between most parts (for the current format: "|").
    const counts = new Map();
    for (const l of inner) counts.set(l, (counts.get(l) ?? 0) + 1);
    const sep = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
    // Characters that can't be inside a value: the template's own punctuation, except the
    // ordinary kind (dashes, commas, colons...) that dates, times and places use.
    const reserved = new Set();
    for (const t of tokens) {
        if (t.lit === undefined) continue;
        for (const ch of t.lit) if (!VALUE_SAFE.test(ch)) reserved.add(ch);
    }
    const valueRe = `([^${[...reserved].map(escapeRe).join('')}\\n]*)`;
    const build = (toks, loose) => new RegExp(`^\\s*${toks.map(t => (t.field ? valueRe : literalRe(t.lit, loose))).join('')}\\s*$`);
    // Parts between separators, for explaining what is wrong with a line that doesn't read.
    const parts = [];
    let cur = [];
    for (const t of tokens.slice(1, -1)) {
        if (t.lit !== undefined && sep && t.lit.trim() === sep) { parts.push(cur); cur = []; } else cur.push(t);
    }
    parts.push(cur);
    const c = {
        format, tokens, fields, open, close, sep,
        strict: build(tokens, false),
        loose: build(tokens, true),
        expectedParts: parts.length,
        parts: parts.map(p => ({
            tokens: p,
            label: p.map(t => (t.field ? format.labels?.[t.field] ?? t.field : t.lit)).join('').trim(),
            strict: build(p, false),
            loose: build(p, true),
            fields: p.filter(t => t.field).map(t => t.field),
        })),
    };
    compiled.set(format, c);
    return c;
}

/** Write a HUD line from values, in the format. */
export function renderHud(values, format = HUD_FORMAT) {
    const c = compileHudFormat(format);
    return c.tokens.map(t => (t.field ? String(values?.[t.field] ?? '') : t.lit)).join('');
}

/** The format with field names, e.g. "[Date - Time | Location | ...]" (for docs and messages). */
export function hudFormatLine(format = HUD_FORMAT) {
    return renderHud(format.labels, format);
}

/** The format filled in with its example values. */
export function hudExampleLine(format = HUD_FORMAT) {
    return renderHud(format.example, format);
}

/** How the date and the time are written (HUD format v2, C-R8b), one line each, for docs and presets. */
export function hudGrammarLines(format = HUD_FORMAT) {
    return [format.dateGrammar && `Date: ${format.dateGrammar}.`, format.timeGrammar && `Time: ${format.timeGrammar}.`].filter(Boolean);
}

/** Does this line look like an attempt at a HUD (right brackets and separators), readable or not? */
export function looksLikeHud(line, format = HUD_FORMAT) {
    const c = compileHudFormat(format);
    const t = String(line ?? '').trim();
    if (!t || t.includes('\n')) return false;
    if (c.open && !t.startsWith(c.open)) return false;
    if (c.close && !t.endsWith(c.close)) return false;
    if (c.open === '[' && t.startsWith('[[')) return false; // a dialogue tag, not a HUD
    return c.sep ? t.includes(c.sep) : true;
}

/**
 * Read the HUD from one reply's text.
 * @returns {{ found: boolean, ok: boolean, onFirstLine: boolean, values: object|null, problems: string[], line: string|null }}
 *   found: a line that looks like a HUD exists; ok: it read into all parts.
 */
export function readHud(text, format = HUD_FORMAT) {
    const lines = String(text ?? '').split(/\r?\n/);
    const firstIdx = lines.findIndex(l => l.trim() !== '');
    const problems = [];
    if (firstIdx === -1) {
        return { found: false, ok: false, onFirstLine: false, values: null, problems: ['The reply is empty.'], line: null };
    }
    // C-R14: a reply that starts with an injection line repeats what Story Engine sent; none of it is
    // read as a HUD (a repeated block could hold an old date).
    if (isInjectionLine(lines[firstIdx])) {
        return { found: false, ok: false, onFirstLine: false, values: null, injectionEcho: true, problems: ['The reply starts with a Story Engine line (the narrator repeated what Story Engine sent), so it is not read as a HUD.'], line: null };
    }

    let idx = looksLikeHud(lines[firstIdx], format) ? firstIdx : -1;
    if (idx === -1) {
        idx = lines.findIndex(l => looksLikeHud(l, format));
        if (idx !== -1) {
            problems.push(`The HUD is on line ${idx + 1}, not the first line. It was read anyway; presets should put it first.`);
        }
    }
    if (idx === -1) {
        return { found: false, ok: false, onFirstLine: false, values: null, problems: ['No HUD line.'], line: null };
    }

    const line = lines[idx].trim();
    const parsed = parseHudLine(line, format);
    problems.push(...parsed.problems);
    if (idx === firstIdx && lines[idx + 1] !== undefined && lines[idx + 1].trim() !== '') {
        problems.push('The HUD line should be followed by a blank line.');
    }
    return { found: true, ok: parsed.ok, onFirstLine: idx === firstIdx, values: parsed.values, problems, line };
}

function valuesFrom(match, fields) {
    const v = {};
    fields.forEach((f, i) => { v[f] = (match[i + 1] ?? '').trim(); });
    return v;
}

/** Parse a single HUD line. */
export function parseHudLine(line, format = HUD_FORMAT) {
    const c = compileHudFormat(format);
    const text = String(line ?? '').trim();
    const problems = [];
    const formatLine = hudFormatLine(format);
    if (!looksLikeHud(text, format)) {
        return { ok: false, values: null, problems: [`Not a HUD line: it must be one line in this format: ${formatLine}`] };
    }
    let m = text.match(c.strict);
    if (!m) {
        m = text.match(c.loose);
        if (m) {
            const v = valuesFrom(m, c.fields);
            problems.push(`The spacing in "${text}" doesn't match the format ${formatLine}. It was read as ${c.fields.filter(f => f !== 'temperature' && v[f]).slice(0, 2).map(f => `${(format.labels?.[f] ?? f).toLowerCase()} "${v[f]}"`).join(' and ')}; check that's right.`);
        }
    }
    if (!m) {
        // Explain what's wrong, part by part.
        const inner = text.slice(c.open.length, text.length - c.close.length);
        const got = c.sep ? inner.split(c.sep) : [inner];
        if (got.length !== c.expectedParts) {
            problems.push(`The HUD has ${got.length} parts separated by ${c.sep}, but it needs exactly ${c.expectedParts}: ${formatLine}.`);
        } else {
            got.forEach((g, i) => {
                const part = c.parts[i];
                if (!part.strict.test(g) && !part.loose.test(g)) {
                    problems.push(`The HUD part "${g.trim()}" should look like "${part.label}".`);
                }
            });
            if (!problems.length) problems.push(`The HUD doesn't match the format ${formatLine}.`);
        }
        return { ok: false, values: null, problems };
    }
    const values = { ...valuesFrom(m, c.fields), temperatureF: null };
    const t = values.temperature.match(/(-?\d+(?:\.\d+)?)\s*°?\s*F\b/i);
    if (t) {
        values.temperatureF = Number(t[1]);
    } else {
        problems.push(`The temperature "${values.temperature}" isn't a number in °F (for example "54°F").`);
    }
    for (const k of TEXT_FIELDS) {
        if (!values[k]) problems.push(`The HUD's ${(format.labels?.[k] ?? k).toLowerCase()} is empty.`);
    }
    const ok = TEXT_FIELDS.every(k => values[k]);
    return { ok, values, problems };
}

/**
 * Walk the narrator's replies in order and work out the current HUD, carrying values forward.
 * Each reply gives either its stored reading (see readingFor) or its text, read now.
 * @param {Array<{index:number, reading?:object, text?:string}>} replies  narrator replies in chat order
 * @returns {{ hud: object|null, log: object[] }}
 *   hud: { date, time, location, season, weather, temperature, temperatureF, fromMessage, carried }
 */
export function deriveHud(replies, format = HUD_FORMAT) {
    let hud = null;
    let lastTemperature = null;
    const log = [];
    for (const { index, text, reading } of replies) {
        const r = reading ?? readHud(text, format);
        if (r.found && r.ok) {
            // The last temperature given as a number (°F) carries forward for the [Time] line (LF-1).
            if (Number.isFinite(r.values.temperatureF)) lastTemperature = { value: r.values.temperatureF, from: index };
            hud = { ...r.values, fromMessage: index, carried: false, lastTemperatureF: lastTemperature?.value ?? null, lastTemperatureFrom: lastTemperature?.from ?? null };
            for (const p of r.problems ?? []) log.push({ kind: 'hud', level: 'warn', at: index, text: `HUD in reply #${index}: ${p}` });
        } else if (r.injectionEcho) {
            log.push({ kind: 'hud', level: 'warn', at: index, text: `Reply #${index} starts with a Story Engine line (the narrator repeated what Story Engine sent), so it isn't read as a HUD.${hud ? ` Kept the values from reply #${hud.fromMessage}.` : ''}` });
            if (hud) hud = { ...hud, carried: true };
        } else if (r.found && !r.ok) {
            log.push({ kind: 'hud', level: 'warn', at: index, text: `HUD in reply #${index} couldn't be read (${(r.problems ?? []).join(' ')})${hud ? ` Kept the values from reply #${hud.fromMessage}.` : ''}` });
            if (hud) hud = { ...hud, carried: true };
        } else {
            log.push({ kind: 'hud', level: 'info', at: index, text: `No HUD in reply #${index} (out-of-character replies skip it).${hud ? ` Kept the values from reply #${hud.fromMessage}.` : ''}` });
            if (hud) hud = { ...hud, carried: true };
        }
    }
    return { hud, log };
}

