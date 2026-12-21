// Time skips from the utility call (REQUIREMENTS.md US-16, P-8, P-9). Pure, no SillyTavern imports.
//
// The call reports how many in-world minutes a message or reply skipped ("a week later", "I sleep until
// morning"). The skip is stored on the player's message like every patch item (S-10a), and the in-world
// clock lets the HUD jump it covers (src/core/clock.js deriveClock, skipSpans): the reply the turn read,
// or the one answering the player's message, whichever HUD moved furthest forward. Schedules and a
// reported whereabouts follow the clock, so they pick up at the new time on their own (P-3). What
// characters did during the skip (`deprivations`) waits for conditions in Phase 4a (decided 2026-12-21).

import { formatDuration, MINUTES_PER_DAY } from './clock.js';
import { isPlainObject } from './util.js';

/** The longest skip one report may give: ten years (S-9 clamps a longer one to it). */
export const MAX_SKIP_MINUTES = 3650 * MINUTES_PER_DAY;

export const TIME_SKIP_PROMPT = '"timeSkip": {"minutes": <whole number>} only when the player\'s new message or a narrator reply skips ahead over in-world time that is not played out ("the next morning", "a week later", "I sleep until noon"): how many minutes it skips. Leave it out for time that passes inside the scene.';

/** Read the call's `timeSkip` (US-16): { minutes }; `deprivations` is left out until Phase 4a. */
export function readTimeSkip(value, ctx = {}) {
    const notes = [];
    if (!isPlainObject(value)) return { changes: [], notes: [{ level: 'warn', text: 'A time skip is one object with "minutes"; this one was left out.' }] };
    if (value.deprivations !== undefined) notes.push({ level: 'info', text: 'What characters did during the time skip ("deprivations") waits for conditions in Phase 4a, so it was left out.' });
    const n = typeof value.minutes === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value.minutes) ? Number(value.minutes) : value.minutes;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
        notes.push({ level: 'warn', text: `A time skip needs a number of minutes above 0; "${String(value.minutes ?? '')}" was left out.` });
        return { changes: [], notes };
    }
    let minutes = Math.round(n);
    if (minutes < 1) minutes = 1;
    if (minutes > MAX_SKIP_MINUTES) {
        notes.push({ level: 'warn', text: `A time skip of ${formatDuration(minutes)} is more than ${formatDuration(MAX_SKIP_MINUTES)}, so it was cut to that.` });
        minutes = MAX_SKIP_MINUTES;
    }
    return { changes: [{ type: 'timeSkip.report', data: { minutes, byHand: Boolean(ctx.byHand) } }], notes };
}

export const TIME_SKIP_CHANGES = {
    'timeSkip.report': {
        validate(data) {
            const m = Number(data?.minutes);
            if (!Number.isInteger(m) || m < 1) return { ok: false, reason: 'A time skip needs a whole number of minutes above 0.' };
            return { ok: true, data: { minutes: Math.min(m, MAX_SKIP_MINUTES), byHand: Boolean(data.byHand) } };
        },
        apply(slice, data, ctx) {
            slice.timeSkips = [...(slice.timeSkips ?? []), { at: ctx.at ?? -1, turn: ctx.turn ?? null, minutes: data.minutes, changeId: ctx.changeId ?? null }];
            return slice;
        },
        describe(data) {
            return `Time skip of ${formatDuration(data.minutes)}${data.byHand ? ' (yours)' : ''}: the HUD may jump that far without a time problem.`;
        },
    },
};

/**
 * The replies each stored time skip may cover (for deriveClock's skipSpans): the narrator replies its turn
 * read (a catch-up reads several, U-1e) and the reply that answers the player's message.
 * @param {Array<{ at, turn, minutes, changeId }>} timeSkips   state.core.timeSkips
 * @param {Map<string, number[]>} readByTurn   turn id -> indexes of the replies it read, as they are now
 * @param {(userIdx: number) => number} answering   the reply answering a message from the player, or -1
 */
export function timeSkipSpans(timeSkips, readByTurn, answering) {
    return (timeSkips ?? []).map(s => {
        const candidates = [...(readByTurn.get(s.turn) ?? [])];
        const a = answering(s.at);
        if (a !== -1) candidates.push(a);
        return { at: s.at, minutes: s.minutes, candidates, changeId: s.changeId };
    });
}
