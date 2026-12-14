// Running one utility call (REQUIREMENTS.md U-1c, U-1g, U-5a, U-5c, U-5d, U-6). Pure: the request
// itself is the host's `send`, so this runs in plain Node with a scripted model.
//
// - The whole call, every retry included, has one timeout (U-1c, U-5d).
// - A request that fails, or a reply that can't be read as one JSON object, is retried while retries
//   and time are left (U-5d).
// - Stop cancels it at once: nothing is stored and the outcome is "stopped" (U-1g).
// - The duration and outcome of every call are returned for the log (U-6).

import { readPatchText } from './parse.js';

/**
 * @param {object} p
 * @param {(messages: object[], opts: { signal: AbortSignal }) => Promise<string>} p.send
 * @param {object[]} p.messages
 * @param {number} p.timeoutMs
 * @param {number} p.retries            extra attempts after the first (0 to 2)
 * @param {AbortSignal|null} [p.signal] Stop
 * @param {() => number} [p.now]
 * @returns {Promise<{ outcome: 'ok'|'failed'|'timeout'|'stopped'|'unreadable', patch?: object, text?: string, ms: number, attempts: number, problems: string[] }>}
 */
export async function runUtilityCall({ send, messages, timeoutMs, retries, signal = null, now = () => Date.now() }) {
    const started = now();
    const problems = [];
    let attempts = 0;
    let last = 'failed';
    let lastText;
    const done = (outcome, extra = {}) => ({ outcome, ms: Math.max(0, Math.round(now() - started)), attempts, problems, ...extra });
    if (signal?.aborted) return done('stopped');
    for (let i = 0; i <= retries; i++) {
        const left = timeoutMs - (now() - started);
        if (left <= 0) return done('timeout', { text: lastText });
        attempts++;
        const ac = new AbortController();
        let timedOut = false;
        let stopped = false;
        const onStop = () => { stopped = true; ac.abort(); };
        signal?.addEventListener?.('abort', onStop, { once: true });
        let timer;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => { timedOut = true; ac.abort(); resolve({ timeout: true }); }, left);
        });
        const stop = new Promise((resolve) => {
            if (signal) signal.addEventListener?.('abort', () => resolve({ stopped: true }), { once: true });
        });
        let r;
        try {
            r = await Promise.race([
                Promise.resolve().then(() => send(messages, { signal: ac.signal })).then(text => ({ text }), error => ({ error })),
                timeout,
                stop,
            ]);
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener?.('abort', onStop);
        }
        if (stopped || r.stopped || signal?.aborted) return done('stopped');
        if (timedOut || r.timeout) return done('timeout', { text: lastText });
        if (r.error) {
            last = 'failed';
            problems.push(`attempt ${attempts}: ${errorText(r.error)}`);
            continue;
        }
        lastText = typeof r.text === 'string' ? r.text : String(r.text ?? '');
        const parsed = readPatchText(lastText);
        if (parsed.ok) return done('ok', { patch: parsed.patch, text: lastText });
        last = 'unreadable';
        problems.push(`attempt ${attempts}: ${parsed.why}`);
    }
    return done(last, { text: lastText });
}

function errorText(e) {
    const msg = String(e?.message ?? e ?? 'unknown error');
    const cause = e?.cause ? ` (${String(e.cause?.message ?? e.cause)})` : '';
    return `${msg}${cause}`.slice(0, 300);
}
