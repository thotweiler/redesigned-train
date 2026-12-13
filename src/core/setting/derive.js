// Derivations and rolled open fields (REQUIREMENTS.md F-22, F-23).
//
// A setting file sets or multiplies a core input from one open-field value, never by a formula
// (F-22): { field, is, op: 'set'|'multiply', target, value, surface }. Derivations change only values
// the dice or a space kind produced; a value written in a profile is used as written (the builder's
// reading, asked of the project's owner on 2026-12-13; docs/decisions.md).
//
// Open fields are flavor: the narrator invents them unless the file rolls them (F-23). A file's
// open field is one of { roll }, { value }, { options } or { text }; only { roll } is rolled.
//
// Pure, no SillyTavern imports: bundled into the standalone validator.

import { normalizeFieldName } from '../fields.js';

/** The derivations whose open-field value matches (case and spacing ignored). */
export function matchingDerivations(derive, openValues) {
    const norm = v => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const vals = {};
    for (const [k, v] of Object.entries(openValues ?? {})) vals[normalizeFieldName(k)] = v;
    return (derive ?? []).filter(d => vals[d.field] !== undefined && vals[d.field] !== null && norm(vals[d.field]) === norm(d.is));
}

/**
 * Apply derivations to core input values, in the order the file lists them.
 * @param {Array} derive          derivations from loadSetting()
 * @param {object} openValues     open field values of this space or character: { field: value }
 * @param {object} values         core input values: { floorLength, ceilingHeight, weight, light, surfaces: [{ name, loadLimit }], ... }
 * @param {Set<string>|string[]} written  core inputs the profile writes itself (left as written)
 * @returns {{ values: object, applied: Array, skipped: Array }}
 *   applied/skipped entries: { field, is, op, target, value, surface, reason? }
 */
export function applyDerivations(derive, openValues, values, written = []) {
    const out = structuredClone(values ?? {});
    const wrote = new Set(written);
    const applied = [];
    const skipped = [];
    for (const d of matchingDerivations(derive, openValues)) {
        if (d.target === 'loadLimit') {
            const surfaces = out.surfaces ?? [];
            const s = surfaces.find(x => x.name === d.surface);
            if (!s) { skipped.push({ ...d, reason: `no surface called "${d.surface}"` }); continue; }
            if (wrote.has(`loadLimit:${d.surface}`) || wrote.has('surfaces')) { skipped.push({ ...d, reason: 'written in the profile' }); continue; }
            s.loadLimit = d.op === 'set' ? d.value : s.loadLimit * d.value;
            applied.push(d);
            continue;
        }
        if (wrote.has(d.target)) { skipped.push({ ...d, reason: 'written in the profile' }); continue; }
        if (d.op === 'set') {
            out[d.target] = d.value;
            applied.push(d);
        } else if (typeof out[d.target] === 'number') {
            out[d.target] = out[d.target] * d.value;
            applied.push(d);
        } else skipped.push({ ...d, reason: 'there is no value to multiply' });
    }
    return { values: out, applied, skipped };
}

/**
 * Roll a file's open fields (F-23): { roll } fields get a weighted pick, { value } fields their fixed
 * value; { options } and { text } fields stay empty: the narrator, or a profile, fills them.
 * @param {object} specs   { key: { name, roll?, value?, options?, text? } }
 * @param {() => number} rng
 * @param {object} [given] values already written (kept as written)
 * @returns {Object<string, { value: string, how: 'given'|'rolled'|'fixed' }>}
 */
export function rollOpenFields(specs, rng, given = {}) {
    const out = {};
    for (const [k, v] of Object.entries(given ?? {})) out[normalizeFieldName(k)] = { value: String(v), how: 'given' };
    for (const [key, spec] of Object.entries(specs ?? {})) {
        if (out[key]) continue;
        if (spec.roll) {
            const total = spec.roll.reduce((a, e) => a + e.weight, 0);
            let r = rng() * total;
            let pick = spec.roll[spec.roll.length - 1].value;
            for (const e of spec.roll) {
                r -= e.weight;
                if (r < 0) { pick = e.value; break; }
            }
            out[key] = { value: pick, how: 'rolled' };
        } else if (spec.value !== undefined) out[key] = { value: spec.value, how: 'fixed' };
    }
    return out;
}
