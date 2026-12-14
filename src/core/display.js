// In-chat display (v0.2.0): HUD bar, character strip, dialogue hover. Pure string work, no DOM and
// no SillyTavern imports, so it runs in plain Node. src/st/display.js plugs it into
// SillyTavern's message formatter (getContext().messageFormatter, notes §15).
//
// Nothing here changes saved message text. The formatter only changes what is drawn; the
// prompt helper only changes SillyTavern's per-generation copy of the chat.
//
// Dialogue tag, written by the narrator after an emotionally significant NPC line:
//   "I'm fine." [[Mara | thinks: she isn't fine | feels: embarrassed, defensive]]
//
// Parts of the tag-handling code are also bundled into the standalone validator, so this file
// must stay dependency-free apart from ./hud.js and ./fields.js.

import { readHud } from './hud.js';
import { formatValue } from './fields.js';

export const DIALOGUE_TAG_RE = /\[\[([^\[\]\n]{1,500}?)\]\]/g;

const KEY_ALIASES = {
    thinks: 'thinks', thinking: 'thinks', thought: 'thinks', thoughts: 'thinks',
    feels: 'feels', feeling: 'feels', feelings: 'feels', emotion: 'feels', emotions: 'feels',
};

/**
 * Parse the inside of a [[...]] tag.
 * @returns {{ speaker: string, thinks: string, feels: string, problems: string[] }}
 */
export function parseDialogueTag(inner) {
    const parts = String(inner ?? '').split('|').map(s => s.trim());
    const out = { speaker: parts.shift() ?? '', thinks: '', feels: '', problems: [] };
    if (!out.speaker) out.problems.push('The tag has no speaker. It must start with the speaker\'s name: [[Name | thinks: ... | feels: ...]].');
    else if (out.speaker.includes(':')) out.problems.push(`The tag starts with "${out.speaker}", which looks like a "key: value" part. Put the speaker's name first.`);
    for (const p of parts) {
        if (!p) continue;
        const c = p.indexOf(':');
        const key = c === -1 ? '' : KEY_ALIASES[p.slice(0, c).trim().toLowerCase()];
        if (!key) {
            out.problems.push(`"${p}" isn't "thinks: ..." or "feels: ...", so it was ignored.`);
            continue;
        }
        out[key] = p.slice(c + 1).trim();
    }
    if (out.speaker && !out.thinks && !out.feels) out.problems.push('The tag has neither "thinks:" nor "feels:". Tags are for emotionally significant lines, so give at least one.');
    return out;
}

/** Remove every dialogue tag (and the space before it) from a text. */
export function stripDialogueTags(text) {
    return String(text ?? '').replace(/[ \t]?\[\[([^\[\]\n]{1,500}?)\]\]/g, '');
}

/**
 * Leave dialogue tags out of older narrator messages in SillyTavern's per-generation copy of
 * the chat (the interceptor's first argument; script.js:4501-4527, 4834). The newest
 * `keepLastReplies` narrator messages keep theirs, so the narrator still sees the format.
 * @returns {number} how many messages were changed
 */
export function stripTagsForPrompt(messages, { keepLastReplies = 2 } = {}) {
    if (!Array.isArray(messages)) return 0;
    let kept = 0;
    let changed = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (!m || m.is_user || m.is_system || typeof m.mes !== 'string') continue;
        if (kept < keepLastReplies) { kept++; continue; }
        const stripped = stripDialogueTags(m.mes);
        if (stripped !== m.mes) { m.mes = stripped; changed++; }
    }
    return changed;
}

export function escapeHtml(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Hour 0-23 from "8:05 PM", "20:05", "8 PM"; null if unreadable. */
export function parseHour(time) {
    const m = String(time ?? '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?\b/i) ?? String(time ?? '').trim().match(/^(\d{1,2}):(\d{2})\b/);
    if (!m) return null;
    let h = Number(m[1]);
    if (m[3]) {
        const pm = m[3].toLowerCase() === 'p';
        if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12;
    }
    return h >= 0 && h <= 23 ? h : null;
}

export function isNight(hud) {
    const h = parseHour(hud?.time);
    if (h !== null) return h >= 20 || h < 6;
    return /\b(night|midnight)\b/i.test(String(hud?.season ?? ''));
}

/** A Font Awesome icon name for the HUD's weather (icons bundled with SillyTavern). */
export function weatherIcon(hud) {
    const w = String(hud?.weather ?? '').toLowerCase();
    const night = isNight(hud);
    if (/thunder|storm|lightning/.test(w)) return 'fa-cloud-bolt';
    if (/snow|sleet|blizzard|flurr|hail/.test(w)) return 'fa-snowflake';
    if (/heavy rain|downpour|pouring/.test(w)) return 'fa-cloud-showers-heavy';
    if (/rain|shower|drizzle/.test(w)) return night ? 'fa-cloud-moon-rain' : 'fa-cloud-rain';
    if (/fog|mist|haze|smog/.test(w)) return 'fa-smog';
    if (/wind|breez|gust|gale/.test(w)) return 'fa-wind';
    if (/partly|scattered|broken|some cloud|mostly sunny/.test(w)) return night ? 'fa-cloud-moon' : 'fa-cloud-sun';
    if (/overcast|cloud|grey|gray|dull/.test(w)) return 'fa-cloud';
    if (/sun|clear|fair|bright/.test(w)) return night ? 'fa-moon' : 'fa-sun';
    return 'fa-temperature-half';
}

export function hudBarHtml(hud) {
    const e = escapeHtml;
    const temp = hud.temperatureF !== null && hud.temperatureF !== undefined ? ` · ${e(hud.temperatureF)}°F` : '';
    return '<div class="se-hudbar">'
        + `<span class="se-hud-part se-hud-when"><i class="fa-solid fa-clock"></i> ${e(hud.date)} · ${e(hud.time)}</span>`
        + `<span class="se-hud-part se-hud-where"><i class="fa-solid fa-location-dot"></i> ${e(hud.location)}</span>`
        + `<span class="se-hud-part se-hud-weather"><i class="fa-solid ${weatherIcon(hud)}"></i> ${e(hud.weather)}${temp}</span>`
        + `<span class="se-hud-part se-hud-season">${e(hud.season)}</span>`
        + '</div>';
}

function wordRe(term, flags = 'i') {
    const esc = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^\\p{L}\\p{N}])${esc}(?=$|[^\\p{L}\\p{N}])`, `${flags}u`);
}

// Words that open a name but don't identify anyone on their own ("Coach Bell", "Dean Harlow").
const TITLES = new Set(['coach', 'dean', 'doctor', 'dr', 'professor', 'prof', 'mr', 'mrs', 'ms', 'miss', 'mx',
    'sir', 'madam', 'madame', 'lady', 'lord', 'officer', 'captain', 'nurse', 'aunt', 'uncle', 'grandma', 'grandpa',
    'chef', 'librarian', 'father', 'mother', 'sister', 'brother', 'king', 'queen', 'prince', 'princess', 'saint',
    'general', 'sergeant', 'sgt', 'detective', 'agent', 'judge', 'mayor', 'reverend', 'rev', 'pastor', 'chief',
    'master', 'mistress', 'the', 'of', 'and', 'von', 'van', 'de', 'la', 'le', 'el']);

function namePartsOf(name) {
    return String(name ?? '').split(/[\s"]+/).map(w => w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''))
        .filter(w => w.length >= 3 && !TITLES.has(w.toLowerCase()));
}

/**
 * Characters named in a text, in order of first mention. This is "who's in the scene" until the
 * per-turn reading (Phase 3) supplies presence. A character counts as named by:
 * - its full name or an alias: whole words, any case;
 * - a part of a name of two or more words (a first or last name, "Ansel" for "Ansel Whitcombe"),
 *   spelled with the same capitals, when no other known character shares that part. Titles such as
 *   "Coach" or "Dean" never count alone. Narrators mostly use first names after an introduction.
 */
export function namedIn(text, characters) {
    const t = String(text ?? '');
    const list = characters ?? [];
    const partCount = new Map();
    const partsBy = new Map();
    for (const c of list) {
        const words = String(c.name ?? '').trim().split(/\s+/);
        const parts = words.length >= 2 ? [...new Set(namePartsOf(c.name))] : [];
        partsBy.set(c, parts);
        for (const p of parts) partCount.set(p.toLowerCase(), (partCount.get(p.toLowerCase()) ?? 0) + 1);
    }
    const found = [];
    for (const c of list) {
        let first = Infinity;
        for (const term of [c.name, ...(c.aliases ?? [])]) {
            if (!term || String(term).trim().length < 2) continue;
            const m = t.match(wordRe(String(term).trim()));
            if (m) first = Math.min(first, m.index + m[1].length);
        }
        for (const p of partsBy.get(c)) {
            if (partCount.get(p.toLowerCase()) !== 1) continue;
            const m = t.match(wordRe(p, ''));
            if (m) first = Math.min(first, m.index + m[1].length);
        }
        if (first !== Infinity) found.push({ c, first });
    }
    return found.sort((a, b) => a.first - b.first).map(x => x.c);
}

const MADE_FROM_WORDS = { rolled: 'rolled', invented: 'extra', 'hand-written': 'hand-written', persona: 'you' };

export function characterStripHtml(characters, { maxTraits = 6 } = {}) {
    if (!characters.length) return '';
    const e = escapeHtml;
    const chips = characters.map((c) => {
        const traits = Object.entries(c.fields ?? {}).slice(0, maxTraits)
            .map(([k, f]) => `<span class="se-card-line">${e(k.replace(/_/g, ' '))}: ${e(formatValue(f))}</span>`).join('');
        return `<span class="se-chip" tabindex="0">${e(c.name)}<span class="se-card"><b>${e(c.name)}</b> <span class="se-card-dim">${e(MADE_FROM_WORDS[c.madeFrom] ?? '')}</span>${traits || '<span class="se-card-line se-card-dim">no traits yet</span>'}</span></span>`;
    }).join('');
    return `<div class="se-charstrip">${chips}</div>`;
}

export function dialogueCardHtml(tag) {
    const e = escapeHtml;
    return `<span class="se-card se-dlg-card"><b>${e(tag.speaker || '?')}</b>`
        + (tag.thinks ? `<span class="se-card-line"><span class="se-card-key">Thinking:</span> ${e(tag.thinks)}</span>` : '')
        + (tag.feels ? `<span class="se-card-line"><span class="se-card-key">Feeling:</span> ${e(tag.feels)}</span>` : '')
        + '</span>';
}

/**
 * Where to put a hover card so it is fully on screen. Below the anchor when it fits, else above,
 * else as close as the screen allows. All values in viewport pixels.
 * @param {{left:number, top:number, right:number, bottom:number}} anchor   the hovered line or chip
 * @param {{width:number, height:number}} card
 * @param {{width:number, height:number}} viewport
 * @returns {{ left: number, top: number, side: 'below'|'above'|'clamped' }}
 */
export function placeCard(anchor, card, viewport, { gap = 6, margin = 8 } = {}) {
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
    const left = clamp(anchor.left, margin, Math.max(margin, viewport.width - card.width - margin));
    const below = anchor.bottom + gap;
    if (below + card.height <= viewport.height - margin) return { left, top: below, side: 'below' };
    const above = anchor.top - gap - card.height;
    if (above >= margin) return { left, top: above, side: 'above' };
    return { left, top: clamp(below, margin, Math.max(margin, viewport.height - card.height - margin)), side: 'clamped' };
}

const MARK = (kind, n) => `SEMARK${kind}${n}X`;
const HUD_MARK_HTML = /(?:<p>\s*)?SEMARKH(\d+)X(?:\s*<\/p>)?/g;
const DLG_AFTER_Q = /(<q>(?:(?!<\/q>)[\s\S])*<\/q>)\s*SEMARKD(\d+)X/g;
const DLG_LONE = /\s?SEMARKD(\d+)X/g;

/**
 * The display formatter. Two string hooks for SillyTavern's formatting pipeline:
 * beforeRegex gets the raw reply text, afterMarkdown gets the HTML. Markers carry data from the
 * first to the second (both run inside one messageFormatting call).
 *
 * The HUD bar is drawn from the engine's stored reading for that message (the state is the
 * truth). Only a message with no reading yet (a reply still streaming, or one just edited)
 * is read here, with the same format definition.
 *
 * @param {{ getSettings: () => { hudBar: boolean, characterStrip: boolean, dialogueHover: boolean },
 *           getCharacters: () => object[],
 *           getReading?: (messageId: number) => object|null|undefined,
 *           getRoster?: (messageId: number) => object[]|null }} deps
 *   getCharacters: characters other than the player's; getReading: the stored HUD reading; getRoster: the
 *   characters other than the player's present for that reply, or null when the roster isn't in use (then
 *   the strip shows the characters the reply names, as before Phase 3; C-R12)
 */
export function createDisplayFormatter({ getSettings, getCharacters, getReading = () => null, getRoster = () => null }) {
    const stash = new Map();
    let n = 0;
    const put = (v) => {
        if (stash.size > 500) stash.clear();
        n = (n + 1) % 1e9;
        stash.set(n, v);
        return n;
    };
    const isNarrator = (ctx) => !ctx?.isUser && !ctx?.isSystem && !ctx?.isReasoning;

    function beforeRegex(mes, ctx) {
        if (typeof mes !== 'string' || !isNarrator(ctx)) return mes;
        const s = getSettings();
        let out = mes;
        if (s.hudBar || s.characterStrip) {
            const lines = out.split(/\r?\n/);
            const first = lines.findIndex(l => l.trim() !== '');
            const mid = Number(ctx?.messageId);
            const saved = Number.isInteger(mid) && mid >= 0 ? getReading(mid) : null;
            let values = null;
            if (saved && saved.found && saved.ok && saved.onFirstLine && first !== -1 && lines[first].trim() === saved.line) {
                values = saved.values;
            } else {
                const r = readHud(out);
                if (r.found && r.ok && r.onFirstLine) values = r.values;
            }
            if (values) {
                let rest = lines.slice(first + 1);
                while (rest.length && rest[0].trim() === '') rest = rest.slice(1);
                const id = put({ hud: values, text: out, mid: Number.isInteger(mid) ? mid : null });
                // With the bar off, the HUD line stays as written and the strip goes under it.
                out = s.hudBar
                    ? [MARK('H', id), '', ...rest].join('\n')
                    : [lines[first], '', MARK('H', id), '', ...rest].join('\n');
            }
        }
        if (s.dialogueHover) {
            out = out.replace(/[ \t]?\[\[([^\[\]\n]{1,500}?)\]\]/g, (_m, inner) => MARK('D', put({ tag: parseDialogueTag(inner) })));
        }
        return out;
    }

    function afterMarkdown(html, ctx) {
        if (typeof html !== 'string' || !isNarrator(ctx) || !html.includes('SEMARK')) return html;
        const s = getSettings();
        let out = html.replace(HUD_MARK_HTML, (_m, id) => {
            const v = stash.get(Number(id));
            stash.delete(Number(id));
            if (!v) return '';
            const bar = s.hudBar ? hudBarHtml(v.hud) : '';
            const roster = s.characterStrip && v.mid !== null ? getRoster(v.mid) : null;
            const strip = s.characterStrip ? characterStripHtml(Array.isArray(roster) ? roster : namedIn(v.text, getCharacters())) : '';
            return bar + strip;
        });
        out = out.replace(DLG_AFTER_Q, (_m, q, id) => {
            const v = stash.get(Number(id));
            stash.delete(Number(id));
            if (!v) return q;
            return `<span class="se-dlg" tabindex="0">${q}${dialogueCardHtml(v.tag)}</span>`;
        });
        out = out.replace(DLG_LONE, (_m, id) => {
            const v = stash.get(Number(id));
            stash.delete(Number(id));
            if (!v) return '';
            return `<span class="se-dlg se-dlg-icon" tabindex="0"><i class="fa-solid fa-comment-dots"></i>${dialogueCardHtml(v.tag)}</span>`;
        });
        return out;
    }

    return { beforeRegex, afterMarkdown, stash };
}
