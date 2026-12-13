// Where is the scene? Matching a HUD Location to a space and a region (REQUIREMENTS.md SP-3, SP-3a,
// SP-4, SP-9a). Exact matching only, never fuzzy. Pure, no SillyTavern imports.
//
// 1. The Location is split on " - " (also an en or em dash with spaces around it), "," and "/".
// 2. Each part is normalized: lowercase, apostrophes removed ("Neighbor's" -> "neighbors"), every other
//    punctuation mark becomes a space, a leading "the", "a" or "an" is removed.
// 3. Candidates are the parts and every run of neighbouring parts joined by a space, so a name that
//    has a comma or a dash in it still matches whole ("Los Angeles, California").
// 4. Spaces first: the longest candidate that is exactly a library space's name or alias wins; with
//    none, the longest that is exactly the name of a place this chat already improvised.
// 5. Then regions, among the parts the space didn't use: the longest candidate that is exactly a
//    region's name, alias or district.
// 6. A Location with no space: if only a region is left, the region's outdoor space kind; otherwise
//    the longest space kind match word found as whole words in the parts that are left (a space
//    kind's name is always one of its match words); otherwise it waits for a pick (SP-4).

/** Split a Location into parts: [{ raw, norm }], empty parts left out. */
export function splitLocation(text) {
    return String(text ?? '')
        .split(/\s+[-–—]+\s+|,|\//)
        .map(raw => ({ raw: raw.trim(), norm: normalizePlace(raw) }))
        .filter(p => p.norm);
}

/** One name or part, normalized (SP-3a). */
export function normalizePlace(text) {
    return String(text ?? '')
        .toLowerCase()
        .replace(/['‘’`]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .replace(/^(the|a|an)\s+/, '')
        .trim();
}

/** A name as a match key: every part normalized and joined (so "Los Angeles, California" works). */
export function placeKey(text) {
    return splitLocation(text).map(p => p.norm).join(' ');
}

/** Every run of neighbouring parts (among the indexes allowed), longest text first. */
function runs(parts, allowed) {
    const out = [];
    for (let i = 0; i < parts.length; i++) {
        if (!allowed.has(i)) continue;
        let text = '';
        for (let j = i; j < parts.length && allowed.has(j); j++) {
            text = text ? `${text} ${parts[j].norm}` : parts[j].norm;
            out.push({ from: i, to: j, text });
        }
    }
    return out.sort((a, b) => b.text.length - a.text.length || a.from - b.from);
}

/**
 * Match indexes for a setting and its library (build once per rebuild).
 * @param {object} setting   normalized setting
 * @param {object} library   { id: space } library spaces
 * @returns {{ spaces: Map<string, string>, regions: Map<string, string>, kindWords: Array<{ word, kind, order }> }}
 */
export function placeIndex(setting, library) {
    const spaces = new Map();
    for (const sp of Object.values(library ?? {})) {
        for (const n of [sp.name, ...(sp.aliases ?? [])]) {
            const k = placeKey(n);
            if (k && !spaces.has(k)) spaces.set(k, sp.id);
        }
    }
    const regions = new Map();
    for (const r of Object.values(setting?.regions ?? {})) {
        for (const n of [r.name, ...(r.aliases ?? []), ...(r.districts ?? [])]) {
            const k = placeKey(n);
            if (k && !regions.has(k)) regions.set(k, r.id);
        }
    }
    const kindWords = [];
    Object.values(setting?.spaceKinds ?? {}).forEach((k, order) => {
        for (const w of new Set([k.name, ...(k.matchWords ?? [])].map(normalizePlace).filter(Boolean))) kindWords.push({ word: w, kind: k.id, order });
    });
    kindWords.sort((a, b) => b.word.length - a.word.length || a.order - b.order);
    return { spaces, regions, kindWords };
}

const hasWords = (text, word) => ` ${text} `.includes(` ${word} `);

/**
 * Where a Location is.
 * @param {string} location
 * @param {object} index        placeIndex(setting, library)
 * @param {Map<string, object>} improvised   key -> improvised space record (this chat's, so far)
 * @param {object} setting
 * @returns {{
 *   parts: string[],
 *   space: { type: 'library', id } | { type: 'improvised', key } | null,
 *   region: string|null,            region the Location names, or null
 *   regionText: string|null,        the words that named it
 *   key: string,                    match key of an improvised place (when space is null)
 *   name: string,                   its name, from the Location
 *   kind: string|null,              its space kind (null: waits for a pick)
 *   kindWord: string|null,          the match word that found it, or "outdoor kind of <region>"
 *   regionOnly: boolean,
 * }}
 */
export function locate(location, index, improvised, setting) {
    const parts = splitLocation(location);
    const all = new Set(parts.map((_, i) => i));
    const out = { parts: parts.map(p => p.norm), space: null, region: null, regionText: null, key: '', name: '', kind: null, kindWord: null, regionOnly: false };
    if (!parts.length) return out;
    let used = null;
    for (const r of runs(parts, all)) {
        if (index.spaces.has(r.text)) { out.space = { type: 'library', id: index.spaces.get(r.text) }; used = r; break; }
    }
    if (!out.space) {
        for (const r of runs(parts, all)) {
            if (improvised.has(r.text)) { out.space = { type: 'improvised', key: r.text }; used = r; break; }
        }
    }
    const left = new Set([...all].filter(i => !used || i < used.from || i > used.to));
    for (const r of runs(parts, left)) {
        if (index.regions.has(r.text)) {
            out.region = index.regions.get(r.text);
            out.regionText = parts.slice(r.from, r.to + 1).map(p => p.raw).join(', ');
            for (let i = r.from; i <= r.to; i++) left.delete(i);
            break;
        }
    }
    if (out.space) return out;
    const rest = [...left].sort((a, b) => a - b);
    if (!rest.length) {
        // Only a region: its open ground (SP-5). One outdoor space per region in a chat.
        const reg = setting?.regions?.[out.region];
        out.regionOnly = true;
        out.key = `region:${out.region}`;
        out.name = reg?.name ?? out.regionText ?? '';
        if (reg?.outdoorKind && setting.spaceKinds?.[reg.outdoorKind]) {
            out.kind = reg.outdoorKind;
            out.kindWord = `the outdoor space kind of ${reg.name}`;
            return out;
        }
        const text = parts.map(p => p.norm).join(' ');
        const hit = index.kindWords.find(w => hasWords(text, w.word));
        if (hit) { out.kind = hit.kind; out.kindWord = hit.word; }
        return out;
    }
    out.key = rest.map(i => parts[i].norm).join(' ');
    out.name = rest.map(i => parts[i].raw).join(', ');
    // An improvised place already in this chat, named alongside a region this time.
    if (improvised.has(out.key)) {
        out.space = { type: 'improvised', key: out.key };
        return out;
    }
    for (const w of index.kindWords) {
        if (rest.some(i => hasWords(parts[i].norm, w.word))) { out.kind = w.kind; out.kindWord = w.word; break; }
    }
    return out;
}
