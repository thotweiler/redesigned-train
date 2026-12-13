// Calendars (REQUIREMENTS.md P-7b, P-7c): the Gregorian calendar every setting has by default, and
// the custom calendars a setting file can define instead. Reads calendar dates written the way a HUD
// or a setting file writes them ("September 2, 2024", "Mon, Sept 2, 2024") and computes the season
// of a date. Pure and dependency-free: bundled into the standalone validator.

export const GREGORIAN_MONTHS = Object.freeze([
    { name: 'January', short: ['Jan'], days: 31 },
    { name: 'February', short: ['Feb'], days: 28 },
    { name: 'March', short: ['Mar'], days: 31 },
    { name: 'April', short: ['Apr'], days: 30 },
    { name: 'May', short: [], days: 31 },
    { name: 'June', short: ['Jun'], days: 30 },
    { name: 'July', short: ['Jul'], days: 31 },
    { name: 'August', short: ['Aug'], days: 31 },
    { name: 'September', short: ['Sep', 'Sept'], days: 30 },
    { name: 'October', short: ['Oct'], days: 31 },
    { name: 'November', short: ['Nov'], days: 30 },
    { name: 'December', short: ['Dec'], days: 31 },
]);
export const GREGORIAN_WEEKDAYS = Object.freeze([
    { name: 'Sunday', short: ['Sun'] },
    { name: 'Monday', short: ['Mon'] },
    { name: 'Tuesday', short: ['Tue', 'Tues'] },
    { name: 'Wednesday', short: ['Wed'] },
    { name: 'Thursday', short: ['Thu', 'Thur', 'Thurs'] },
    { name: 'Friday', short: ['Fri'] },
    { name: 'Saturday', short: ['Sat'] },
]);
/** Default seasons by start date (P-7c): each season lasts until the next one starts. */
export const DEFAULT_SEASONS = Object.freeze({ winter: 'December 1', spring: 'March 1', summer: 'June 1', fall: 'September 1' });

/** The built-in calendar (before seasons are added). */
export function gregorianCalendar() {
    return {
        type: 'gregorian',
        months: GREGORIAN_MONTHS.map(m => ({ name: m.name, short: [...m.short], days: m.days })),
        weekdays: GREGORIAN_WEEKDAYS.map(w => ({ name: w.name, short: [...w.short] })),
        leapDay: null,
        epochWeekday: null,
        seasons: [],
    };
}

const norm = s => String(s ?? '').trim().toLowerCase().replace(/\.$/, '');

/** Index of a month named by its full name or a short form, or -1. */
export function monthIndex(cal, word) {
    const w = norm(word);
    if (!w) return -1;
    return cal.months.findIndex(m => norm(m.name) === w || m.short.some(s => norm(s) === w));
}

/** Index of a weekday named by its full name or a short form, or -1. */
export function weekdayIndex(cal, word) {
    const w = norm(word);
    if (!w) return -1;
    return cal.weekdays.findIndex(d => norm(d.name) === w || d.short.some(s => norm(s) === w));
}

export function isLeapYear(cal, year) {
    if (cal.type === 'gregorian') return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return Boolean(cal.leapDay && year % cal.leapDay.every === 0);
}

export function daysInMonth(cal, year, month) {
    if (cal.type === 'gregorian') return month === 1 && isLeapYear(cal, year) ? 29 : cal.months[month].days;
    const base = cal.months[month].days;
    return cal.leapDay && cal.leapDay.month === month && isLeapYear(cal, year) ? base + 1 : base;
}

/** The longest a month can be (leap years included), for checking "Month day" without a year. */
export function maxDaysInMonth(cal, month) {
    if (cal.type === 'gregorian') return month === 1 ? 29 : cal.months[month].days;
    return cal.months[month].days + (cal.leapDay && cal.leapDay.month === month ? 1 : 0);
}

/**
 * Read "Month day" ("December 1", "Dec 1") in a calendar.
 * @returns {{ month: number, day: number } | null}
 */
export function parseMonthDay(cal, text) {
    const m = String(text ?? '').trim().match(/^([A-Za-z][A-Za-z' .-]*?)\.?\s+(\d{1,2})$/);
    if (!m) return null;
    const month = monthIndex(cal, m[1]);
    const day = Number(m[2]);
    if (month < 0 || day < 1 || day > maxDaysInMonth(cal, month)) return null;
    return { month, day };
}

/**
 * Read a full date ("September 2, 2024", "Mon, Sept 2, 2024", "Monday September 2 2024").
 * @returns {{ year: number, month: number, day: number, weekday: number|null } | null}
 *   weekday: the weekday the text named (checked by the caller against weekdayOf), or null.
 */
export function parseDate(cal, text) {
    const s = String(text ?? '').trim();
    const m = s.match(/^(?:([A-Za-z][A-Za-z.]*)\.?,?\s+)?([A-Za-z][A-Za-z' .-]*?)\.?\s+(\d{1,2}),?\s+(-?\d{1,6})$/);
    if (!m) return null;
    let weekday = null;
    if (m[1]) {
        weekday = weekdayIndex(cal, m[1]);
        if (weekday < 0) return null;
    }
    const month = monthIndex(cal, m[2]);
    const day = Number(m[3]);
    const year = Number(m[4]);
    if (month < 0 || day < 1 || day > daysInMonth(cal, year, month)) return null;
    return { year, month, day, weekday };
}

/** Days from the calendar's day 0 (year 1, first month, day 1 = 0) to a date. */
export function dayNumber(cal, { year, month, day }) {
    if (cal.type === 'gregorian') {
        // Days since 1970-01-01, proleptic Gregorian (Date handles years before 1970 and leap rules).
        const d = new Date(0);
        d.setUTCFullYear(year, month, day);
        d.setUTCHours(0, 0, 0, 0);
        return Math.round(d.getTime() / 86400000);
    }
    const yearDays = cal.months.reduce((a, mo) => a + mo.days, 0);
    let n = (year - 1) * yearDays;
    if (cal.leapDay) {
        const every = cal.leapDay.every;
        // Leap years before this one (years every, 2*every, ... below `year`).
        n += year > 0 ? Math.floor((year - 1) / every) : -Math.floor((-year) / every) - 1;
    }
    for (let i = 0; i < month; i++) n += daysInMonth(cal, year, i);
    return n + day - 1;
}

/** The weekday index of a date. */
export function weekdayOf(cal, date) {
    const n = dayNumber(cal, date);
    const len = cal.weekdays.length;
    if (cal.type === 'gregorian') return (((n + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
    return (((n + cal.epochWeekday) % len) + len) % len;
}

/** The season of a date: the season whose start is the latest one on or before the date. */
export function seasonOf(cal, { month, day }) {
    const seasons = cal.seasons;
    if (!seasons.length) return null;
    const key = month * 100 + day;
    let best = null;
    for (const s of seasons) if (s.month * 100 + s.day <= key && (!best || s.month * 100 + s.day > best.month * 100 + best.day)) best = s;
    if (best) return best.name;
    // Before the first start of the year: the season that started last year.
    return seasons.reduce((a, s) => (s.month * 100 + s.day > a.month * 100 + a.day ? s : a)).name;
}
