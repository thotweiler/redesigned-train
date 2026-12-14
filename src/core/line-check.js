// The machine checks of REQUIREMENTS.md I-7, run on a rendered injection (AT-E-2): every line matches
// its line format's pattern; no listed pronoun or hedge word; every capitalized name is a known
// character, space, region or faction; no two lines give different values for the same subject and
// attribute; every line is within its worst-case tokens (7.3). The unit tests run it on the mock scenes,
// and the end-to-end runs on what SillyTavern sent.

import { FACT_BLOCK_HEADER, parseLine, worstCaseTokens } from './lines.js';
import { bannedWord, PRONOUNS_LABEL } from './inject.js';

// Words a value may start with a capital for reasons other than being a name (units, calendar words).
const NOT_NAMES = new Set(['AM', 'PM', 'F', 'C']);

/** Runs of capitalized words in a text ("Maple Hall", "Riley"). */
function capitalizedRuns(text) {
    return [...String(text).matchAll(/\b[A-Z][\w'’-]*(?:\s+(?:[A-Z][\w'’-]*|\d[\w-]*))*/g)].map(m => m[0].trim());
}

/**
 * @param {string} text  the whole injection (the fact block)
 * @param {{ names: Iterable<string>, countTokens: (s: string) => Promise<number>|number }} opts
 *   names: every known character, space, region and faction name (aliases too)
 * @returns {Promise<string[]>} problems in plain English; empty when every check passes
 */
export async function checkInjection(text, { names = [], countTokens }) {
    const problems = [];
    const lines = String(text ?? '').split('\n').filter(l => l.trim() !== '');
    if (!lines.length) return problems;
    if (lines[0] !== FACT_BLOCK_HEADER) problems.push(`The block does not start with "${FACT_BLOCK_HEADER}".`);
    const known = new Set([...names].map(n => String(n).toLowerCase()));
    const isKnown = (run) => known.has(run.toLowerCase()) || [...known].some(k => k.split(/\s+/).length > 1 && k.includes(run.toLowerCase()) && run.split(/\s+/).length > 1);
    const seen = new Map();
    for (const line of lines.slice(1)) {
        const parsed = parseLine(line);
        if (!parsed) { problems.push(`"${line}" matches no built line format.`); continue; }
        // The tag, the names and every label, plus each value; a "pronouns" value may hold pronouns (I-7).
        const bad = bannedWord([parsed.subject, ...parsed.pairs.map(([l]) => l)].join(' '))
            ?? parsed.pairs.map(([l, v]) => bannedWord(v, { pronounsAllowed: l.toLowerCase() === PRONOUNS_LABEL })).find(Boolean)
            ?? (parsed.pairs.length ? null : bannedWord(line.replace(/^\[[^\]]+\]/, '')));
        if (bad) problems.push(`"${line}" holds "${bad}".`);
        for (const n of parsed.names) if (!known.has(n.toLowerCase())) problems.push(`"${line}" names "${n}", which is no known character, space, region or faction.`);
        for (const v of parsed.values) {
            for (const run of capitalizedRuns(v)) {
                if (NOT_NAMES.has(run) || isKnown(run)) continue;
                problems.push(`"${line}": "${run}" is capitalized like a name but is no known character, space, region or faction.`);
            }
        }
        for (const [label, value] of parsed.pairs) {
            const key = `${parsed.subject.toLowerCase()}|${label.toLowerCase()}`;
            if (seen.has(key) && seen.get(key) !== value.toLowerCase()) problems.push(`${parsed.subject}'s ${label} has two values: "${seen.get(key)}" and "${value}".`);
            seen.set(key, value.toLowerCase());
        }
        const p = parsed.format === 'LF-1' ? 0 : parsed.pairs.length - (parsed.format === 'LF-4' ? 1 : 0);
        const limit = worstCaseTokens(parsed.format, { p, n: parsed.n ?? 0 });
        const n = await countTokens(line);
        if (n > limit) problems.push(`"${line}" is ${n} tokens; its worst case is ${limit} (${parsed.format}).`);
    }
    return problems;
}
