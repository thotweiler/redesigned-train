// Prompt evals (REQUIREMENTS.md U-17a, U-17b, U-17d). Pure.
//
// An eval is a stored utility-call input (rendered by tools/build-evals.js from test/evals/*.json, so it is
// exactly what the engine sends) with the JSON the utility model should return. The panel's button sends
// each input to the chosen utility profile and scores the reply here:
//
//   score = matched items / (expected items + reported items the expected output lacks)
//
// An item is one id or word the patch states, found by flattening the patch below (items()). Free text
// (an extra's one line, a place's name) is not scored. A place's built-for value is scored as code uses it
// (SP-7c): for a space kind built for its owner, a place with an owner and no "builtFor" counts as "owner".
// Scene mode and "observed" (v0.5.13) are scored only in an eval whose expected output has them.
//
// Each eval is sent 3 times and each run is scored alone: a run passes at 90% or more, and an eval passes
// when at least 2 of its 3 runs pass (U-17b, decided 2026-12-19). When an eval fails, the run writes a
// failure report the player can copy for the builder.

import { readPatchText } from './parse.js';
import { lengthFt, parseMeasurement, weightLb } from '../fields.js';

export const PASS_SCORE = 0.9;
/** U-17b (decided 2026-12-19): how many times each eval is sent, and how many of those runs must pass. */
export const RUNS_PER_EVAL = 3;
export const RUNS_TO_PASS = 2;

/** The rule, in the words the panel and the report use. */
export const PASS_RULE = `each runs ${RUNS_PER_EVAL} times; an eval passes when ${RUNS_TO_PASS} of its ${RUNS_PER_EVAL} runs score ${Math.round(PASS_SCORE * 100)}% or more`;

/**
 * One eval's result from its scored runs (U-17b): `passedRuns` of `runs.length`, passing at RUNS_TO_PASS.
 * @param {{ id, covers, title, expected }} e
 * @param {object[]} runs each a scoreReply() result with the call's outcome, reply and time
 */
export function evalResult(e, runs) {
    const passedRuns = runs.filter(r => r.pass).length;
    const out = { id: e.id, covers: e.covers, title: e.title, expected: e.expected, runs, passedRuns, pass: passedRuns >= RUNS_TO_PASS };
    out.runsText = runsText(out);
    return out;
}

/** "2 of 3 runs (100%, 75%, 92%)". */
export function runsText(r) {
    return `${r.passedRuns} of ${r.runs.length} runs (${r.runs.map(x => pct(x.score)).join(', ')})`;
}

const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/[\s_]+/g, ' ');
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** The values of one specifics entry, as words. */
function specificsItems(prefix, specifics) {
    const out = [];
    if (!isObj(specifics)) return out;
    for (const [k, v] of Object.entries(specifics)) {
        for (const one of [].concat(v)) out.push(`${prefix} ${norm(k)}=${norm(one)}`);
    }
    return out;
}

/**
 * The scored items of a patch (the built fields). Items of one request are keyed by its character kind
 * or encounter group kind and its place among requests of that kind, so two requests can be told apart.
 * @returns {string[]}
 */
export function items(patch, { ownerBuilt = [], playerId = null, scored = [] } = {}) {
    const out = [];
    if (!isObj(patch)) return out;
    const seen = new Map();
    for (const r of Array.isArray(patch.requests) ? patch.requests : []) {
        if (!isObj(r)) continue;
        const kind = r.encounterGroupKind !== undefined ? `encounter group ${norm(r.encounterGroupKind)}` : `character kind ${norm(r.characterKind)}`;
        const n = (seen.get(kind) ?? 0) + 1;
        seen.set(kind, n);
        const p = `request ${kind}#${n}`;
        out.push(p);
        if (r.requestGroup !== undefined && r.requestGroup !== null) out.push(`${p} request group=${norm(r.requestGroup)}`);
        if (r.count !== undefined && r.count !== null) out.push(`${p} count=${Number(r.count)}`);
        if (r.ooc === true) out.push(`${p} ooc`);
        out.push(...specificsItems(p, r.specifics));
        if (isObj(r.bounds)) for (const [k, v] of Object.entries(r.bounds)) out.push(`${p} bounds ${norm(k)}=${[].concat(v).map(Number).join('-')}`);
        if (r.tier !== undefined) out.push(`${p} tier=${norm(r.tier)}`);
    }
    for (const pr of Array.isArray(patch.promotions) ? patch.promotions : []) {
        if (!isObj(pr)) continue;
        const p = `promotion ${norm(pr.extraId)}`;
        out.push(p);
        if (pr.characterKind !== undefined) out.push(`${p} character kind=${norm(pr.characterKind)}`);
        out.push(...specificsItems(p, pr.specifics));
    }
    for (const x of Array.isArray(patch.extras) ? patch.extras : []) {
        if (!isObj(x)) continue;
        const p = `extra ${norm(x.name)}`;
        out.push(p);
        if (x.present === true) out.push(`${p} present`);
        if (x.unnamed === true) out.push(`${p} unnamed`);
    }
    if (isObj(patch.space)) {
        const s = patch.space;
        if (s.libraryId !== undefined && s.libraryId !== null) out.push(`space library=${norm(s.libraryId)}`);
        else {
            out.push(`space kind=${norm(s.spaceKind)}`);
            if (s.ownerId) out.push(`space owner=${norm(s.ownerId)}`);
            const builtFor = s.builtFor ?? (s.ownerId && ownerBuilt.includes(s.spaceKind) ? 'owner' : null);
            if (builtFor !== null) out.push(`space built for=${norm(builtFor)}`);
        }
    }
    if (patch.region !== undefined && patch.region !== null) out.push(`region=${norm(patch.region)}`);
    // v0.5.5: who is where and what changed. The player's character in "present" is not scored: code puts
    // it there whatever the call says (P-1a). Free text (a cause, a whereabouts place) is not scored.
    const list = (v) => (Array.isArray(v) ? v.filter(isObj) : []);
    const origin = (p, x) => (x.origin !== undefined ? [`${p} origin=${norm(x.origin)}`] : []);
    for (const id of Array.isArray(patch.present) ? patch.present : []) if (norm(id) !== norm(playerId)) out.push(`present ${norm(id)}`);
    // Positions (US-7) left the utility call in v0.5.8 (decided 2026-12-19): a reported one is not scored.
    // US-8 (decided 2026-12-19): only stirred and intense are reported; a "calm" item means the same as
    // leaving the character out, so it is not scored.
    for (const x of list(patch.intensity)) if (norm(x.intensity) !== 'calm') out.push(`intensity ${norm(x.id)}=${norm(x.intensity)}`);
    for (const x of list(patch.status)) out.push(`status ${norm(x.characterId)}=${norm(x.status)}`, ...origin(`status ${norm(x.characterId)}`, x));
    for (const x of list(patch.whereabouts)) out.push(`whereabouts ${norm(x.characterId)}`, ...origin(`whereabouts ${norm(x.characterId)}`, x));
    for (const x of list(patch.updates)) {
        const p = `update ${norm(x.characterId)} ${norm(x.trait)}`;
        out.push(`${p}=${value(x.value)}`, ...origin(p, x));
    }
    for (const x of list(patch.changeEvents)) {
        const p = `change event ${norm(x.characterId)} ${norm(x.trait)}`;
        out.push(`${p}=${value(x.value)}`, ...origin(p, x));
    }
    for (const x of list(patch.movementMode)) out.push(`movement mode ${norm(x.characterId)}=${norm(x.mode)}`);
    for (const x of list(patch.names)) out.push(`name ${norm(x.characterId)}=${norm(x.name)}`, ...origin(`name ${norm(x.characterId)}`, x));
    // v0.5.13: a time skip's minutes and each space change (its cause is free text) are scored in every eval.
    if (isObj(patch.timeSkip)) out.push(`time skip minutes=${Number(patch.timeSkip.minutes)}`);
    // A library space is named by id or by name, as code reads it, so "room-214" and "Room 214" match.
    const place = (v) => norm(v).replace(/['’]/g, '').replace(/-/g, ' ');
    for (const x of list(patch.spaceChanges)) out.push(`space change ${place(x.spaceId)} ${norm(x.field)}=${value(x.value)}`);
    // Scene mode and what the text shows ("observed") are scored only in an eval whose expected output has
    // them (`scored`): the earlier evals were written before the call reported them.
    if (scored.includes('sceneMode') && patch.sceneMode !== undefined) out.push(`scene mode=${norm(patch.sceneMode)}`);
    if (scored.includes('observed') && isObj(patch.observed)) {
        const o = patch.observed;
        for (const id of Array.isArray(o.acted) ? o.acted : []) if (norm(id) !== norm(playerId)) out.push(`acted ${norm(id)}`);
        for (const a of list(o.arrived)) {
            const p = `arrived ${norm(a.id)}`;
            const reason = norm(a.reason || 'none');
            // Where the reason is given is scored only when there is one (P-10a).
            out.push(p, `${p} reason=${reason}`, ...(reason !== 'none' ? origin(p, a) : []));
        }
        for (const x of list(o.statedSizes)) {
            const trait = norm(x.trait);
            const m = parseMeasurement(String(x.value ?? ''));
            const amount = m ? (trait === 'weight' ? weightLb(m) : lengthFt(m)) : null;
            out.push(`stated size ${norm(x.characterId)} ${trait}=${amount === null ? norm(x.value) : Math.round(amount * 10) / 10}`);
        }
    }
    return out;
}

/** The fields an eval scores only when its expected output has them (v0.5.13). */
export const SCORED_WHEN_EXPECTED = Object.freeze(['sceneMode', 'observed']);
const scoredFor = (expected) => SCORED_WHEN_EXPECTED.filter(f => isObj(expected) && Object.hasOwn(expected, f));

/** A stated trait value as scored: lowercase, without a leading "a", "an" or "the". */
const value = (v) => norm(v).replace(/^(?:a|an|the) /, '');

/**
 * Score one reply against the expected patch (U-17b). `ownerBuilt`: the eval setting's space kinds built for
 * their owner (SP-7c); `playerId`: the player's character's id, left out of "present" (P-1a).
 * @returns {{ score, pass, matched: string[], missed: string[], extra: string[] }}
 */
export function scorePatch(expected, reported, { ownerBuilt = [], playerId = null } = {}) {
    const scored = scoredFor(expected);
    const want = items(expected, { ownerBuilt, playerId, scored });
    const got = items(reported, { ownerBuilt, playerId, scored });
    const left = [...got];
    const matched = [];
    const missed = [];
    for (const w of want) {
        const i = left.indexOf(w);
        if (i === -1) missed.push(w);
        else {
            matched.push(w);
            left.splice(i, 1);
        }
    }
    const extra = left;
    const denom = want.length + extra.length;
    const score = denom === 0 ? 1 : matched.length / denom;
    return { score, pass: score >= PASS_SCORE, matched, missed, extra };
}

/** Score a raw reply text: unreadable output scores 0 (U-5a). */
export function scoreReply(expected, text, { ownerBuilt = [], playerId = null } = {}) {
    const parsed = readPatchText(text);
    if (!parsed.ok) {
        const want = items(expected, { ownerBuilt, playerId, scored: scoredFor(expected) });
        return { score: 0, pass: false, matched: [], missed: want, extra: [], unreadable: parsed.why };
    }
    return scorePatch(expected, parsed.patch, { ownerBuilt, playerId });
}

function pct(x) {
    return `${Math.round(x * 100)}%`;
}

/**
 * The copyable report of an eval run (U-17b, U-17d): every eval's count of passing runs, and for each eval
 * with a run below 90% what it expected and, run by run, what came back and the item differences, so the
 * builder can fix the prompt.
 * @param {object[]} results evalResult() results
 */
export function evalReport(results, { version = '', profile = '' } = {}) {
    const passed = results.filter(r => r.pass).length;
    const lines = [
        `Story Engine prompt eval report${version ? `, v${version}` : ''}${profile ? `, utility profile "${profile}"` : ''}`,
        `${passed} of ${results.length} evals passed (${PASS_RULE}).`,
        '',
    ];
    for (const r of results) lines.push(`${r.pass ? 'PASS' : 'FAIL'} ${r.id} (${r.covers}) ${runsText(r)}: ${r.title}`);
    for (const r of results.filter(x => x.runs.some(run => !run.pass))) {
        lines.push('', `---- ${r.id}: ${r.title} (${r.pass ? 'PASS' : 'FAIL'}, ${r.passedRuns} of ${r.runs.length} runs) ----`);
        lines.push(`Expected: ${JSON.stringify(r.expected)}`);
        r.runs.forEach((run, i) => {
            if (run.pass) return;
            lines.push(`Run ${i + 1}, ${pct(run.score)}:`);
            if (run.outcome && run.outcome !== 'ok') lines.push(`Call: ${run.outcome}${run.problems?.length ? ` (${run.problems.join('; ')})` : ''}`);
            if (run.unreadable) lines.push(`Unreadable: ${run.unreadable}`);
            lines.push(`Reply: ${run.reply ?? '(none)'}`);
            if (run.missed?.length) lines.push(`Missed: ${run.missed.join(' | ')}`);
            if (run.extra?.length) lines.push(`Extra: ${run.extra.join(' | ')}`);
        });
    }
    return lines.join('\n');
}
