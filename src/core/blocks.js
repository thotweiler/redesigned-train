// Parser for Story Engine text blocks: the persona block and hand-written NPC blocks.
// Same syntax for both, so authors learn it once:
//
//   [story-engine]            <- persona block (in the persona description)
//   format: 1
//   body plan: anthro
//   height: 182 cm
//   features: tattoo, left forearm; scar, right eyebrow
//   [/story-engine]
//
//   [story-engine npc]        <- one hand-written NPC
//   format: 1
//   name: Dean Harlow
//   ...
//   [/story-engine]
//
// This file is also bundled into the standalone validator (tools/build-validator.js), so it
// must stay dependency-free apart from ./fields.js.

import { normalizeFieldName, parseMeasurement } from './fields.js';

export const BLOCK_FORMAT = 1;

const OPEN_RE = /^\s*\[story-engine(?:\s+(npc))?\]\s*$/i;
const CLOSE_RE = /^\s*\[\/story-engine\]\s*$/i;

/**
 * Find and parse every Story Engine block in a text.
 * @returns {{ blocks: ParsedBlock[], problems: string[] }}
 *   problems: text-level issues (unclosed block, stray close tag).
 *
 * @typedef {object} ParsedBlock
 * @property {'persona'|'npc'} kind
 * @property {number} line            1-based line of the opening tag
 * @property {boolean} usable         false if the block must be ignored (wrong format, no name for an NPC)
 * @property {string[]} errors        problems that make the block unusable
 * @property {string[]} warnings      problems that were worked around
 * @property {object} data            { name, aliases, bodyPlan, features, fields }
 */
export function parseBlocks(text) {
    const lines = String(text ?? '').split(/\r?\n/);
    const blocks = [];
    const problems = [];
    let current = null;

    lines.forEach((raw, i) => {
        const lineNo = i + 1;
        const open = raw.match(OPEN_RE);
        if (open) {
            if (current) {
                problems.push(`Line ${lineNo}: a new [story-engine] block starts before the one on line ${current.line} was closed with [/story-engine].`);
                blocks.push(finishBlock(current));
            }
            current = { kind: open[1] ? 'npc' : 'persona', line: lineNo, entries: [] };
            return;
        }
        if (CLOSE_RE.test(raw)) {
            if (!current) {
                problems.push(`Line ${lineNo}: [/story-engine] with no opening [story-engine] above it.`);
                return;
            }
            blocks.push(finishBlock(current));
            current = null;
            return;
        }
        if (current) {
            current.entries.push({ raw, lineNo });
        }
    });

    if (current) {
        problems.push(`Line ${current.line}: this [story-engine] block is never closed. Add [/story-engine] after its last line.`);
        blocks.push(finishBlock(current));
    }
    return { blocks, problems };
}

function finishBlock(b) {
    const errors = [];
    const warnings = [];
    const seen = new Map();
    const data = { name: null, aliases: [], bodyPlan: null, features: [], fields: {} };
    let format = null;

    for (const { raw, lineNo } of b.entries) {
        if (!raw.trim() || raw.trim().startsWith('#')) continue;
        const idx = raw.indexOf(':');
        if (idx === -1) {
            warnings.push(`Line ${lineNo}: "${raw.trim()}" has no colon, so it was skipped. Write it as "name: value".`);
            continue;
        }
        const keyRaw = raw.slice(0, idx).trim();
        const value = raw.slice(idx + 1).trim();
        const key = normalizeFieldName(keyRaw);
        if (!key) {
            warnings.push(`Line ${lineNo}: the part before the colon is empty, so the line was skipped.`);
            continue;
        }
        if (seen.has(key)) {
            warnings.push(`Line ${lineNo}: "${keyRaw}" is already set on line ${seen.get(key)}. The later line wins.`);
        }
        seen.set(key, lineNo);
        if (!value) {
            warnings.push(`Line ${lineNo}: "${keyRaw}" has no value, so it was skipped.`);
            continue;
        }

        switch (key) {
            case 'format':
                format = value;
                break;
            case 'name':
                data.name = value;
                break;
            case 'aliases':
                data.aliases = value.split(',').map(s => s.trim()).filter(Boolean);
                break;
            case 'body_plan':
                data.bodyPlan = value;
                break;
            case 'features': {
                const out = [];
                for (const part of value.split(';')) {
                    const p = part.trim();
                    if (!p) continue;
                    const c = p.indexOf(',');
                    if (c === -1) {
                        warnings.push(`Line ${lineNo}: feature "${p}" has no location. Write it as "what, where" (for example "tattoo, left forearm").`);
                        out.push({ what: p, where: '' });
                    } else {
                        out.push({ what: p.slice(0, c).trim(), where: p.slice(c + 1).trim() });
                    }
                }
                data.features = out;
                break;
            }
            default: {
                const m = parseMeasurement(value);
                data.fields[key] = m
                    ? { value: m.value, unit: m.unit, metric: m.metric, metricUnit: m.metricUnit }
                    : { value };
            }
        }
    }

    if (format === null) {
        errors.push(`Block on line ${b.line} has no "format:" line. Add "format: ${BLOCK_FORMAT}" as its first line.`);
    } else if (String(format).trim() !== String(BLOCK_FORMAT)) {
        errors.push(`Block on line ${b.line} says "format: ${format}", but this version of Story Engine reads format ${BLOCK_FORMAT}. Update the block to format ${BLOCK_FORMAT} (see the author's guide) or update the extension.`);
    }
    if (b.kind === 'npc' && !data.name) {
        errors.push(`NPC block on line ${b.line} has no "name:" line. Every NPC needs a name.`);
    }
    if (b.kind === 'persona' && data.bodyPlan === null) {
        warnings.push(`Persona block on line ${b.line} has no "body plan:" line, so your character is left out of size and visibility math.`);
    }
    return { kind: b.kind, line: b.line, usable: errors.length === 0, errors, warnings, data };
}

/**
 * Write one NPC as a [story-engine npc] block (used to build characters files, such as the mock
 * casts' companion files). Keys as in a block: name, aliases (list), body plan, features (list of
 * { what, where }), and any trait; nested objects are left out.
 */
export function npcBlockText(n) {
    const lines = ['[story-engine npc]', `format: ${BLOCK_FORMAT}`];
    for (const [k, v] of Object.entries(n)) {
        if (k === 'format' || k === 'note' || v === undefined || v === null) continue;
        let val = v;
        if (k === 'features' && Array.isArray(v)) val = v.map(f => (f && typeof f === 'object' ? `${f.what}, ${f.where}` : String(f))).join('; ');
        else if (Array.isArray(v)) val = v.join(', ');
        else if (typeof v === 'object') continue;
        lines.push(`${k}: ${String(val).replace(/\r?\n/g, ' ')}`);
    }
    lines.push('[/story-engine]');
    return lines.join('\n');
}
