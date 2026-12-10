// Small shared helpers. No SillyTavern imports anywhere in src/core.

/** Fast non-cryptographic 53-bit string hash, returned as base36. Used for text fingerprints. */
export function fingerprint(text) {
    const str = String(text ?? '');
    let h1 = 0xdeadbeef ^ str.length;
    let h2 = 0x41c6ce57 ^ str.length;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Seeded PRNG (mulberry32). Returns a function giving floats in [0, 1). */
export function seededRng(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Default RNG: crypto-backed where available. */
export function defaultRng() {
    const c = globalThis.crypto;
    if (c && typeof c.getRandomValues === 'function') {
        const buf = new Uint32Array(1);
        return () => {
            c.getRandomValues(buf);
            return buf[0] / 4294967296;
        };
    }
    return Math.random;
}

const ID_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/** Random short id with a prefix, e.g. makeId('c', rng) -> "c_k3f9x2". */
export function makeId(prefix, rng, length = 6) {
    let out = '';
    for (let i = 0; i < length; i++) {
        out += ID_ALPHABET[Math.floor(rng() * ID_ALPHABET.length)];
    }
    return `${prefix}_${out}`;
}

export function clone(value) {
    return value === undefined ? undefined : structuredClone(value);
}

export function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Integer in [min, max] from an rng. */
export function rollInt(rng, min, max) {
    return min + Math.floor(rng() * (max - min + 1));
}
