// Installed casts (and, with other options, setting files: REQUIREMENTS.md F-3a). The files
// themselves live wherever the host keeps them (in SillyTavern: user files, see
// docs/sillytavern-notes.md §16); only a small index is kept in the settings.
// Compiled files are cached by hash. Pure apart from the io object it is given.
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

export function settingFileName(id, hash) {
    return `story-engine-setting-${id}-${String(hash).slice(0, 8)}.json`.replace(/[^a-zA-Z0-9_\-.]/g, '-');
}

/**
 * @param {object} io
 * @param {{ load?: Function, pick?: Function, fileName?: Function, label?: string, where?: string }} [opts]
 *   load: the file's loader (loadCast or loadSetting); pick: its result's object; label: "cast" or
 *   "setting file", used in messages; where: the panel section to import it in.
 */
export class CastStore {
    constructor(io, opts = {}) {
        this.io = io;
        this.cache = new Map(); // hash -> loader result
        this.loader = opts.load ?? loadCast;
        this.pick = opts.pick ?? (r => r.cast);
        this.fileName = opts.fileName ?? castFileName;
        this.label = opts.label ?? 'cast';
        this.where = opts.where ?? 'Cast file';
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
        const r = this.loader(text);
        if (r.refused) return { ok: false, problems: r.problems, refused: r.refused };
        if (!r.ok) return { ok: false, problems: r.problems, refused: `The ${this.label} has errors (listed below), so it was not installed. Fix them and import it again.` };
        const hash = castHash(text);
        const cast = this.pick(r);
        const idx = this.index();
        const prev = idx[cast.id] ?? null;
        const file = this.fileName(cast.id, hash);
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
        if (!entry) return { ok: false, refused: `The ${this.label} "${id}" isn't installed. Import it in the Story Engine panel (${this.where}).` };
        let r = this.cache.get(entry.hash);
        if (!r) {
            let text;
            try {
                text = await this.io.readFile(entry.file);
            } catch (e) {
                return { ok: false, refused: `The ${this.label} file for "${entry.name}" couldn't be read (${e.message}). Import it again.` };
            }
            r = this.loader(text);
            this.cache.set(entry.hash, r);
        }
        if (r.refused || !r.ok) return { ok: false, refused: r.refused ?? `The installed "${entry.name}" has errors. Import a fixed version.`, problems: r.problems };
        const obj = this.pick(r);
        return { ok: true, cast: obj, setting: obj, hash: entry.hash, entry, problems: r.problems, updated: Boolean(wantedHash && wantedHash !== entry.hash) };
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
