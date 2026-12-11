// The body math: the first piece of the Scale / space / body module (decided 2026-12-11).
// Works out a character's body dimensions and posture footprints from the inputs the dice store
// (weight, body plan, per-character variation) and the body-plan parameters in the cast.
// Results are computed whenever needed and never stored, so a fix here, or a change event on
// weight, reaches every character. Pure; no SillyTavern imports. Phase 4b extends this module.
//
// Math (docs/phase-2-design.md §1.5):
//   base size s = (weight / density) ^ exponent      weight in kg, density in kg/L, s in dm
//                 (a plan driven by a length uses s = length in dm ^ exponent, exponent default 1)
//   ratio dimension    = ratio x s x 10 x (1 + v) x multiplier            (cm)
//   "of" dimension     = fraction x that dimension x (1 + v) x multiplier (cm)
//   formula dimension  = the formula (cm, kg) x multiplier
// v is the character's rolled variation for that dimension. A value written for the character
// (persona block, hand-written NPC) beats the computed one, and when weight is missing it sets
// the base size, so a persona with only a height still gets every other dimension.

import { compileExpr, evalExpr } from '../../core/cast/expr.js';

const DEFAULT_EXPONENT = 1 / 3;

/**
 * @param {object} plan  an effectivePlan() (plain plan with the character's overrides applied)
 * @param {object} inputs
 * @param {number|null} inputs.driver     the plan's "from" value in kg (mass) or cm (length), or null
 * @param {Object<string, number>} [inputs.variation]  rolled variation per dimension
 * @param {Object<string, number>} [inputs.authored]   dimensions written for the character, in cm
 * @returns {{ ok: boolean, dims: Object<string, number>, height: number|null, postures: object,
 *             base: number|null, driver: number|null, estimated: boolean, from: string|null, notes: string[] }}
 */
export function deriveBody(plan, inputs = {}) {
    const notes = [];
    const out = { ok: false, dims: {}, height: null, postures: {}, base: null, driver: null, estimated: false, from: null, notes };
    if (!plan) {
        notes.push('No body plan, so no body measurements.');
        return out;
    }
    const variation = inputs.variation ?? {};
    const authored = cleanAuthored(inputs.authored, plan);
    const exponent = plan.exponent ?? (plan.fromDimension === 'length' ? 1 : DEFAULT_EXPONENT);
    const density = plan.density ?? 1;
    const vOf = k => clampVariation(variation[k]);

    // Base size: from the driver, or worked back from a written dimension.
    let base = null;
    let driver = Number.isFinite(inputs.driver) && inputs.driver > 0 ? inputs.driver : null;
    if (driver !== null) {
        base = plan.fromDimension === 'length' ? (driver / 10) ** exponent : (driver / density) ** exponent;
        out.from = plan.from;
    } else {
        for (const k of Object.keys(authored)) {
            const s = baseFromDimension(plan, k, authored[k], vOf, new Set());
            if (s !== null) {
                base = s;
                out.from = k;
                break;
            }
        }
        if (base !== null && exponent > 0) {
            driver = plan.fromDimension === 'length' ? 10 * base ** (1 / exponent) : density * base ** (1 / exponent);
            out.estimated = true;
        }
    }
    out.base = base;
    out.driver = driver;

    // Dimensions, each after the ones it depends on; written values win.
    const done = {};
    const visiting = new Set();
    const lookup = name => {
        if (name === 'weight' || name === plan.from) return driver ?? NaN;
        if (name === 'density') return density;
        if (plan.dims[name]) return dim(name);
        return NaN;
    };
    const dim = (k) => {
        if (k in done) return done[k];
        if (k in authored) return (done[k] = authored[k]);
        if (visiting.has(k)) return NaN;
        visiting.add(k);
        const d = plan.dims[k];
        let n = NaN;
        if (d.formula) {
            const c = compileExpr(d.formula);
            n = c.ok ? evalExpr(c.tree, lookup) * (d.mult ?? 1) : NaN;
        } else if (d.ratio !== null && d.ratio !== undefined) {
            n = base === null ? NaN : d.ratio * base * 10 * (1 + vOf(k)) * (d.mult ?? 1);
        } else if (d.of) {
            n = d.fraction * dim(d.of) * (1 + vOf(k)) * (d.mult ?? 1);
        }
        visiting.delete(k);
        return (done[k] = n);
    };
    for (const k of Object.keys(plan.dims)) {
        const n = dim(k);
        if (Number.isFinite(n) && n > 0) out.dims[k] = n;
    }
    if (!Object.keys(out.dims).length) {
        notes.push(`No weight or written measurements, so ${plan.name ?? plan.id} sizes can't be worked out.`);
        return out;
    }
    out.height = plan.height && out.dims[plan.height] !== undefined ? out.dims[plan.height] : null;

    // Posture footprints.
    for (const [p, axes] of Object.entries(plan.postures ?? {})) {
        const fp = {};
        let ok = true;
        for (const [axis, text] of Object.entries(axes)) {
            const c = compileExpr(text);
            const n = c.ok ? evalExpr(c.tree, name => out.dims[name] ?? NaN) : NaN;
            if (!Number.isFinite(n) || n <= 0) ok = false;
            else fp[axis] = n;
        }
        if (ok) out.postures[p] = fp;
    }
    out.ok = true;
    return out;
}

/** Work the base size back from a written dimension, following "of" links up to a ratio. */
function baseFromDimension(plan, k, value, vOf, seen) {
    if (seen.has(k)) return null;
    seen.add(k);
    const d = plan.dims[k];
    if (!d || !(value > 0)) return null;
    if (d.ratio !== null && d.ratio !== undefined && !d.formula) {
        return value / (d.ratio * 10 * (1 + vOf(k)) * (d.mult ?? 1));
    }
    if (d.of && d.fraction) {
        return baseFromDimension(plan, d.of, value / (d.fraction * (1 + vOf(k)) * (d.mult ?? 1)), vOf, seen);
    }
    return null;
}

function cleanAuthored(authored, plan) {
    const out = {};
    for (const [k, v] of Object.entries(authored ?? {})) {
        const key = k === 'height' && plan.height ? plan.height : k;
        if (plan.dims[key] && Number.isFinite(v) && v > 0) out[key] = v;
    }
    return out;
}

function clampVariation(v) {
    return Number.isFinite(v) ? Math.max(-0.99, Math.min(0.99, v)) : 0;
}

/**
 * The inputs for deriveBody from a character's fields: the driver (weight), the rolled variation
 * and any dimension written for the character (persona block, hand-written NPC).
 * @param {object} plan    an effectivePlan()
 * @param {object} fields  trait -> { value, unit?, metric? }
 */
export function inputsFromFields(plan, fields) {
    const f = fields ?? {};
    const driverField = f[plan.from];
    let driver = null;
    if (driverField) {
        const n = driverField.metric ?? (typeof driverField.value === 'number' ? driverField.value : Number(driverField.value));
        if (Number.isFinite(n) && n > 0) driver = n;
    }
    const variation = f.body_variation?.value && typeof f.body_variation.value === 'object' ? f.body_variation.value : {};
    const authored = {};
    for (const k of [...Object.keys(plan.dims), 'height']) {
        const e = f[k];
        if (!e || e.metric === undefined) continue;
        if (e.metricUnit && e.metricUnit !== 'cm') continue;
        authored[k] = e.metric;
    }
    return { driver, variation, authored };
}

/** deriveBody from a plan and a character's fields. */
export function measure(plan, fields) {
    if (!plan) return null;
    return deriveBody(plan, inputsFromFields(plan, fields));
}
