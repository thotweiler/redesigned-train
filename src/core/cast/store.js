// Installed casts. The files themselves live wherever the host keeps them (in SillyTavern: user
// files, see docs/sillytavern-notes.md §16); only a small index is kept in the settings.
// Compiled casts are cached by hash. Pure apart from the io object it is given.
//
// io = {
//   readIndex(): object                       { [castId]: IndexEntry }
//   writeIndex(index): Promise<void>
//   readFile(name): Promise<string>
//   writeFile(name, text): Promise<void>
//   deleteFile(name): Promise<void>
// }
// IndexEntry = { id, name, edition, file, hash, size, importedAt, counts, format }

import { fingerprint } from '../util.js';
import { loadCast } from './load.js';

export function castHash(text) {
    return fingerprint(text);
}

export function castFileName(id, hash) {
    return `story-engine-cast-${id}-${String(hash).slice(0, 8)}.json`.replace(/[^a-zA-Z0-9_\-.]/g, '-');
}

export class CastStore {
    constructor(io) {
        this.io = io;
        this.cache = new Map(); // hash -> loadCast() result
    }

    index() {
        const idx = this.io.readIndex();
        return idx && typeof idx === 'object' ? idx : {};
    }

    list() {
        return Object.values(this.index()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    }

    get(id) {
        return this.index()[id] ?? null;
    }

    /**
     * Check a cast file and install it (replacing an older version with the same id).
     * Errors refuse the import; warnings don't.
     * @returns {Promise<{ ok: boolean, id?: string, name?: string, hash?: string, problems: object[], refused?: string, replaced?: boolean }>}
     */
    async import(text) {
        const r = loadCast(text);
        if (r.refused) return { ok: false, problems: r.problems, refused: r.refused };
        if (!r.ok) return { ok: false, problems: r.problems, refused: 'The cast has errors (listed below), so it was not installed. Fix them and import it again.' };
        const hash = castHash(text);
        const cast = r.cast;
        const idx = this.index();
        const prev = idx[cast.id] ?? null;
        const file = castFileName(cast.id, hash);
        if (!prev || prev.hash !== hash) await this.io.writeFile(file, text);
        idx[cast.id] = {
            id: cast.id,
            name: cast.name,
            edition: cast.edition,
            file,
            hash,
            size: text.length,
            importedAt: new Date().toISOString(),
            counts: cast.counts,
            format: cast.format,
        };
        await this.io.writeIndex(idx);
        if (prev && prev.file !== file) {
            try { await this.io.deleteFile(prev.file); } catch { /* an old file left behind is harmless */ }
        }
        this.cache.set(hash, r);
        return { ok: true, id: cast.id, name: cast.name, hash, problems: r.problems, replaced: Boolean(prev && prev.hash !== hash) };
    }

    /**
     * Load the installed version of a cast.
     * @param {string} id
     * @param {string|null} wantedHash  the version a chat chose; a different installed version is
     *   used anyway, with `updated: true`
     * @returns {Promise<{ ok: boolean, cast?: object, hash?: string, entry?: object, problems?: object[], refused?: string, updated?: boolean }>}
     */
    async load(id, wantedHash = null) {
        const entry = this.get(id);
        if (!entry) return { ok: false, refused: `The cast "${id}" isn't installed. Import it in the Story Engine panel (Cast file).` };
        let r = this.cache.get(entry.hash);
        if (!r) {
            let text;
            try {
                text = await this.io.readFile(entry.file);
            } catch (e) {
                return { ok: false, refused: `The cast file for "${entry.name}" couldn't be read (${e.message}). Import it again.` };
            }
            r = loadCast(text);
            this.cache.set(entry.hash, r);
        }
        if (r.refused || !r.ok) return { ok: false, refused: r.refused ?? `The installed "${entry.name}" has errors. Import a fixed version.`, problems: r.problems };
        return { ok: true, cast: r.cast, hash: entry.hash, entry, problems: r.problems, updated: Boolean(wantedHash && wantedHash !== entry.hash) };
    }

    async remove(id) {
        const idx = this.index();
        const prev = idx[id];
        if (!prev) return false;
        delete idx[id];
        await this.io.writeIndex(idx);
        try { await this.io.deleteFile(prev.file); } catch { /* ignore */ }
        this.cache.delete(prev.hash);
        return true;
    }
}

/** An io object that keeps everything in memory (tests, the validator's previews). */
export function memoryCastIO() {
    let index = {};
    const files = new Map();
    return {
        files,
        readIndex: () => index,
        writeIndex: async (i) => { index = JSON.parse(JSON.stringify(i)); },
        readFile: async (n) => {
            if (!files.has(n)) throw new Error('not found');
            return files.get(n);
        },
        writeFile: async (n, t) => { files.set(n, t); },
        deleteFile: async (n) => { files.delete(n); },
    };
}
