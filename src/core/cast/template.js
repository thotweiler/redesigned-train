// Output templates: assemble rolled pieces into text.
//
//   {trait}          the character's value for a trait
//   {@list}          a pick from a list (honours when, groups and repeats)
//   {red|amber|gold} a pick from the options written inline
//   {#template}      another template
//   {a:X}            "a X" or "an X", where X is any of the above
//   {^X}             X with a capital first letter
//   {?trait:text}    text (which may hold placeholders) only if the trait has a value
//
// Pure; bundled into the standalone validator.

import { normalizeFieldName } from '../fields.js';

/** @returns {{ parts: object[], problems: string[] }} */
export function parseTemplate(text) {
    const problems = [];
    const parts = parseParts(String(text ?? ''), problems);
    return { parts, problems };
}

function parseParts(src, problems) {
    const parts = [];
    let buf = '';
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (ch === '\\' && (src[i + 1] === '{' || src[i + 1] === '}')) {
            buf += src[i + 1];
            i += 2;
            continue;
        }
        if (ch === '}') {
            problems.push(`There is a "}" with no "{" before it (near "${src.slice(Math.max(0, i - 15), i + 1)}"). Write \\} for a literal brace.`);
            i++;
            continue;
        }
        if (ch !== '{') {
            buf += ch;
            i++;
            continue;
        }
        let depth = 1;
        let j = i + 1;
        while (j < src.length && depth > 0) {
            if (src[j] === '\\') { j += 2; continue; }
            if (src[j] === '{') depth++;
            else if (src[j] === '}') depth--;
            if (depth > 0) j++;
        }
        if (depth > 0) {
            problems.push(`A "{" is never closed (near "${src.slice(i, i + 20)}").`);
            buf += src.slice(i);
            break;
        }
        if (buf) { parts.push({ t: 'text', v: buf }); buf = ''; }
        const inner = src.slice(i + 1, j);
        const part = parseInner(inner, problems);
        if (part) parts.push(part);
        i = j + 1;
    }
    if (buf) parts.push({ t: 'text', v: buf });
    return parts;
}

function parseInner(inner, problems) {
    let s = inner.trim();
    if (!s) {
        problems.push('There is an empty {} in the template.');
        return null;
    }
    if (s.startsWith('?')) {
        // The text after the colon is kept exactly, spaces included.
        const c = inner.indexOf(':');
        if (c === -1) {
            problems.push(`"{${inner}}" needs a colon: {?trait:text to show}.`);
            return null;
        }
        const trait = normalizeFieldName(inner.slice(inner.indexOf('?') + 1, c));
        if (!trait) problems.push(`"{${inner}}" doesn't name a trait before the colon.`);
        return { t: 'if', trait, parts: parseParts(inner.slice(c + 1), problems) };
    }
    let cap = false;
    let article = false;
    for (;;) {
        if (s.startsWith('^')) { cap = true; s = s.slice(1).trim(); continue; }
        if (/^a:/i.test(s)) { article = true; s = s.slice(2).trim(); continue; }
        break;
    }
    if (s.startsWith('@') && !s.startsWith('@@')) return { t: 'list', list: s.slice(1).trim(), cap, article };
    if (s.startsWith('#')) return { t: 'tpl', id: s.slice(1).trim(), cap, article };
    if (s.includes('|')) return { t: 'inline', options: s.split('|').map(x => x.trim()), cap, article };
    const name = normalizeFieldName(s);
    if (!name) {
        problems.push(`"{${inner}}" doesn't name a trait, a list (@list) or a template (#template).`);
        return null;
    }
    return { t: 'trait', name, cap, article };
}

/** Everything a template refers to. */
export function templateRefs(parts, out = { lists: new Set(), traits: new Set(), templates: new Set() }) {
    for (const p of parts) {
        if (p.t === 'list') out.lists.add(p.list);
        else if (p.t === 'trait') out.traits.add(p.name);
        else if (p.t === 'tpl') out.templates.add(p.id);
        else if (p.t === 'if') {
            out.traits.add(p.trait);
            templateRefs(p.parts, out);
        }
    }
    return out;
}

/**
 * Render parsed parts.
 * @param {object[]} parts
 * @param {{ trait(name): string|null, list(id): string|null, inline(options): string, template(id): string }} r
 */
export function renderParts(parts, r) {
    let out = '';
    for (const p of parts) {
        if (p.t === 'text') { out += p.v; continue; }
        if (p.t === 'if') {
            const v = r.trait(p.trait);
            if (v) out += renderParts(p.parts, r);
            continue;
        }
        let v = '';
        if (p.t === 'trait') v = r.trait(p.name) ?? '';
        else if (p.t === 'list') v = r.list(p.list) ?? '';
        else if (p.t === 'inline') v = r.inline(p.options) ?? '';
        else if (p.t === 'tpl') v = r.template(p.id) ?? '';
        if (v && p.article) v = `${articleFor(v)} ${v}`;
        if (v && p.cap) v = v[0].toUpperCase() + v.slice(1);
        out += v;
    }
    return out;
}

const AN_EXCEPTIONS = /^(?:hour|honest|honor|honour|heir)/i;
const A_EXCEPTIONS = /^(?:uni|use|usu|euro|eu|one|once|ewe|u\b)/i;

export function articleFor(word) {
    const w = String(word).trim();
    if (AN_EXCEPTIONS.test(w)) return 'an';
    if (A_EXCEPTIONS.test(w)) return 'a';
    return /^[aeiou]/i.test(w) ? 'an' : 'a';
}

/** Tidy assembled text: collapse doubled spaces, remove space before punctuation. */
export function tidy(text) {
    return String(text).replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.;:!?])/g, '$1').replace(/,\s*,/g, ',').trim();
}
