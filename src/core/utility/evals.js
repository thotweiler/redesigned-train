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
// (SP-7c): for a space kind built for its owner, a place with an owner and no "builtFor" counts as "owner". An eval passes alone at 90% or more (U-17b); below
// that, the run writes a failure report the player can copy for the builder.

import { readPatchText } from './parse.js';

export const PASS_SCORE = 0.9;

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
export function items(patch, { ownerBuilt = [], playerId = null } = {}) {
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
    for (const x of list(patch.positions)) out.push(`position ${norm(x.id)}=${norm(x.zone)}`);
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
    return out;
}

/** A stated trait value as scored: lowercase, without a leading "a", "an" or "the". */
const value = (v) => norm(v).replace(/^(?:a|an|the) /, '');

/**
 * Score one reply against the expected patch (U-17b). `ownerBuilt`: the eval setting's space kinds built for
 * their owner (SP-7c); `playerId`: the player's character's id, left out of "present" (P-1a).
 * @returns {{ score, pass, matched: string[], missed: string[], extra: string[] }}
 */
export function scorePatch(expected, reported, { ownerBuilt = [], playerId = null } = {}) {
    const want = items(expected, { ownerBuilt, playerId });
    const got = items(reported, { ownerBuilt, playerId });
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
        const want = items(expected, { ownerBuilt, playerId });
        return { score: 0, pass: false, matched: [], missed: want, extra: [], unreadable: parsed.why };
    }
    return scorePatch(expected, parsed.patch, { ownerBuilt, playerId });
}

const pct = (x) => `${Math.round(x * 100)}%`;

/**
 * The copyable report of an eval run: every eval's score, and for each one below 90% what it expected, what
 * came back, and the item differences, so the builder can fix the prompt (U-17d).
 */
export function evalReport(results, { version = '', profile = '' } = {}) {
    const failed = results.filter(r => !r.pass);
    const lines = [
        `Story Engine prompt eval report${version ? `, v${version}` : ''}${profile ? `, utility profile "${profile}"` : ''}`,
        `${results.length - failed.length} of ${results.length} evals passed (each needs ${pct(PASS_SCORE)}).`,
        '',
    ];
    for (const r of results) lines.push(`${r.pass ? 'PASS' : 'FAIL'} ${r.id} (${r.covers}) ${pct(r.score)}: ${r.title}`);
    for (const r of failed) {
        lines.push('', `---- ${r.id}: ${r.title} ----`);
        if (r.outcome && r.outcome !== 'ok') lines.push(`Call: ${r.outcome}${r.problems?.length ? ` (${r.problems.join('; ')})` : ''}`);
        if (r.unreadable) lines.push(`Unreadable: ${r.unreadable}`);
        lines.push(`Expected: ${JSON.stringify(r.expected)}`);
        lines.push(`Reply: ${r.reply ?? '(none)'}`);
        if (r.missed?.length) lines.push(`Missed: ${r.missed.join(' | ')}`);
        if (r.extra?.length) lines.push(`Extra: ${r.extra.join(' | ')}`);
    }
    return lines.join('\n');
}
