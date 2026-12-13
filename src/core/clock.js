// The in-world clock (REQUIREMENTS.md ST-7, P-7a, P-7c, P-9, C-R8b): each narrator reply's point in
// in-world time, read by code from its stored HUD reading with the setting's calendar. Never an LLM.
//
// - The HUD date and time are read with HUD format v2's grammar (src/core/hud-format.js): the date
//   with the setting's calendar (month and weekday names, leap days), the time as "8:05 AM" or "20:05".
// - Each clocked reply gets its absolute in-world minute, the minutes elapsed since the previous
//   clocked reply (P-7a: later phases drive conditions, clocks, time gates and schedules with it),
//   its season from the calendar by date (P-7c; the HUD's own season words are stored, never used),
//   and its time of day from the setting rules.
// - A time problem (P-9) is a HUD time that moves backward, or more than one in-world day forward
//   without a reported time skip. Time skips are reported by the utility call from Phase 3; until
//   then there are none. A time problem is a log entry (kind "clock", timeProblem: true) and a
//   panel badge.
//
// Derived on every rebuild from the per-swipe HUD readings, so a swipe, edit or delete rolls the
// clock back with them (ST-7: per swipe). Pure, no SillyTavern imports.

import { dayNumber, parseDate, seasonOf, weekdayOf } from './setting/calendar.js';

export const MINUTES_PER_DAY = 1440;

/**
 * Read a HUD time: "8:05 AM", "8:05 a.m.", "12:00 PM" (noon), "12:30 AM" (half past midnight),
 * or 24-hour "20:05" / "06:00".
 * @returns {number|null} minutes after midnight (0 to 1439), or null
 */
export function parseHudTime(text) {
    const s = String(text ?? '').trim().toLowerCase();
    let m = s.match(/^(\d{1,2}):(\d{2})\s*([ap])\.?\s*m\.?$/);
    if (m) {
        const h = Number(m[1]);
        const min = Number(m[2]);
        if (h < 1 || h > 12 || min > 59) return null;
        return ((h % 12) + (m[3] === 'p' ? 12 : 0)) * 60 + min;
    }
    m = s.match(/^(\d{1,2}):(\d{2})$/);
    if (m) {
        const h = Number(m[1]);
        const min = Number(m[2]);
        if (h > 23 || min > 59) return null;
        return h * 60 + min;
    }
    return null;
}

/** The time of day a minute falls in (setting rules; ranges may wrap past midnight). */
export function timeOfDayOf(timesOfDay, minute) {
    for (const [id, r] of Object.entries(timesOfDay ?? {})) {
        const inside = r.from < r.to ? minute >= r.from && minute < r.to : minute >= r.from || minute < r.to;
        if (inside) return id;
    }
    return null;
}

/** "2 days 3 h 10 min", "45 min". */
export function formatDuration(minutes) {
    const n = Math.abs(Math.round(minutes));
    const d = Math.floor(n / MINUTES_PER_DAY);
    const h = Math.floor((n % MINUTES_PER_DAY) / 60);
    const m = n % 60;
    const parts = [];
    if (d) parts.push(`${d} day${d === 1 ? '' : 's'}`);
    if (h) parts.push(`${h} h`);
    if (m || !parts.length) parts.push(`${m} min`);
    return parts.join(' ');
}

/**
 * One HUD reading's place in in-world time.
 * @param {{ date: string, time: string }} values  a HUD reading's values
 * @param {object} calendar                       a normalized calendar (setting.rules.calendar)
 * @returns {{ ok: boolean, date?: object, minute?: number, day?: number, abs?: number, problems: string[], notes: string[] }}
 */
export function readClock(values, calendar) {
    const problems = [];
    const notes = [];
    const date = parseDate(calendar, values?.date);
    if (!date) problems.push(`the date "${values?.date ?? ''}" isn't a date in this setting's calendar (write it like "Mon, Sept 2, 2024")`);
    const minute = parseHudTime(values?.time);
    if (minute === null) problems.push(`the time "${values?.time ?? ''}" isn't a time (write it like "8:05 AM" or "20:05")`);
    if (problems.length) return { ok: false, problems, notes };
    const day = dayNumber(calendar, date);
    if (date.weekday !== null && (calendar.type === 'gregorian' || calendar.epochWeekday !== null && calendar.epochWeekday !== undefined)) {
        const real = weekdayOf(calendar, date);
        if (real !== date.weekday) notes.push(`it says ${calendar.weekdays[date.weekday].name}, but ${calendar.months[date.month].name} ${date.day}, ${date.year} is a ${calendar.weekdays[real].name}; the date counts, not the weekday`);
    }
    return { ok: true, date, minute, day, abs: day * MINUTES_PER_DAY + minute, problems, notes };
}

/** "Monday, September 2, 2024, 8:05 AM" for messages. */
export function clockText(calendar, c) {
    if (!c) return '';
    const wd = calendar.type === 'gregorian' || (calendar.epochWeekday !== null && calendar.epochWeekday !== undefined)
        ? `${calendar.weekdays[weekdayOf(calendar, c.date)].name}, ` : '';
    const h = Math.floor(c.minute / 60);
    const m = String(c.minute % 60).padStart(2, '0');
    return `${wd}${calendar.months[c.date.month].name} ${c.date.day}, ${c.date.year}, ${((h + 11) % 12) + 1}:${m} ${h < 12 ? 'AM' : 'PM'}`;
}

/**
 * Walk the replies in chat order and work out the in-world clock.
 * @param {Array<{ index: number, reading: object }>} replies  narrator replies with their HUD readings
 * @param {object} setting  the chat's setting (a setting file or the built-in default setting)
 * @param {{ skips?: Map<number, number> }} [opts]  reported time skips by reply index (Phase 3)
 * @returns {{ now: object|null, byReply: Object<number, object>, problems: Array<{ at, text }>, log: object[] }}
 *   now: { fromMessage, carried, date, minute, day, abs, elapsed, season, timeOfDay, text }
 */
export function deriveClock(replies, setting, { skips = new Map() } = {}) {
    const calendar = setting.rules.calendar;
    const times = setting.rules.timesOfDay;
    const byReply = {};
    const problems = [];
    const log = [];
    let prev = null;
    let now = null;
    for (const { index, reading } of replies) {
        if (!reading?.found || !reading?.ok) {
            if (now) now = { ...now, carried: true };
            continue;
        }
        const c = readClock(reading.values, calendar);
        if (!c.ok) {
            log.push({ kind: 'clock', level: 'warn', at: index, text: `In-world clock, reply #${index}: ${c.problems.join('; ')}.${prev ? ` The clock stays at reply #${prev.at}'s time.` : ''}` });
            if (now) now = { ...now, carried: true };
            continue;
        }
        for (const n of c.notes) log.push({ kind: 'clock', level: 'warn', at: index, text: `In-world clock, reply #${index}: ${n}.` });
        const elapsed = prev ? c.abs - prev.abs : null;
        const entry = {
            at: index,
            date: c.date,
            minute: c.minute,
            day: c.day,
            abs: c.abs,
            elapsed,
            season: seasonOf(calendar, c.date),
            timeOfDay: timeOfDayOf(times, c.minute),
            text: clockText(calendar, c),
            // For the [Time] line (LF-1): the weekday the calendar gives the date, and the date written
            // without commas ("September 2 2024").
            weekday: calendar.weekdays[weekdayOf(calendar, c.date)]?.name ?? null,
            dateText: `${calendar.months[c.date.month].name} ${c.date.day} ${c.date.year}`,
        };
        if (prev && elapsed !== null) {
            const skipped = skips.get(index) ?? 0;
            let text = null;
            if (elapsed < 0) text = `Time problem at reply #${index}: the HUD went back ${formatDuration(elapsed)}, from ${prev.text} (reply #${prev.at}) to ${entry.text}.`;
            else if (elapsed - skipped > MINUTES_PER_DAY) text = `Time problem at reply #${index}: the HUD jumped ${formatDuration(elapsed)} forward with no reported time skip, from ${prev.text} (reply #${prev.at}) to ${entry.text}.`;
            if (text) {
                problems.push({ at: index, text });
                log.push({ kind: 'clock', level: 'warn', at: index, timeProblem: true, text });
                entry.timeProblem = true;
            }
        }
        byReply[index] = entry;
        prev = entry;
        now = { ...entry, fromMessage: index, carried: false };
    }
    return { now, byReply, problems, log };
}
