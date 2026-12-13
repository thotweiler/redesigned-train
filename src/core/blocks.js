// Parser for Story Engine text blocks: the persona block, and the blocks of a profiles file:
// character profiles ([story-engine npc]), space profiles ([story-engine space]) and item
// profiles ([story-engine item]) (REQUIREMENTS.md F-4a to F-4c). Same syntax for all, so authors
// learn it once:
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
// Reserved profile keys (tier, faction, conditions, emitters, ...) are read into `profile`, never
// into free traits (SP-11; src/core/profile-keys.js).
//
// This file is also bundled into the standalone validator (tools/build-validator.js), so it
// must stay dependency-free apart from ./fields.js and ./profile-keys.js.

import { normalizeFieldName, parseMeasurement } from './fields.js';
import { checkProfileShape, putProfileKey, readCharacterKey, readItemKey, readSpaceKey } from './profile-keys.js';

export const BLOCK_FORMAT = 1;

const OPEN_RE = /^\s*\[story-engine(?:\s+(npc|space|item|profiles))?\]\s*$/i;
const BLOCK_NAMES = { persona: '[story-engine]', npc: '[story-engine npc]', space: '[story-engine space]', item: '[story-engine item]', profiles: '[story-engine profiles]' };
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * The permanent id of a profile (REQUIREMENTS.md F-24a): its "id:" line, or made from its name
 * ("Dean Harlow" -> "dean-harlow"). Write an explicit id to rename a character freely.
 */
export function profileIdFromName(name) {
    return String(name ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
const CLOSE_RE = /^\s*\[\/story-engine\]\s*$/i;

/**
 * Find and parse every Story Engine block in a text.
 * @returns {{ blocks: ParsedBlock[], problems: string[] }}
 *   problems: text-level issues (unclosed block, stray close tag).
 *
 * @typedef {object} ParsedBlock
 * @property {'persona'|'npc'|'space'|'item'|'profiles'} kind
 * @property {number} line            1-based line of the opening tag
 * @property {boolean} usable         false if the block must be ignored (wrong format, no name)
 * @property {string[]} errors        problems that make the block unusable
 * @property {string[]} warnings      problems that were worked around
 * @property {object} data            persona and npc: { id, name, aliases, bodyPlan, features, fields, profile };
 *                                    space: { id, name, aliases, spaceKind, region, owner, hidden, core, open, emitters };
 *                                    item: { id, name, aliases, owner, holder, place, itemCondition, why, open };
 *                                    profiles (the file's header): { id, name, edition, renamedFrom, removed }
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
            current = { kind: open[1] ? open[1].toLowerCase() : 'persona', line: lineNo, entries: [] };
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

function newData(kind) {
    if (kind === 'profiles') return { id: null, name: null, edition: null, renamedFrom: {}, removed: [] };
    if (kind === 'space') return { id: null, name: null, aliases: [], spaceKind: null, region: null, owner: null, hidden: null, core: {}, open: {}, emitters: [] };
    if (kind === 'item') return { id: null, name: null, aliases: [], owner: null, holder: null, place: null, itemCondition: null, why: null, open: {} };
    return { id: null, name: null, aliases: [], bodyPlan: null, features: [], fields: {}, profile: {} };
}

/** Keys of the [story-engine profiles] header block (editions of a profiles file, F-24). */
function readHeaderKey(data, key, value, warn) {
    switch (key) {
        case 'id':
            if (!ID_RE.test(value.trim())) return warn(`"id: ${value}" isn't usable. A profiles file id is lowercase letters, digits and dashes.`);
            data.id = value.trim();
            return;
        case 'edition': data.edition = value.trim(); return;
        case 'renamed_from':
            for (const part of value.split(';').map(x => x.trim()).filter(Boolean)) {
                const m = part.match(/^([a-z0-9][a-z0-9-]*)\s*=\s*([a-z0-9][a-z0-9-]*(?:\s*,\s*[a-z0-9][a-z0-9-]*)*)$/);
                if (!m) { warn(`renamed from: "${part}" should be "<new id> = <old id>", for example "dean-harlowe = dean-harlow".`); continue; }
                for (const old of m[2].split(',').map(x => x.trim())) {
                    if (data.renamedFrom[old]) warn(`renamed from: "${old}" is renamed twice.`);
                    data.renamedFrom[old] = m[1];
                }
            }
            return;
        case 'removed':
            data.removed = value.split(',').map(x => x.trim()).filter(Boolean);
            for (const id of data.removed) if (!ID_RE.test(id)) warn(`removed: "${id}" isn't a profile id (lowercase letters, digits and dashes).`);
            return;
        default:
            warn(`"${key.replace(/_/g, ' ')}" isn't a [story-engine profiles] setting (id, name, edition, renamed from, removed), so it is ignored.`);
    }
}

function finishBlock(b) {
    const errors = [];
    const warnings = [];
    const seen = new Map();
    const data = newData(b.kind);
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
        const warn = (text) => warnings.push(`Line ${lineNo}: ${text}`);
        // Reserved keys and core inputs (v0.4.0): a value that can't be read makes a character, space
        // or item profile unusable rather than falling back to a default; the persona block can't be
        // left out, so there it stays a warning and the value is skipped.
        const note = (text, level = 'error') => ((level === 'error' && b.kind !== 'persona') ? errors : warnings).push(`Line ${lineNo}: ${text}`);

        if (key === 'format') { format = value; continue; }
        if (key === 'name') { data.name = value; continue; }
        if (b.kind === 'profiles') { readHeaderKey(data, key, value, warn); continue; }
        if (key === 'aliases') { data.aliases = value.split(',').map(s => s.trim()).filter(Boolean); continue; }
        if (key === 'id' && b.kind !== 'persona') {
            if (!ID_RE.test(value.trim())) note(`"id: ${value}" isn't a usable id. Ids are lowercase letters, digits and dashes, and never change once a chat uses them.`);
            else data.id = value.trim();
            continue;
        }
        if (b.kind === 'space') { readSpaceKey(data, key, value, note); continue; }
        if (b.kind === 'item') { readItemKey(data, key, value, note); continue; }

        const reserved = readCharacterKey(b.kind, key, value, note);
        if (reserved) {
            putProfileKey(data.profile, reserved);
            continue;
        }
        switch (key) {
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
        errors.push(`${BLOCK_NAMES[b.kind]} block on line ${b.line} says "format: ${format}", but this version of Story Engine reads format ${BLOCK_FORMAT}. Update the block to format ${BLOCK_FORMAT} (see the author's guide) or update the extension.`);
    }
    if (b.kind === 'npc' && !data.name) {
        errors.push(`NPC block on line ${b.line} has no "name:" line. Every NPC needs a name.`);
    }
    if (b.kind === 'space' && !data.name) errors.push(`Space block on line ${b.line} has no "name:" line. Every space needs a name.`);
    if (b.kind === 'item' && !data.name) errors.push(`Item block on line ${b.line} has no "name:" line. Every item needs a name.`);
    if (['npc', 'space', 'item'].includes(b.kind) && data.name && !data.id) {
        data.id = profileIdFromName(data.name);
        if (!data.id) errors.push(`${BLOCK_NAMES[b.kind]} block on line ${b.line}: its name has no letters or digits to make an id from. Add an "id:" line (lowercase letters, digits and dashes).`);
    }
    if (b.kind === 'persona' && data.bodyPlan === null) {
        warnings.push(`Persona block on line ${b.line} has no "body plan:" line, so your character is left out of size and visibility math.`);
    }
    if (b.kind === 'npc' || b.kind === 'persona') checkProfileShape(data.profile, (text, level = 'error') => ((level === 'error' && b.kind === 'npc') ? errors : warnings).push(`Block on line ${b.line}: ${text}`));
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
