// Reading a patch (REQUIREMENTS.md U-2, U-4, U-5b, U-13, U-15, S-9). Pure.
//
// Each field of the utility call's JSON goes to the module that owns it (src/core/reserved.js
// PATCH_FIELDS). The module checks every item on its own and returns changes, roll requests and plain-
// English notes; an invalid item is dropped and logged alone (U-5b). A field no built module reads (a
// field of a later phase, or a word that isn't a patch field) is dropped and logged.

import { PATCH_FIELDS } from '../reserved.js';
import { builtFields } from './input.js';

/**
 * @param {object} patch   the parsed JSON object
 * @param {object} p
 * @param {import('../registry.js').Registry} p.registry
 * @param {Set<string>} p.enabled   module ids on for this chat
 * @param {object} p.ctx            what the readers need: state, cast, castHash, setting, library, rng, at
 * @returns {{ changes: object[], requests: object[], notes: Array<{ level, field, text }>, fields: string[] }}
 */
export function readPatch(patch, { registry, enabled, ctx }) {
    const out = { changes: [], requests: [], notes: [], fields: [] };
    const built = new Map(builtFields(registry, enabled).map(f => [f.field, f]));
    const fieldCtx = { ...ctx, patch, registry };
    for (const [field, value] of Object.entries(patch)) {
        const f = built.get(field);
        if (!f) {
            const def = PATCH_FIELDS[field];
            let why;
            if (!def) why = `"${field}" isn't a patch field, so it was left out.`;
            else if (!def.built) why = `"${field}" (${def.us}) isn't built yet, so it was left out.`;
            else {
                const mod = registry.get(def.owner);
                why = mod ? `"${field}" was left out: ${mod.name ?? mod.id} is switched off for this chat.` : `"${field}" was left out: its module isn't installed.`;
            }
            out.notes.push({ level: 'info', field, text: why });
            continue;
        }
        out.fields.push(field);
        let r;
        try {
            r = f.read(value, fieldCtx) ?? {};
        } catch (e) {
            out.notes.push({ level: 'warn', field, text: `"${field}" could not be read (${e.message}), so it was left out.` });
            continue;
        }
        for (const c of r.changes ?? []) out.changes.push({ module: c.module ?? f.module, type: c.type, data: c.data, origin: c.origin ?? 'reading' });
        for (const q of r.requests ?? []) out.requests.push({ module: q.module ?? f.module, type: q.type, data: q.data });
        for (const n of r.notes ?? []) out.notes.push({ level: n.level ?? 'info', field, text: n.text });
    }
    return out;
}
