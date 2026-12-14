// The change log's lines about utility calls (REQUIREMENTS.md U-6, U-1g, U-5c, U-12b). Pure.
//
// A successful call's patch is stored on the player's message (S-10a), so its lines are rebuilt from the
// chat like every other change. A call that failed, timed out, was stopped or was skipped stores nothing
// (U-1g, U-5c); the engine keeps its line for the session (src/core/engine.js callLog).

/** "2.3 s" */
export function seconds(ms) {
    const n = Math.max(0, Number(ms) || 0) / 1000;
    return `${n < 10 ? n.toFixed(1) : Math.round(n)} s`;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What each outcome is called in the log. */
export const OUTCOME_TEXT = Object.freeze({
    ok: 'done',
    failed: 'failed',
    timeout: 'timed out',
    stopped: 'stopped',
    unreadable: 'failed: its reply was not readable JSON',
    skipped: 'skipped',
});

/**
 * Log lines for a stored utility patch (one turn on the player's message at `at`).
 * @param {object} turn   a turn with `utility`
 * @param {number} at     the message index
 * @param {{ dropped?: string|null }} o
 */
export function utilityTurnLog(turn, at, { dropped = null } = {}) {
    const u = turn.utility ?? {};
    const read = (turn.read?.covers ?? []).length;
    const out = [];
    const base = { kind: 'utility', at, turn: turn.id };
    out.push({
        ...base,
        level: 'info',
        text: `Utility call for your message #${at}: done in ${seconds(u.ms)} (${plural(u.attempts ?? 1, 'attempt')}); read ${plural(read, 'narrator reply', 'narrator replies')}; ${plural((turn.changes ?? []).length, 'change')} and ${plural((turn.requests ?? []).length, 'roll request')}.`,
    });
    if (dropped) {
        out.push({ ...base, level: 'warn', text: `The utility call's patch on your message #${at} was removed: ${dropped} (S-10b). The call runs again at your next send, swipe or edit.` });
        return out;
    }
    if (Array.isArray(u.notRead) && u.notRead.length) {
        out.push({ ...base, level: 'warn', text: `Not read by the utility call, to stay under its ${u.cap ?? ''}-token input cap: ${u.notRead.map(i => `message #${i}`).join(', ')}.`.replace(/its -token/, 'its') });
    }
    if (Number(u.cut) > 0) {
        out.push({ ...base, level: 'info', text: `Left out of the utility call's lists to stay under its input cap: ${plural(Number(u.cut), 'line')} about absent characters and places (least recently seen first).` });
    }
    for (const n of u.notes ?? []) {
        out.push({ ...base, level: n.level ?? 'info', text: `Utility call${n.field ? `, "${n.field}"` : ''}: ${n.text}` });
    }
    return out;
}

/**
 * The log line for a call that stored nothing: failed, timed out, unreadable, stopped or skipped.
 * @param {{ outcome, ms?, attempts?, problems?: string[], why?: string }} r
 * @param {number} at  the player's message the call was for
 */
export function utilityFailureLog(r, at, { chatId = null } = {}) {
    const what = OUTCOME_TEXT[r.outcome] ?? r.outcome;
    const why = r.why ?? (r.problems ?? []).filter(Boolean).slice(-1)[0] ?? '';
    const after = r.outcome === 'stopped'
        ? 'Nothing was stored.'
        : 'The narrator wrote with the last good state; the next successful call reads what this one missed.';
    const timing = r.outcome === 'skipped' ? '' : ` after ${seconds(r.ms)} (${plural(r.attempts ?? 1, 'attempt')})`;
    return {
        kind: 'utility',
        level: r.outcome === 'stopped' ? 'info' : 'warn',
        at,
        chatId,
        outcome: r.outcome,
        text: `Utility call for your message #${at}: ${what}${timing}${why ? `: ${why.replace(/\.$/, '')}` : ''}. ${after}`,
    };
}
