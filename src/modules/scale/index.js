// Scale / space / body module. Phase 2 builds its first piece, the body math (body.js); Phase 4b
// extends it (comparisons for whoever is present, what fits where, visibility, movement notes).
// Other modules read its results through the registry's derive hook, never by importing it.

import { effectivePlan, plainPlan } from '../../core/cast/basis.js';
import { basisForValues } from '../../core/cast/roll.js';
import { measure } from './body.js';

// Body settings worked out from the chat's cast for characters that carry none of their own
// (your persona, NPCs you paste in, extras): cached per cast and per set of values.
const liveBasis = new WeakMap();
function basisFromCast(cast, fields) {
    let byKey = liveBasis.get(cast);
    if (!byKey) { byKey = new Map(); liveBasis.set(cast, byKey); }
    const key = JSON.stringify(Object.entries(fields ?? {}).filter(([k]) => k !== 'body_variation').map(([k, f]) => [k, f?.value]));
    if (!byKey.has(key)) {
        if (byKey.size > 500) byKey.clear();
        byKey.set(key, basisForValues(cast, null, fields ?? {}));
    }
    return byKey.get(key);
}

/**
 * The body plan a character is measured with: from the cast version it was rolled with (its
 * snapshot), or else the chat's cast. Its own body settings (basis) are applied.
 * @param {object} character  a Character Object
 * @param {{ cast?: object|null, snapshots?: object }} ctx
 */
export function planForCharacter(character, ctx = {}) {
    const planId = String(character?.fields?.body_plan?.value ?? '').trim();
    if (!planId) return null;
    const findIn = plans => plans?.[planId] ?? Object.values(plans ?? {}).find(p => p.id.toLowerCase() === planId.toLowerCase() || String(p.name).toLowerCase() === planId.toLowerCase()) ?? null;
    const snap = character.castRef?.hash ? ctx.snapshots?.[character.castRef.hash] : null;
    let plain = snap ? findIn(snap.bodyPlans) : null;
    if (!plain && ctx.cast) {
        const bp = findIn(ctx.cast.bodyPlans);
        if (bp) plain = plainPlan(bp);
    }
    if (!plain) return null;
    // A character rolled or joined from a cast keeps its own body settings (cast edits reach it only
    // through "Update to current cast"). One without (persona, pasted NPCs, extras) follows the
    // chat's cast: a red fox persona gets the red fox's settings.
    const basis = character.basis ?? (!character.castRef?.hash && ctx.cast ? basisFromCast(ctx.cast, character.fields) : null);
    return effectivePlan(plain, basis);
}

export const scaleModule = {
    id: 'scale',
    version: 1,
    name: 'Scale and body',
    initialState: () => ({}),
    /** Body math for a plan and a set of values (the dice use it to keep rolls inside bounds). */
    measure(plan, fields) {
        return measure(plan, fields);
    },
    /** Body measurements for one character, worked out now (never stored). */
    derive(character, ctx) {
        const plan = planForCharacter(character, ctx);
        if (!plan) return null;
        const body = measure(plan, character.fields);
        return body ? { plan: plan.id, planName: plan.name, ...body } : null;
    },
};
