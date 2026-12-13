// Core module: the profiles files loaded in this chat (REQUIREMENTS.md F-4a to F-4c, F-9, F-24).
//
// Loading a profiles file is one hand change, tied to the player's latest message (S-6): its
// characters join the roster (roster changes in the same batch), and this module keeps the file's
// header (id, edition, renames, removals), its space profiles and its item profiles. Items are read,
// checked and kept from 2b and used from Phase 4a (SP-11); space profiles go into the setting's
// library from v0.4.1 (SP-14). Deleting or undoing the load takes all of it back.
//
// files slice: { profiles: { [fileKey]: { id, name, edition, renamedFrom, removed, characters: [profileId],
//                                          spaces: { [id]: data }, items: { [id]: data }, turn } } }
// fileKey: the header's id, or "(no header)" for a file without a [story-engine profiles] header.

import { isPlainObject } from './util.js';

export const NO_HEADER = '(no header)';

/** The key a profiles file is kept under. */
export function profilesFileKey(header) {
    return typeof header?.id === 'string' && header.id ? header.id : NO_HEADER;
}

const byId = list => Object.fromEntries((Array.isArray(list) ? list : []).filter(e => isPlainObject(e) && typeof e.id === 'string' && e.id).map(e => [e.id, structuredClone(e)]));

export const filesModule = {
    id: 'files',
    version: 1,
    name: 'Files',
    core: true,
    slice: 'files',
    initialState: () => ({ profiles: {} }),
    changes: {
        // A profiles file was loaded (or loaded again: a later edition replaces the earlier record).
        'profiles.loaded': {
            validate(data) {
                if (!isPlainObject(data?.file)) return { ok: false, reason: 'No profiles file was named.' };
                const f = data.file;
                const file = {
                    id: typeof f.id === 'string' && f.id ? f.id : null,
                    name: typeof f.name === 'string' ? f.name : '',
                    edition: typeof f.edition === 'string' ? f.edition : '',
                    renamedFrom: isPlainObject(f.renamedFrom) ? { ...f.renamedFrom } : {},
                    removed: Array.isArray(f.removed) ? f.removed.filter(x => typeof x === 'string') : [],
                };
                return {
                    ok: true,
                    data: {
                        file,
                        characters: Array.isArray(data.characters) ? data.characters.filter(x => typeof x === 'string') : [],
                        spaces: Array.isArray(data.spaces) ? data.spaces : [],
                        items: Array.isArray(data.items) ? data.items : [],
                    },
                };
            },
            apply(slice, data, ctx) {
                const key = profilesFileKey(data.file);
                slice.profiles[key] = {
                    ...data.file,
                    characters: [...data.characters],
                    spaces: byId(data.spaces),
                    items: byId(data.items),
                    turn: ctx.turn ?? null,
                };
                return slice;
            },
            describe(data, ctx) {
                const f = data?.file ?? {};
                const label = f.name || f.id || 'a profiles file';
                const prev = ctx.state.files?.profiles?.[profilesFileKey(f)];
                const parts = [];
                const n = (k, word) => {
                    const c = Array.isArray(data?.[k]) ? data[k].length : 0;
                    if (c) parts.push(`${c} ${word}${c === 1 ? '' : 's'}`);
                };
                n('characters', 'character profile');
                n('spaces', 'space profile');
                n('items', 'item profile');
                const ed = f.edition ? `, edition ${f.edition}` : '';
                const again = prev ? ` (loaded again${prev.edition && prev.edition !== f.edition ? `, was edition ${prev.edition}` : ''})` : '';
                return `Profiles file loaded: ${label}${ed}${again}${parts.length ? `: ${parts.join(', ')}` : ''}.`;
            },
        },
    },
};

/**
 * Which characters a chat's loaded profiles files no longer have (F-24c): a character whose profile
 * id the latest loaded edition of its file lists under "removed".
 * @returns {Map<string, { file: string, edition: string }>} profileId -> the file that removed it
 */
export function removedProfileIds(filesSlice) {
    const out = new Map();
    for (const f of Object.values(filesSlice?.profiles ?? {})) {
        for (const id of f.removed ?? []) out.set(`${profilesFileKey(f)}\u0000${id}`, { file: f.name || f.id || 'a profiles file', edition: f.edition ?? '' });
    }
    return out;
}
