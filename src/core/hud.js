// HUD reader. Code only, never an LLM.
//
// Format (decided 2026-12-10): the FIRST line of each active-scene reply,
// followed by a blank line:
//
//   [Date - Time | Location | Season and time of day | Weather | Temperature °F]
//
// Out-of-character replies skip it. Values carry forward when a reply has no readable HUD.
// Also bundled into the standalone validator, so keep it dependency-free.

export const HUD_FIELDS = Object.freeze(['date', 'time', 'location', 'season', 'weather', 'temperature']);

const BRACKET_LINE = /^\s*\[([^\[\]]*\|[^\[\]]*)\]\s*$/;

/**
 * Read the HUD from one reply's text.
 * @returns {{ found: boolean, ok: boolean, onFirstLine: boolean, values: object|null, problems: string[], line: string|null }}
 *   found: a bracketed, |-separated line exists; ok: it parsed into all five parts.
 */
export function readHud(text) {
    const lines = String(text ?? '').split(/\r?\n/);
    const firstIdx = lines.findIndex(l => l.trim() !== '');
    const problems = [];
    if (firstIdx === -1) {
        return { found: false, ok: false, onFirstLine: false, values: null, problems: ['The reply is empty.'], line: null };
    }

    let idx = BRACKET_LINE.test(lines[firstIdx]) ? firstIdx : -1;
    if (idx === -1) {
        idx = lines.findIndex(l => BRACKET_LINE.test(l));
        if (idx !== -1) {
            problems.push(`The HUD is on line ${idx + 1}, not the first line. It was read anyway; presets should put it first.`);
        }
    }
    if (idx === -1) {
        return { found: false, ok: false, onFirstLine: false, values: null, problems: ['No HUD line.'], line: null };
    }

    const line = lines[idx].trim();
    const parsed = parseHudLine(line);
    problems.push(...parsed.problems);
    if (idx === firstIdx && lines[idx + 1] !== undefined && lines[idx + 1].trim() !== '') {
        problems.push('The HUD line should be followed by a blank line.');
    }
    return { found: true, ok: parsed.ok, onFirstLine: idx === firstIdx, values: parsed.values, problems, line };
}

/** Parse a single "[... | ... | ... | ... | ...]" line. */
export function parseHudLine(line) {
    const m = String(line ?? '').match(BRACKET_LINE);
    if (!m) return { ok: false, values: null, problems: ['Not a HUD line: it must be one line inside [square brackets] with parts separated by |.'] };
    const parts = m[1].split('|').map(s => s.trim());
    const problems = [];
    if (parts.length !== 5) {
        problems.push(`The HUD has ${parts.length} parts separated by |, but it needs exactly 5: Date - Time | Location | Season and time of day | Weather | Temperature °F.`);
        return { ok: false, values: null, problems };
    }
    const [dateTime, location, season, weather, temperature] = parts;
    const sep = dateTime.lastIndexOf(' - ');
    let date = dateTime;
    let time = '';
    if (sep === -1) {
        problems.push(`The first HUD part "${dateTime}" should be "Date - Time" (with spaces around the dash).`);
    } else {
        date = dateTime.slice(0, sep).trim();
        time = dateTime.slice(sep + 3).trim();
    }
    const values = { date, time, location, season, weather, temperature, temperatureF: null };
    const t = temperature.match(/(-?\d+(?:\.\d+)?)\s*°?\s*F\b/i);
    if (t) {
        values.temperatureF = Number(t[1]);
    } else {
        problems.push(`The temperature "${temperature}" isn't a number in °F (for example "54°F").`);
    }
    for (const k of ['date', 'time', 'location', 'season', 'weather']) {
        if (!values[k]) problems.push(`The HUD's ${k === 'season' ? 'season and time of day' : k} is empty.`);
    }
    const ok = Boolean(date && time && location && season && weather);
    return { ok, values, problems };
}

/**
 * Walk the narrator's replies in order and work out the current HUD, carrying values forward.
 * @param {Array<{index:number, text:string}>} replies  narrator replies in chat order
 * @returns {{ hud: object|null, log: object[] }}
 *   hud: { date, time, location, season, weather, temperature, temperatureF, fromMessage, carried }
 */
export function deriveHud(replies) {
    let hud = null;
    const log = [];
    for (const { index, text } of replies) {
        const r = readHud(text);
        if (r.found && r.ok) {
            hud = { ...r.values, fromMessage: index, carried: false };
            for (const p of r.problems) log.push({ kind: 'hud', level: 'warn', at: index, text: `HUD in reply #${index}: ${p}` });
        } else if (r.found && !r.ok) {
            log.push({ kind: 'hud', level: 'warn', at: index, text: `HUD in reply #${index} couldn't be read (${r.problems.join(' ')})${hud ? ` Kept the values from reply #${hud.fromMessage}.` : ''}` });
            if (hud) hud = { ...hud, carried: true };
        } else {
            log.push({ kind: 'hud', level: 'info', at: index, text: `No HUD in reply #${index} (out-of-character replies skip it).${hud ? ` Kept the values from reply #${hud.fromMessage}.` : ''}` });
            if (hud) hud = { ...hud, carried: true };
        }
    }
    return { hud, log };
}

/** The line injected so the narrator can keep the HUD correct. */
export function hudInjectionText(hud) {
    if (!hud) return null;
    return `[Story Engine] Current in-world date and time, from the last HUD: ${hud.date} - ${hud.time}. ` +
        `Last HUD: [${hud.date} - ${hud.time} | ${hud.location} | ${hud.season} | ${hud.weather} | ${hud.temperature}]. ` +
        'Advance from this when you write the next HUD.';
}
