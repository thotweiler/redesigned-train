// A setting's library of spaces (REQUIREMENTS.md SP-8, SP-14a to SP-14d, ST-10). Pure, no
// SillyTavern imports: the engine reads and writes the file through its host.
//
// - A setting is identified by its setting file id; with no setting file, by its dice cast id; with
//   neither, the library belongs to the chat (SP-14a).
// - Library spaces live in their own file, "<setting id>.library.json", in SillyTavern's user files,
//   never inside a setting file or a profiles file (SP-14b). It is not rolled back with the chat:
//   spaces are saved to it on purpose (ST-10).
// - Loading a profiles file adds its space profiles (filled from their space kinds), replacing spaces
//   with the same id (SP-14c); "Save to setting" adds an improvised space (SP-8).
// - The panel exports the library as a profiles file of [story-engine space] blocks (SP-14d).

import { isPlainObject } from '../util.js';

export const LIBRARY_FORMAT = 1;

/** User file names may hold only letters, digits, "_", "-" and "." (docs/sillytavern-notes.md §16). */
export function safeFilePart(text) {
    return String(text ?? '').replace(/[^a-zA-Z0-9_\-.]+/g, '_').replace(/^[._]+/, '') || 'chat';
}

/** The setting's id for its library (SP-14a). */
export function librarySettingId({ settingId = null, castId = null, chatId = null } = {}) {
    if (settingId) return settingId;
    if (castId) return castId;
    return `chat-${safeFilePart(chatId ?? 'unknown')}`;
}

/** "<setting id>.library.json" (SP-14b). */
export function libraryFileName(settingId) {
    return `${safeFilePart(settingId)}.library.json`;
}

/** Read a library file's text. A missing file is an empty library. */
export function parseLibrary(text, settingId) {
    if (text === null || text === undefined || text === '') return { ok: true, spaces: {}, problems: [] };
    let raw;
    try {
        raw = JSON.parse(text);
    } catch (e) {
        return { ok: false, spaces: {}, problems: [`The library file of ${settingId} isn't readable JSON (${e.message}). It is left as it is; nothing is saved to it until it is fixed or removed.`] };
    }
    if (!isPlainObject(raw) || raw.storyEngineLibrary !== LIBRARY_FORMAT || !isPlainObject(raw.spaces)) {
        return { ok: false, spaces: {}, problems: [`The library file of ${settingId} isn't a Story Engine library (format ${LIBRARY_FORMAT}). It is left as it is; nothing is saved to it.`] };
    }
    const spaces = {};
    for (const [id, sp] of Object.entries(raw.spaces)) if (isPlainObject(sp) && sp.core) spaces[id] = { ...sp, id };
    return { ok: true, spaces, problems: [] };
}

export function serializeLibrary(settingId, spaces) {
    return `${JSON.stringify({ storyEngineLibrary: LIBRARY_FORMAT, setting: settingId, spaces }, null, 2)}\n`;
}

/** An id for a new library space, from its name, not already taken. */
export function uniqueSpaceId(name, taken) {
    const base = String(name ?? '').toLowerCase().replace(/['‘’`]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'space';
    const ids = new Set(taken);
    if (!ids.has(base)) return base;
    for (let i = 2; ; i++) if (!ids.has(`${base}-${i}`)) return `${base}-${i}`;
}

const num = x => (Number.isInteger(x) ? x.toLocaleString('en-US') : String(Math.round(x * 100) / 100));
const ftv = x => `${num(x)} ft`;

/**
 * The library as a profiles file (SP-14d): one [story-engine space] block per space, every core
 * input written out, so loading it into another chat gives the same spaces with the same numbers.
 */
export function exportLibrary(settingId, spaces, settingName = '') {
    const out = [];
    out.push(`# Library of ${settingName || settingId}: ${Object.keys(spaces).length} space profile${Object.keys(spaces).length === 1 ? '' : 's'}, exported by Story Engine.`);
    out.push('# A profiles file: load it in the panel under "Profiles file".');
    out.push('');
    out.push('[story-engine profiles]');
    out.push('format: 1');
    out.push(`id: ${safeFilePart(settingId).toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-library`);
    out.push(`name: Library of ${settingName || settingId}`);
    out.push('[/story-engine]');
    for (const sp of Object.values(spaces)) {
        const c = sp.core ?? {};
        out.push('');
        out.push('[story-engine space]');
        out.push('format: 1');
        out.push(`name: ${sp.name}`);
        out.push(`id: ${sp.id}`);
        if (sp.aliases?.length) out.push(`aliases: ${sp.aliases.join(', ')}`);
        if (sp.spaceKind) out.push(`space kind: ${sp.spaceKind}`);
        if (sp.region) out.push(`region: ${sp.region}`);
        if (sp.owner) out.push(`owner: ${sp.owner}`);
        if (sp.hidden) out.push(`hidden: ${sp.hidden}`);
        if (sp.builtFor) out.push(`built for: ${sp.builtFor}`);
        if (c.floorLength) out.push(`floor length: ${ftv(c.floorLength)}`);
        if (c.floorWidth) out.push(`floor width: ${ftv(c.floorWidth)}`);
        if (c.ceilingHeight) out.push(`ceiling height: ${ftv(c.ceilingHeight)}`);
        if (c.openings?.length) out.push(`openings: ${c.openings.map(o => `${o.name} ${ftv(o.width)} x ${ftv(o.height)}`).join('; ')}`);
        if (c.surfaces?.length) out.push(`surfaces: ${c.surfaces.map(s => `${s.name} ${num(Math.round(s.loadLimit))} lb ${s.absorbent ? 'absorbent' : 'non-absorbent'}`).join('; ')}`);
        if (c.ventilation) out.push(`ventilation: ${c.ventilation}`);
        if (c.light) out.push(`light: ${c.light}`);
        if (c.sightlineBlockers?.length) out.push(`sightline blockers: ${c.sightlineBlockers.map(b => `${b.name} ${ftv(b.width)} x ${ftv(b.height)}`).join('; ')}`);
        if (c.fixedObjects?.length) out.push(`fixed objects: ${c.fixedObjects.map(o => `${o.name} ${ftv(o.length)} x ${ftv(o.width)} x ${ftv(o.height)}`).join('; ')}`);
        if (c.accommodations?.length) out.push(`accommodations: ${c.accommodations.join(', ')}`);
        if (c.status && c.status !== 'intact') out.push(`status: ${c.status}`);
        for (const e of sp.emitters ?? []) {
            out.push(`emits ${e.type}${e.object ? ` (${e.object})` : ''}: strength ${e.strength}, indoor ${ftv(e.indoor)}, outdoor ${ftv(e.outdoor)}${e.moodScaled ? ', mood scaled' : ''}`);
        }
        for (const [k, v] of Object.entries(sp.open ?? {})) if (v !== null && v !== undefined && String(v) !== '') out.push(`${k.replace(/_/g, ' ')}: ${v}`);
        out.push('[/story-engine]');
    }
    return `${out.join('\n')}\n`;
}
