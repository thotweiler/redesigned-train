// The cast validator's checks beyond reading the file: test rolls, combination checks, the request
// menu, and persona / NPC blocks against the cast. Shared by the standalone validator (handoff)
// and the tests. Pure; the body math is passed in (the Scale module's `measure`).

import { parseBlocks } from '../blocks.js';
import { normalizeFieldName } from '../fields.js';
import { seededRng } from '../util.js';
import { loadCast, whenTraits, listValues } from './load.js';
import { effectivePlan, plainPlan } from './basis.js';
import { rollCharacter } from './roll.js';

export const COMBO_LIMIT = 50000;
export const COMBO_SAMPLE = 20000;
export const ROLLS_PER_KIND = 2000;

/**
 * @param {string|object} input  cast JSON text or object
 * @param {object} opts
 * @param {(plan, fields) => object|null} opts.measure  body math
 * @param {number} [opts.rolls]    test rolls per kind
 * @param {boolean} [opts.combos]  run combination checks
 * @param {number} [opts.seed]
 */
export function checkCast(input, { measure = null, rolls = ROLLS_PER_KIND, combos = true, seed = 1 } = {}) {
    const t0 = Date.now();
    const loaded = loadCast(input);
    const report = { loaded, rolls: [], combos: [], formulas: [], ms: 0 };
    if (!loaded.ok || !loaded.cast) {
        report.ms = Date.now() - t0;
        return report;
    }
    const cast = loaded.cast;
    for (const bp of Object.values(cast.bodyPlans)) {
        for (const k of bp.formulas) report.formulas.push({ plan: bp.id, dimension: k, formula: bp.dims[k].formulaText });
    }
    const rng = seededRng(seed);
    for (const kind of Object.values(cast.kinds)) {
        report.rolls.push(testRolls(cast, kind, rolls, rng, measure));
        if (combos) report.combos.push(comboCheck(cast, kind, rng, measure));
    }
    report.ms = Date.now() - t0;
    return report;
}

/** Roll a kind many times; count every kind of trouble. */
function testRolls(cast, kind, n, rng, measure) {
    const problems = new Map();
    const note = (key, text) => {
        const p = problems.get(key) ?? { count: 0, example: text };
        p.count++;
        problems.set(key, p);
    };
    const names = new Map();
    let bodyChecked = 0;
    for (let i = 0; i < n; i++) {
        const r = rollCharacter(cast, kind.id, { rng, derive: measure, maxTries: 20 });
        for (const t of r.notes) note(shape(t), t);
        const name = r.values.name?.value;
        if (!name) note('no-name', 'No name was rolled.');
        else names.set(String(name).toLowerCase(), (names.get(String(name).toLowerCase()) ?? 0) + 1);
        const planId = String(r.values.body_plan?.value ?? '');
        const bp = cast.bodyPlans[planId];
        if (!bp) {
            note('no-plan', `No body plan was rolled${planId ? ` ("${planId}" isn't one)` : ''}.`);
            continue;
        }
        if (measure) {
            const fields = {};
            for (const [k, v] of Object.entries(r.values)) fields[k] = v;
            const body = measure(effectivePlan(plainPlan(bp), r.basis), fields);
            bodyChecked++;
            if (!body?.ok) note(`body-${planId}`, `${bp.name}: body sizes couldn't be worked out (${body?.notes?.join(' ') || 'no weight'}).`);
            else {
                for (const p of ['standing', 'sitting', 'lying']) if (!body.postures[p]) note(`posture-${planId}-${p}`, `${bp.name}: the ${p} footprint came out zero or negative.`);
                for (const [k, v] of Object.entries(body.dims)) {
                    if (!(v > 0) || v > 100000) note(`dim-${planId}-${k}`, `${bp.name}: ${k.replace(/_/g, ' ')} came out as ${Math.round(v)} cm.`);
                }
            }
        }
    }
    const repeats = [...names.values()].filter(c => c > 1).length;
    return {
        kind: kind.id,
        name: kind.name,
        rolls: n,
        uniqueNames: names.size,
        repeatedNames: repeats,
        bodyChecked,
        problems: [...problems.values()].sort((a, b) => b.count - a.count),
    };
}

/**
 * Combination check: the combinations of the values that later steps depend on (the traits named
 * in `when` conditions), each rolled once, so a dead end ("nothing can be picked") that only one
 * rare combination reaches is still found. Only combinations the cast can produce are tried: each
 * value is chosen among the options whose own conditions hold for the values chosen before it (a
 * major is only tried with its own school), and traits that follow from an earlier pick (a body
 * plan read from the species' column, a category the species sets) are left to the dice. Up to
 * COMBO_LIMIT combinations all are tried; above that, COMBO_SAMPLE random ones.
 */
function comboCheck(cast, kind, rng, measure) {
    const condTraits = [];
    const seen = new Set();
    const add = t => {
        if (seen.has(t) || !cast.traits[t] || !['choice', 'modifiers'].includes(cast.traits[t].type) && t !== 'body_plan') return;
        seen.add(t);
        condTraits.push(t);
    };
    for (const st of kind.steps) for (const t of whenTraits(st.when)) add(t);
    for (const l of Object.values(cast.lists)) for (const e of l.entries) for (const t of whenTraits(e.when)) add(t);
    for (const ar of kind.after) for (const t of whenTraits(ar.when)) add(t);
    for (const m of Object.values(cast.modifiers)) for (const t of whenTraits(m.appliesTo)) add(t);
    // Modifiers change what later steps may pick (restrict, replace), so they are always tried.
    for (const [id, tr] of Object.entries(cast.traits)) if (tr.type === 'modifiers') add(id);
    // In the order this kind rolls them; only traits it rolls from a list.
    const order = [];
    for (const st of kind.steps) if (seen.has(st.trait) && !order.includes(st.trait)) order.push(st.trait);
    const axes = [];
    for (const t of order) {
        const options = optionsFor(cast, kind, t);
        if (options.length) axes.push({ trait: t, options, mayBeEmpty: kind.steps.some(st => st.trait === t && (st.chance ?? 1) < 1) });
    }
    const traits = axes.map(a => a.trait);
    let bound = 1;
    for (const a of axes) bound *= distinctCount(a.options) + (a.mayBeEmpty ? 1 : 0);

    const problems = new Map();
    let impossible = 0;
    const tryCombo = (fixed) => {
        const r = rollCharacter(cast, kind.id, { rng, fixed, derive: measure, maxTries: 3 });
        // A requested modifier that can't apply to the base the dice gave is not a dead end.
        if (r.notes.some(t => /doesn't apply to this base/.test(t))) { impossible++; return; }
        for (const t of r.notes) {
            if (!/^Nothing could be picked|^Only \d+ of at least|^No .* range for/.test(t)) continue;
            const key = shape(t);
            const p = problems.get(key) ?? { count: 0, example: t, combo: describeCombo(fixed) };
            p.count++;
            problems.set(key, p);
        }
    };
    const choicesAt = (axis, known) => {
        const out = new Map();
        for (const o of axis.options) {
            if (out.has(o.key)) continue;
            if (o.whens.every(w => couldHold(cast, w, known))) out.set(o.key, o);
        }
        const list = [...out.values()];
        if (axis.mayBeEmpty || !list.length) list.push(null);
        return list;
    };
    const setValue = (axis, o, fixed, known) => {
        if (!o) return;
        fixed[axis.trait] = { value: o.value, src: 'you' };
        if (typeof o.value === 'string') known[axis.trait] = o.value.toLowerCase();
        for (const [k, v] of Object.entries(o.set ?? {})) if (!String(v).startsWith('@')) known[k] = String(v).toLowerCase();
    };

    let checked = 0;
    const sampled = bound > COMBO_LIMIT;
    if (!sampled) {
        const walk = (i, fixed, known) => {
            if (i === axes.length) { checked++; tryCombo(fixed); return; }
            for (const o of choicesAt(axes[i], known)) {
                const f = { ...fixed };
                const k = { ...known };
                setValue(axes[i], o, f, k);
                walk(i + 1, f, k);
            }
        };
        walk(0, {}, {});
    } else {
        for (let n = 0; n < COMBO_SAMPLE; n++) {
            const fixed = {};
            const known = {};
            for (const axis of axes) {
                const cs = choicesAt(axis, known);
                setValue(axis, cs[Math.floor(rng() * cs.length)], fixed, known);
            }
            checked++;
            tryCombo(fixed);
        }
    }
    return { kind: kind.id, name: kind.name, traits, total: sampled ? bound : checked, checked, sampled, impossible, problems: [...problems.values()].sort((a, b) => b.count - a.count) };
}

/** The options a trait is rolled from in this kind, each with every condition on its way. */
function optionsFor(cast, kind, trait) {
    const out = [];
    if (cast.traits[trait]?.type === 'modifiers') {
        // One modifier, or two that may stack (requests can ask for two even when the dice roll one).
        if (!kind.steps.some(st => st.trait === trait)) return out;
        const mods = Object.values(cast.modifiers);
        const whensOf = ms => ms.filter(m => m.appliesTo).map(m => m.appliesTo);
        for (const m of mods) out.push({ key: m.id, value: [m.id], whens: whensOf([m]) });
        if ((cast.traits[trait].max ?? 1) >= 2) {
            for (let i = 0; i < mods.length; i++) {
                for (let j = i + 1; j < mods.length; j++) {
                    const [a, b] = [mods[i], mods[j]];
                    if (a.group && a.group === b.group) continue;
                    const names = x => [x.id, x.name.toLowerCase()];
                    if (names(a).some(n => b.excludes.includes(n)) || names(b).some(n => a.excludes.includes(n))) continue;
                    out.push({ key: `${a.id}+${b.id}`, value: [a.id, b.id], whens: whensOf([a, b]) });
                }
            }
        }
        return out;
    }
    const walk = (listId, whens, seenLists) => {
        if (seenLists.has(listId)) return;
        seenLists.add(listId);
        for (const e of cast.lists[listId]?.entries ?? []) {
            const w = e.when ? [...whens, e.when] : whens;
            if (e.ref) walk(e.ref, w, new Set(seenLists));
            else out.push({ key: e.value.toLowerCase(), value: e.value, whens: w, set: e.set });
        }
    };
    for (const st of kind.steps) {
        if (st.trait !== trait || st.form !== 'from') continue;
        const base = st.when ? [st.when] : [];
        if (st.source?.list) walk(st.source.list, base, new Set());
        else if (st.source?.inline) for (const v of st.source.inline) out.push({ key: v.toLowerCase(), value: v, whens: base });
        // A column of an earlier pick ("@species.plans") follows from that pick: left to the dice.
    }
    return out;
}

function distinctCount(options) {
    return new Set(options.map(o => o.key)).size;
}

const listCache = new WeakMap();
function inList(cast, listId, v) {
    let m = listCache.get(cast);
    if (!m) listCache.set(cast, (m = new Map()));
    if (!m.has(listId)) m.set(listId, listValues(cast, listId));
    return m.get(listId).has(v);
}

/** Could this condition hold, given the values known so far? Unknown traits could go either way. */
function couldHold(cast, w, known) {
    for (const t of w.tests) {
        const cur = known[t.trait];
        if (cur === undefined) continue;
        if (t.kind === 'eq' && cur !== t.value.toLowerCase()) return false;
        if (t.kind === 'list' && !inList(cast, t.list, cur)) return false;
        if (t.kind === 'any' && !t.options.some(o => (o.list ? inList(cast, o.list, cur) : o.value.toLowerCase() === cur))) return false;
    }
    if (w.not && w.not.tests.every(t => known[t.trait] !== undefined) && w.not.tests.length && couldHold(cast, w.not, known) && !w.not.not) return false;
    return true;
}

function describeCombo(fixed) {
    return Object.entries(fixed).map(([k, f]) => `${k.replace(/_/g, ' ')}: ${[].concat(f.value).join(', ')}`).join('; ');
}

/** A note with its numbers and quoted values blanked, to count the same problem once. */
function shape(text) {
    return String(text).replace(/"[^"]*"/g, '"…"').replace(/\d+(\.\d+)?/g, '#');
}

/**
 * Persona and NPC blocks checked against a cast: body plans the cast has, traits it knows, and
 * enough size information for the body math.
 * @returns {Array<{ level: 'error'|'warn'|'info', who: string, text: string }>}
 */
export function checkBlocksAgainstCast(cast, text, measure = null, { setting = null } = {}) {
    const out = [];
    const { blocks } = parseBlocks(text);
    // A setting file may define body plans too (REQUIREMENTS.md F-3b); the dice cast's wins on the same id.
    const plans = [...Object.values(cast.bodyPlans), ...Object.values(setting?.bodyPlans ?? {}).filter(p => !cast.bodyPlans[p.id])];
    const where = setting && Object.keys(setting.bodyPlans ?? {}).length ? `${cast.name} or the setting file ${setting.name || setting.id}` : cast.name;
    for (const b of blocks) {
        if (!b.usable) continue;
        const who = `${b.kind === 'persona' ? 'Persona' : 'NPC'} ${b.data.name ?? ''}`.trim();
        const planId = b.data.bodyPlan ? String(b.data.bodyPlan).trim() : '';
        const bp = planId ? plans.find(p => p.id.toLowerCase() === planId.toLowerCase() || p.name.toLowerCase() === planId.toLowerCase()) : null;
        if (!planId) out.push({ level: 'warn', who, text: 'No "body plan:" line, so this character is left out of size and visibility math.' });
        else if (!bp) out.push({ level: 'error', who, text: `Body plan "${planId}" isn't in ${where} (it has: ${plans.map(p => p.id).join(', ') || 'no body plans'}).` });
        const dims = new Set();
        for (const p of plans) for (const d of Object.keys(p.dims)) dims.add(d);
        for (const k of Object.keys(b.data.fields)) {
            const key = normalizeFieldName(k);
            if (!cast.traits[key] && !dims.has(key) && key !== 'height') out.push({ level: 'info', who, text: `"${k.replace(/_/g, ' ')}" isn't a trait in ${cast.name}. It is kept and shown, but the cast's rules don't cover it (it is fixed unless the chat says otherwise).` });
        }
        if (bp && measure) {
            const fields = {};
            for (const [k, f] of Object.entries(b.data.fields)) fields[normalizeFieldName(k)] = f;
            const body = measure(effectivePlan(plainPlan(bp)), fields);
            if (!body?.ok) out.push({ level: 'warn', who, text: `No weight or height that ${bp.name} can use, so sizes can't be worked out. Add "weight:" (or "${bp.height ?? 'height'}:").` });
            else out.push({ level: 'info', who, text: `${bp.name}: ${Object.entries(body.dims).map(([k, v]) => `${k.replace(/_/g, ' ')} ${Math.round(v)} cm`).join(', ')}${body.estimated ? ` (worked out from the written ${body.from.replace(/_/g, ' ')})` : ''}.` });
        }
        for (const f of b.data.features ?? []) {
            if (!bp || !f.where) continue;
            const locs = Object.values(bp.locations).flat().map(l => l.toLowerCase().replace(/[\s_-]+/g, ' '));
            if (!locs.includes(String(f.where).toLowerCase().replace(/[\s_-]+/g, ' '))) out.push({ level: 'warn', who, text: `Feature "${f.what}" is on "${f.where}", which isn't a location of ${bp.name}.` });
        }
    }
    return out;
}
