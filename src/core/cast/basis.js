// What a character keeps from the cast it was rolled with (addendum of 2026-12-11): editing or
// updating a cast never changes existing characters until the user re-rolls or updates them.
//
// - A cast SNAPSHOT holds the cast's trait rules and body plans in plain JSON. It is stored once
//   per cast version in the chat's metadata (keyed by the cast's hash), so characters rolled from
//   the same version share it.
// - A character's BASIS holds only what is its own: the body settings of the entries it rolled
//   (species `data.body`, absolute) and its modifiers' body multipliers.
// - effectivePlan(snapshot plan, basis) gives the parameters the Scale module computes with.
//
// Pure; no SillyTavern imports.

import { normalizeFieldName } from '../fields.js';
import { isPlainObject } from '../util.js';

/** A cast's trait rules, in the shape `fieldRule()` reads. */
export function rulesBasis(cast) {
    const fields = {};
    for (const t of Object.values(cast.traits)) {
        if (t.type === 'hidden') continue;
        fields[t.key] = t.rule === 'changeable' ? { kind: 'changeable' } : { kind: 'fixed', event: t.rule === 'event' };
    }
    return { defaultKind: 'fixed', defaultEvent: false, fields };
}

/** A body plan as plain JSON (formulas and postures as text). */
export function plainPlan(bp) {
    const dims = {};
    for (const [k, d] of Object.entries(bp.dims)) {
        dims[k] = { ratio: d.ratio, of: d.of, fraction: d.fraction, formula: d.formulaText, variation: d.variation };
    }
    const postures = {};
    for (const [p, axes] of Object.entries(bp.postures)) {
        postures[p] = Object.fromEntries(Object.entries(axes).map(([a, x]) => [a, x.text]));
    }
    return {
        id: bp.id,
        name: bp.name,
        from: bp.from,
        fromDimension: bp.fromDimension ?? 'mass',
        density: bp.density,
        exponent: bp.exponent,
        height: bp.height,
        dims,
        postures,
        limits: { ...bp.limits },
        capabilities: JSON.parse(JSON.stringify(bp.capabilities)),
        movement: bp.movement,
        locations: JSON.parse(JSON.stringify(bp.locations)),
    };
}

/** The part of a cast that characters keep: rules and body plans. */
export function castSnapshot(cast, hash) {
    return {
        cast: cast.id,
        name: cast.name,
        edition: cast.edition,
        hash: hash ?? null,
        rules: rulesBasis(cast),
        bodyPlans: Object.fromEntries(Object.entries(cast.bodyPlans).map(([id, bp]) => [id, plainPlan(bp)])),
    };
}

/**
 * A character's own body settings: `data.body` of the entries it rolled (later entries win; keys
 * that name a body plan apply only to that plan) and its modifiers' multipliers (they multiply).
 * @param {object} cast
 * @param {object[]} bodyData   data.body objects, in pick order
 * @param {object[]} modifiers  modifier objects from the cast
 */
export function bodyBasis(cast, bodyData = [], modifiers = []) {
    const overrides = { all: emptyOverride(), plans: {} };
    for (const b of bodyData) {
        if (!isPlainObject(b)) continue;
        mergeOverride(overrides.all, b);
        for (const [k, v] of Object.entries(b)) {
            if (cast.bodyPlans[k] && isPlainObject(v)) {
                overrides.plans[k] = overrides.plans[k] ?? emptyOverride();
                mergeOverride(overrides.plans[k], v);
            }
        }
    }
    const multipliers = { density: 1, dims: {} };
    for (const m of modifiers) {
        multipliers.density *= m.body?.density ?? 1;
        for (const [k, f] of Object.entries(m.body?.dims ?? {})) multipliers.dims[k] = (multipliers.dims[k] ?? 1) * f;
    }
    return { overrides: prune(overrides), multipliers: multipliers.density === 1 && !Object.keys(multipliers.dims).length ? null : multipliers };
}

function emptyOverride() {
    return { density: null, exponent: null, variation: null, dims: {} };
}

function mergeOverride(into, b) {
    if (typeof b.density === 'number') into.density = b.density;
    if (typeof b.exponent === 'number') into.exponent = b.exponent;
    if (typeof b.variation === 'number') into.variation = b.variation;
    if (isPlainObject(b.dimensions)) {
        for (const [dn, dv] of Object.entries(b.dimensions)) {
            if (!isPlainObject(dv)) continue;
            const k = normalizeFieldName(dn);
            into.dims[k] = { ...(into.dims[k] ?? {}), ...dv };
        }
    }
}

function isEmptyOverride(o) {
    return !o || (o.density === null && o.exponent === null && o.variation === null && !Object.keys(o.dims).length);
}

function prune(overrides) {
    const plans = {};
    for (const [k, v] of Object.entries(overrides.plans)) if (!isEmptyOverride(v)) plans[k] = v;
    if (isEmptyOverride(overrides.all) && !Object.keys(plans).length) return null;
    return { all: overrides.all, plans };
}

/**
 * The parameters to compute a character's body with: the plan (from the character's cast
 * snapshot, or the chat's cast) with the character's overrides and multipliers applied.
 * @param {object} plan   a plainPlan()
 * @param {{ overrides?: object|null, multipliers?: object|null }} [basis]
 */
export function effectivePlan(plan, basis = null) {
    if (!plan) return null;
    const layers = [basis?.overrides?.all, basis?.overrides?.plans?.[plan.id]].filter(Boolean);
    const mult = basis?.multipliers ?? { density: 1, dims: {} };
    let density = plan.density;
    let exponent = plan.exponent;
    let varScale = null;
    const dimOver = {};
    for (const o of layers) {
        if (o.density !== null && o.density !== undefined) density = o.density;
        if (o.exponent !== null && o.exponent !== undefined) exponent = o.exponent;
        if (o.variation !== null && o.variation !== undefined) varScale = o.variation;
        for (const [k, v] of Object.entries(o.dims ?? {})) dimOver[k] = { ...(dimOver[k] ?? {}), ...v };
    }
    const dims = {};
    for (const [k, d] of Object.entries(plan.dims)) {
        const o = dimOver[k] ?? {};
        dims[k] = {
            ratio: d.ratio !== null && d.ratio !== undefined ? (o.ratio ?? d.ratio) : null,
            of: d.of ?? null,
            fraction: d.fraction !== null && d.fraction !== undefined ? (o.fraction ?? d.fraction) : null,
            formula: d.formula ?? null,
            mult: mult.dims?.[k] ?? 1,
            variation: o.variation ?? (varScale !== null ? Math.min(0.99, d.variation * varScale) : d.variation),
        };
    }
    return { ...plan, density: density * (mult.density ?? 1), exponent, dims };
}
