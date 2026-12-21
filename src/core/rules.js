// Which trait rule applies to a character (approved 2026-12-11, "the chat's rule wins").
// Layers, lowest to highest:
//   built-in defaults
//   -> the cast's rules as the character got them (its cast snapshot; or the chat's cast for
//      characters with no snapshot, such as the persona and hand-written NPCs)
//   -> the character's own overrides (roster change character.rules)
//   -> the chat's overrides (header settings.fieldRules)
// Presets never set rules.

import { DEFAULT_FIELD_RULES, mergeFieldRules } from './fields.js';

/**
 * @param {object} p
 * @param {object} p.state          the state being rebuilt (characters are read when asked)
 * @param {object} [p.snapshots]    header snapshots by cast hash
 * @param {object|null} [p.castRules]  rules of the chat's current cast (snapshot shape), or null
 * @param {object|null} [p.chatRules]  the chat's overrides, or null
 * @returns {{ base: object, rulesFor: (charId: string) => object }}
 */
export function makeRules({ state, snapshots = {}, castRules = null, chatRules = null }) {
    const base = mergeFieldRules(mergeFieldRules(DEFAULT_FIELD_RULES, castRules), chatRules);
    // Most characters have no rules of their own, so their rules depend only on their cast's: worked out once
    // per cast rules object (rules are never changed in place, so a shared result is safe).
    const byCast = new Map();
    const rulesFor = (charId) => {
        const c = state?.roster?.characters?.[charId];
        if (!c) return base;
        const fromCast = (c.castRef?.hash && snapshots[c.castRef.hash]?.rules) || castRules;
        if (!c.rules?.fields || !Object.keys(c.rules.fields).length) {
            const key = fromCast ?? null;
            if (!byCast.has(key)) byCast.set(key, mergeFieldRules(mergeFieldRules(DEFAULT_FIELD_RULES, fromCast), chatRules));
            return byCast.get(key);
        }
        let r = mergeFieldRules(DEFAULT_FIELD_RULES, fromCast);
        if (c.rules?.fields && Object.keys(c.rules.fields).length) r = mergeFieldRules(r, { fields: c.rules.fields });
        return mergeFieldRules(r, chatRules);
    };
    return { base, rulesFor };
}

/** The rules in effect for a character, for code that has a rebuild context. */
export function rulesOf(ctx, charId) {
    return typeof ctx?.rulesFor === 'function' ? ctx.rulesFor(charId) : ctx.rules;
}
