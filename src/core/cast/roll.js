// The dice: roll one character of a kind from a loaded cast. Pure (randomness comes from the rng
// passed in), offline, zero tokens. Used by the dice module, the panel's "Try a roll" preview and
// the validator. Stores only inputs; body measurements are worked out by the Scale module from
// them (decision of 2026-12-11, docs/decisions.md).

import { normalizeFieldName, parseMeasurement } from '../fields.js';
import { isPlainObject } from '../util.js';
import { evalExpr } from './expr.js';
import { findModifier, listValues, traitUnit } from './load.js';
import { bodyBasis, effectivePlan, plainPlan } from './basis.js';
import { renderParts, tidy } from './template.js';

const MAX_TRIES = 200;
const NAME_TRIES = 25;

/**
 * @param {object} cast   a cast from loadCast()
 * @param {string} kindId
 * @param {object} opts
 * @param {() => number} opts.rng
 * @param {Object<string, {value:any, unit?, metric?, src:'you'|'story', mode?:'replace'|'append'}>} [opts.fixed]
 *        values that are already set: by you (replace or append) or by the story
 * @param {Object<string, [number, number]>} [opts.bounds]  limits from the request (cm/kg for measures and body dimensions)
 * @param {{ names?: Set<string>, chat?: Map<string, Set<string>> }} [opts.taken]  values already used in the chat
 * @param {(plan: object, fields: object) => ({ dims: object, height: number|null } | null)} [opts.derive]
 *        the Scale module's body math (plan: the character's effective plan; fields: its values)
 * @returns {{ ok: boolean, values: object, appended: object, basis: object, notes: string[], tries: number, modifiers: string[] }}
 *   values: trait -> field entry for every rolled trait; appended: trait -> the rolled part of an append trait;
 *   basis: { overrides, multipliers }, the character's own body settings (basis.js).
 */
export function rollCharacter(cast, kindId, opts = {}) {
    const kind = cast.kinds[kindId];
    if (!kind) return { ok: false, values: {}, appended: {}, basis: null, notes: [`This cast has no kind called "${kindId}".`], tries: 0 };
    const tries = opts.maxTries ?? MAX_TRIES;
    let last = null;
    for (let t = 1; t <= tries; t++) {
        const r = rollOnce(cast, kind, opts);
        r.tries = t;
        const fail = checkResult(cast, r, opts);
        if (!fail) return finish(cast, r);
        r.failure = fail;
        last = r;
    }
    last.notes.push(`Couldn't fit every limit after ${tries} tries (${last.failure}); kept the last roll.`);
    return finish(cast, last, false);
}

function finish(cast, r, ok = true) {
    return { ok, values: r.values, appended: r.appended, basis: r.basis, notes: r.notes, tries: r.tries, modifiers: r.modifiers };
}

// ---- One attempt -----------------------------------------------------------------------------

function rollOnce(cast, kind, opts) {
    const rng = opts.rng ?? Math.random;
    const fixed = normalizeFixed(cast, opts.fixed ?? {});
    const S = {
        cast,
        kind,
        rng,
        opts,
        vals: new Map(),        // trait -> { value, metric?, unit?, data?, src: 'fixed'|'roll' }
        rolledPart: new Map(),  // append traits: trait -> rolled items
        fixed,
        caseUsed: new Set(),
        setBy: new Set(),       // traits filled by an earlier choice's "set"
        groups: new Set(),      // exclusive groups used by this character
        picked: new Map(),      // listId -> Set of values picked for this character
        modifiers: [],          // active modifier objects, in the order they were chosen
        bodyData: [],           // data.body overrides from picked entries, in pick order
        notes: [],
        tplDepth: 0,
    };
    for (const [t, f] of Object.entries(fixed)) {
        S.vals.set(t, { ...f, src: 'fixed' });
        if (cast.traits[t]?.type === 'modifiers') for (const v of asArray(f.value)) activateModifier(S, v, true);
    }
    // A value you asked for brings what its entry sets (a border collie breed makes the species a
    // dog), so the steps before it follow the request instead of contradicting it.
    for (const [t, f] of Object.entries(fixed)) {
        if (f.mode === 'append') continue;
        const st = kind.steps.find(x => x.trait === t && x.form === 'from' && x.source?.list && findEntry(cast, x.source.list, String(f.value), new Set()));
        const e = st ? findEntry(cast, st.source.list, String(f.value), new Set()) : null;
        for (const [k, sv] of Object.entries(e?.set ?? {})) if (!S.vals.has(k) && !sv.startsWith('@')) applySet(S, k, sv);
    }
    // Requested modifiers constrain the base choices (a star-born fox: only bases star-born applies to).
    S.constraints = S.modifiers.filter(m => m.appliesTo).map(m => m.appliesTo);
    // A value asked for that the dice would take from a column of an earlier choice (a body plan
    // from the species' "plans") limits that choice to entries offering it (a taur: only species
    // that can be taurs).
    S.columnNeeds = columnNeedsFor(kind, fixed);
    // Items the user asked for on an append trait claim their exclusive groups and count as picked,
    // so the dice add nothing that contradicts or repeats them.
    for (const [t, f] of Object.entries(fixed)) {
        if (f.mode !== 'append') continue;
        for (const st of kind.steps) {
            if (st.trait !== t || st.form !== 'from' || !st.source?.list) continue;
            for (const item of asArray(f.value)) {
                const what = isPlainObject(item) ? item.what : item;
                const e = findEntry(cast, st.source.list, String(what), new Set());
                if (!e) continue;
                for (const g of e.groups) S.groups.add(g);
                if (!S.picked.has(st.source.list)) S.picked.set(st.source.list, new Set());
                S.picked.get(st.source.list).add(String(what).toLowerCase());
            }
        }
    }

    for (const st of kind.steps) {
        const T = st.trait;
        if (S.caseUsed.has(T)) continue;
        if (st.when && !test(S, st.when)) continue;
        S.caseUsed.add(T);
        const f = fixed[T];
        if (f && f.mode !== 'append') {
            if (st.form === 'from' && st.source?.list) applyFixedEntry(S, T, st.source.list, f.value);
            continue;
        }
        if (S.setBy.has(T)) {
            // Set by an earlier choice or a request: its own entry still brings its columns and sets.
            if (st.form === 'from' && st.source?.list && !S.vals.get(T)?.data) applyFixedEntry(S, T, st.source.list, S.vals.get(T).value);
            continue;
        }
        if (st.chance !== null && st.chance !== undefined && rng() >= st.chance) continue;
        runStep(S, st);
    }

    // Modifiers add what they add, then the kind's after-roll rules run.
    for (const m of S.modifiers) {
        for (const [T, spec] of Object.entries(m.add)) addFromSpec(S, T, spec, `modifier ${m.name}`);
    }
    for (const ar of kind.after) runAfter(S, ar);

    // Body: the character's own body settings, and variation per dimension of its body plan.
    const basis = bodyBasis(cast, S.bodyData, S.modifiers);
    const plan = planFor(S, basis);
    if (plan && !fixed.body_variation) {
        const variation = {};
        for (const [k, d] of Object.entries(plan.dims)) {
            if (d.variation > 0) variation[k] = round(uniform(rng, -d.variation, d.variation), 0.0001);
        }
        S.vals.set('body_variation', { value: variation, src: 'roll' });
    }

    const values = {};
    const appended = {};
    for (const [t, v] of S.vals) {
        if (v.src !== 'roll') continue;
        values[t] = toEntry(cast, t, v);
    }
    for (const [t, items] of S.rolledPart) {
        if (!items.length) continue;
        appended[t] = toEntry(cast, t, { value: joinFor(cast, t, items) });
        delete values[t];
    }
    return {
        values,
        appended,
        vals: S.vals,
        modifiers: S.modifiers.map(m => m.name),
        basis,
        plan,
        notes: S.notes,
    };
}

function normalizeFixed(cast, fixed) {
    const out = {};
    for (const [k, f] of Object.entries(fixed)) {
        const t = normalizeFieldName(k);
        if (!t || f === null || f === undefined) continue;
        const entry = isPlainObject(f) && 'value' in f ? { ...f } : { value: f, src: 'you' };
        if (entry.metric === undefined && cast.traits[t]?.type === 'measure') {
            const m = parseMeasurement(String(entry.value)) ?? parseMeasurement(`${entry.value} ${traitUnit(cast, t)}`);
            if (m) Object.assign(entry, m);
        }
        const mode = entry.src === 'you' && cast.traits[t]?.request === 'append' ? 'append' : 'replace';
        entry.mode = entry.mode ?? mode;
        out[t] = entry;
    }
    return out;
}

// ---- Steps -----------------------------------------------------------------------------------

function runStep(S, st) {
    const T = st.trait;
    const type = S.cast.traits[T]?.type ?? 'text';
    const rep = replacementFor(S, T);
    if (type === 'name') return rollName(S, st, rep);
    switch (st.form) {
        case 'from': {
            const source = rep ?? st.source;
            const [lo, hi] = st.pick ?? [1, 1];
            const multi = st.pick || ['list', 'features', 'modifiers'].includes(type);
            if (!multi) {
                const p = pickFromSource(S, source, T);
                if (p) assign(S, T, p);
                else S.notes.push(`Nothing could be picked for ${label(T)} (${st.where}).`);
                return;
            }
            const count = lo + Math.floor(S.rng() * (hi - lo + 1));
            const items = [];
            for (let i = 0; i < count; i++) {
                const p = pickFromSource(S, source, T, items);
                if (!p) break;
                if (type === 'modifiers') {
                    if (!activateModifier(S, p.value, false)) continue;
                }
                applyPick(S, p);
                items.push(type === 'features' ? featureFor(S, p.value, st.whereGroup) : p.value);
            }
            // A modifier that applies to nothing here just means "no modifier"; anything else is a dead end.
            if (items.length < lo && type !== 'modifiers') S.notes.push(`Only ${items.length} of at least ${lo} ${label(T)} could be picked (${st.where}).`);
            if (items.length) pushItems(S, T, items);
            return;
        }
        case 'value': {
            if (rep) {
                const p = pickFromSource(S, rep, T);
                if (p) assign(S, T, p);
                return;
            }
            if (st.value.startsWith('@') && !st.value.startsWith('@@')) {
                const p = pickFromSource(S, { list: st.value.slice(1) }, T);
                if (p) assign(S, T, p);
            } else setVal(S, T, st.value.replace(/^@@/, '@'));
            return;
        }
        case 'range': return rollRange(S, st);
        case 'formula': return rollFormula(S, st);
        case 'template': {
            const text = renderTemplate(S, st.template);
            if (text) setVal(S, T, text);
            return;
        }
    }
}

function rollName(S, st, rep) {
    const taken = S.opts.taken?.names ?? new Set();
    for (let i = 0; i < NAME_TRIES; i++) {
        let v = null;
        if (rep) v = pickFromSource(S, rep, 'name')?.value ?? null;
        else if (st.form === 'template') v = renderTemplate(S, st.template);
        else if (st.form === 'from') v = pickFromSource(S, st.source, 'name')?.value ?? null;
        else if (st.form === 'value') v = st.value;
        if (!v) continue;
        v = tidy(v);
        if (!taken.has(v.toLowerCase()) || i === NAME_TRIES - 1) {
            if (taken.has(v.toLowerCase())) S.notes.push(`Couldn't find an unused name after ${NAME_TRIES} tries; "${v}" is already in this chat.`);
            setVal(S, 'name', v);
            return;
        }
    }
}

function rollRange(S, st) {
    const T = st.trait;
    const t = S.cast.traits[T];
    let range = st.range?.fixed ?? null;
    if (st.range?.column) {
        const col = columnOf(S, st.range.column);
        if (Array.isArray(col) && col.length === 2 && col.every(n => typeof n === 'number')) range = col;
        else {
            S.notes.push(`No ${st.range.column.col} range for ${label(st.range.column.trait)} "${S.vals.get(st.range.column.trait)?.value ?? '?'}", so ${label(T)} wasn't rolled.`);
            return;
        }
    }
    if (!range) return;
    const unit = st.unit ?? traitUnit(S.cast, T);
    let [lo, hi] = range;
    const b = S.opts.bounds?.[T];
    if (b) {
        // Bounds are metric (cm/kg) for measures; convert to the step's unit.
        const f = t?.type === 'measure' ? metricFactor(unit) : 1;
        const blo = b[0] / f;
        const bhi = b[1] / f;
        const nlo = Math.max(lo, blo);
        const nhi = Math.min(hi, bhi);
        if (nlo <= nhi) { lo = nlo; hi = nhi; }
    }
    // A bound on a body dimension ("about 6 ft tall") narrows the weight that drives it, so the
    // roll lands inside without many retries.
    [lo, hi] = narrowForDimensionBounds(S, T, lo, hi, unit);
    let n = st.shape === 'bell' ? (uniform(S.rng, lo, hi) + uniform(S.rng, lo, hi) + uniform(S.rng, lo, hi)) / 3 : uniform(S.rng, lo, hi);
    n = round(n, st.round ?? defaultRound(hi));
    setNumber(S, T, n, unit);
}

function narrowForDimensionBounds(S, T, lo, hi, unit) {
    const bounds = S.opts.bounds;
    if (!bounds || !S.opts.derive) return [lo, hi];
    const plan = planFor(S, bodyBasis(S.cast, S.bodyData, S.modifiers));
    if (!plan || plan.from !== T) return [lo, hi];
    const f = metricFactor(unit);
    const dimAt = (dim, n, sign) => {
        const variation = {};
        for (const [k, d] of Object.entries(plan.dims)) variation[k] = sign * (d.variation ?? 0);
        const r = S.opts.derive(plan, { [T]: { value: n, metric: n * f }, body_variation: { value: variation } });
        return dim === 'height' ? r?.height : r?.dims?.[dim];
    };
    for (const [b, [blo, bhi]] of Object.entries(bounds)) {
        const dim = b === 'height' ? 'height' : (plan.dims[b] ? b : null);
        if (!dim) continue;
        // Dimensions grow with weight: the lightest weight that can reach the bound's low end at the
        // most generous variation, and the heaviest that stays under its high end at the least.
        const nlo = bisect(n => dimAt(dim, n, 1), blo, lo, hi, 'first-at-least');
        const nhi = bisect(n => dimAt(dim, n, -1), bhi, lo, hi, 'last-at-most');
        if (nlo !== null && nhi !== null && nlo <= nhi) { lo = nlo; hi = nhi; }
    }
    return [lo, hi];
}

function bisect(fn, target, lo, hi, mode) {
    const a = fn(lo);
    const b = fn(hi);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    if (mode === 'first-at-least') {
        if (a >= target) return lo;
        if (b < target) return null;
    } else {
        if (b <= target) return hi;
        if (a > target) return null;
    }
    let x = lo;
    let y = hi;
    for (let i = 0; i < 40; i++) {
        const m = (x + y) / 2;
        const v = fn(m);
        if (mode === 'first-at-least' ? v >= target : v > target) y = m;
        else x = m;
    }
    return mode === 'first-at-least' ? y : x;
}

function rollFormula(S, st) {
    if (!st.formula) return;
    const n = evalExpr(st.formula.tree, name => numberOf(S, name));
    if (!Number.isFinite(n)) {
        S.notes.push(`The formula for ${label(st.trait)} (${st.formulaText}) couldn't be worked out from this character's values.`);
        return;
    }
    const unit = st.unit ?? traitUnit(S.cast, st.trait);
    const t = S.cast.traits[st.trait];
    // Formulas work in cm and kg; the result is in the step's unit.
    const value = t?.type === 'measure' ? n / metricFactor(unit) : n;
    setNumber(S, st.trait, round(value, st.round ?? defaultRound(value)), unit);
}

function runAfter(S, ar) {
    if (ar.when && !test(S, ar.when)) return;
    if (ar.chance !== null && ar.chance !== undefined && S.rng() >= ar.chance) return;
    const T = ar.trait;
    const f = S.fixed[T];
    if (f && f.mode !== 'append' && ar.action !== 'add') return;
    if (f && f.mode !== 'append' && ar.action === 'add') return;
    if (ar.action === 'add') {
        addFromSpec(S, T, { source: ar.source, pick: ar.pick }, 'after-roll rule');
    } else if (ar.action === 'set') {
        if (ar.value.startsWith('@') && !ar.value.startsWith('@@')) {
            const p = pickFromSource(S, { list: ar.value.slice(1) }, T);
            if (p) assign(S, T, p);
        } else setVal(S, T, ar.value);
    } else if (ar.action === 'shift') {
        const cur = S.vals.get(T);
        if (!cur) return;
        const lists = S.kind.steps.filter(s => s.trait === T && s.form === 'from' && s.source?.list && S.cast.lists[s.source.list]?.ordered).map(s => S.cast.lists[s.source.list]);
        for (const list of lists) {
            const vals = list.entries.filter(e => !e.ref).map(e => e.value);
            const i = vals.findIndex(v => v.toLowerCase() === String(cur.value).toLowerCase());
            if (i === -1) continue;
            const j = Math.max(0, Math.min(vals.length - 1, i + ar.shift));
            if (j !== i) setVal(S, T, vals[j]);
            return;
        }
    }
}

/** Add picks to a list/text/features trait: from a modifier's "add", or an after-roll rule. */
function addFromSpec(S, T, spec, why) {
    const f = S.fixed[T];
    if (f && f.mode !== 'append' && f.src === 'you') return;
    const type = S.cast.traits[T]?.type ?? 'text';
    const items = [];
    const sources = spec.source ? [spec.source] : (spec.values ?? []).map(v => (v.startsWith('@') && !v.startsWith('@@')) ? sourceFromText(v) : { constant: v.replace(/^@@/, '@') });
    if (!spec.source && spec.pick === null) {
        // A plain list of values: add them all.
        for (const v of spec.values) {
            const src = (v.startsWith('@') && !v.startsWith('@@')) ? sourceFromText(v) : null;
            const value = src ? pickFromSource(S, src, T, currentItems(S, T))?.value : v.replace(/^@@/, '@');
            if (value && !hasItem(S, T, value)) items.push(type === 'features' ? featureFor(S, value, spec.whereGroup) : value);
        }
    } else {
        const [lo, hi] = spec.pick ?? [1, 1];
        const count = lo + Math.floor(S.rng() * (hi - lo + 1));
        for (let i = 0; i < count; i++) {
            const src = sources[i % Math.max(1, sources.length)];
            if (!src) break;
            let value;
            if (src.constant !== undefined) value = src.constant;
            else {
                const p = pickFromSource(S, src, T, [...currentItems(S, T), ...items]);
                if (!p) break;
                if (type === 'modifiers' && !activateModifier(S, p.value, false)) continue;
                applyPick(S, p);
                value = p.value;
            }
            if (hasItem(S, T, value)) continue;
            items.push(type === 'features' ? featureFor(S, value, spec.whereGroup) : value);
        }
    }
    if (items.length) pushItems(S, T, items);
    void why;
}

function sourceFromText(v) {
    const body = v.slice(1);
    const dot = body.indexOf('.');
    if (dot !== -1) return { column: { trait: normalizeFieldName(body.slice(0, dot)), col: body.slice(dot + 1) } };
    return { list: body };
}

// ---- Picking ---------------------------------------------------------------------------------

/**
 * Pick one value for trait T from a source ({list} | {inline} | {column} | {value}).
 * @returns {{ value: string, data: object|null, set: object|null, groups: string[], list: string|null } | null}
 */
function pickFromSource(S, source, T, exclude = []) {
    if (!source) return null;
    if (source.value !== undefined) {
        const v = source.value;
        if (v.startsWith('@') && !v.startsWith('@@')) return pickFromSource(S, sourceFromText(v), T, exclude);
        return { value: v.replace(/^@@/, '@'), data: null, set: null, groups: [], list: null };
    }
    if (source.inline) {
        const opts = source.inline.filter(v => allowedValue(S, T, v) && !exclude.some(x => sameItem(x, v)));
        if (!opts.length) return null;
        const v = opts[Math.floor(S.rng() * opts.length)];
        if (v.startsWith('@') && !v.startsWith('@@')) return pickFromSource(S, sourceFromText(v), T, exclude);
        return { value: v.replace(/^@@/, '@'), data: null, set: null, groups: [], list: null };
    }
    if (source.column) {
        const col = columnOf(S, source.column);
        if (col === undefined || col === null) return null;
        if (Array.isArray(col)) return pickFromSource(S, { inline: col.map(String) }, T, exclude);
        return pickFromSource(S, { value: String(col) }, T, exclude);
    }
    if (source.list) return pickFromList(S, source.list, T, exclude, new Set());
    return null;
}

function pickFromList(S, listId, T, exclude, seen) {
    const list = S.cast.lists[listId];
    if (!list || seen.has(listId)) return null;
    seen.add(listId);
    if (list.entries.length >= FAST_MIN) {
        const quick = quickPick(S, list, T, exclude, seen);
        if (quick) return quick;
    }
    const candidates = [];
    let total = 0;
    for (const e of list.entries) {
        if (!(e.weight > 0)) continue;
        if (e.when && !test(S, e.when)) continue;
        if (e.group && S.groups.has(e.group)) continue;
        if (e.ref) {
            if (!columnNeedsAllow(S, T, e.data, false)) continue;
            candidates.push(e);
            total += e.weight;
            continue;
        }
        if (!eligibleValue(S, list, e, T, exclude)) continue;
        candidates.push(e);
        total += e.weight;
    }
    // Weighted pick; a reference that turns out to have nothing eligible is removed and we pick again.
    while (candidates.length && total > 0) {
        let r = S.rng() * total;
        let i = 0;
        for (; i < candidates.length - 1; i++) {
            r -= candidates[i].weight;
            if (r < 0) break;
        }
        const e = candidates[i];
        if (!e.ref) return pickResult(e, list);
        const sub = pickFromList(S, e.ref, T, exclude, new Set(seen));
        if (sub) return throughRef(e, sub);
        candidates.splice(i, 1);
        total -= e.weight;
    }
    return null;
}

/** The referring entry's data, set and group apply too (the leaf's own win). */
function throughRef(e, sub) {
    return {
        value: sub.value,
        data: e.data || sub.data ? { ...(e.data ?? {}), ...(sub.data ?? {}) } : null,
        set: e.set || sub.set ? { ...(e.set ?? {}), ...(sub.set ?? {}) } : null,
        groups: [...(e.group ? [e.group] : []), ...sub.groups],
        list: sub.list,
    };
}

// Long lists (names, phrases): draw an entry by weight and keep it if it is eligible, instead of
// checking every entry first. Same odds as the full check (a weighted pick among the eligible
// entries); after a few misses the full check runs. Lists whose entries have conditions always
// get the full check (most of their entries are usually ruled out).
const FAST_MIN = 40;
const FAST_TRIES = 8;
const quickIndex = new WeakMap();

function quickPick(S, list, T, exclude, seen) {
    let idx = quickIndex.get(list);
    if (!idx) {
        const entries = list.entries.filter(e => e.weight > 0);
        const cum = [];
        let total = 0;
        for (const e of entries) cum.push((total += e.weight));
        idx = { entries, cum, total, usable: total > 0 && !list.entries.some(e => e.when) };
        quickIndex.set(list, idx);
    }
    if (!idx.usable) return null;
    for (let k = 0; k < FAST_TRIES; k++) {
        const r = S.rng() * idx.total;
        let lo = 0;
        let hi = idx.cum.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (idx.cum[mid] > r) hi = mid;
            else lo = mid + 1;
        }
        const e = idx.entries[lo];
        if (e.group && S.groups.has(e.group)) continue;
        if (e.ref) {
            if (!columnNeedsAllow(S, T, e.data, false)) continue;
            const sub = pickFromList(S, e.ref, T, exclude, new Set(seen));
            if (sub) return throughRef(e, sub);
            continue;
        }
        if (eligibleValue(S, list, e, T, exclude)) return pickResult(e, list);
    }
    return null;
}

function pickResult(e, list) {
    return { value: e.value, data: e.data, set: e.set, groups: e.group ? [e.group] : [], list: list.id };
}

function eligibleValue(S, list, e, T, exclude) {
    const v = e.value;
    const lower = v.toLowerCase();
    if (exclude.some(x => sameItem(x, v))) return false;
    if (list.repeats !== 'yes' && S.picked.get(list.id)?.has(lower)) return false;
    if (list.repeats === 'chat' && S.opts.taken?.chat?.get(list.id)?.has(lower)) return false;
    if (T === 'name' && S.opts.taken?.names?.has(lower)) return false;
    if (!allowedValue(S, T, v)) return false;
    if (S.cast.traits[T]?.type === 'modifiers') {
        const m = findModifier(S.cast, v);
        if (!m || !canStack(S, m)) return false;
    }
    if (e.set) {
        for (const [k, sv] of Object.entries(e.set)) {
            const cur = S.vals.get(k);
            if (cur && !(sv.startsWith('@') && !sv.startsWith('@@') ? inList(S, sv.slice(1), cur.value) : sameValue(cur.value, sv))) return false;
            if (!(sv.startsWith('@') && !sv.startsWith('@@')) && !constraintsAllow(S, k, sv)) return false;
        }
    }
    if (!constraintsAllow(S, T, v)) return false;
    if (!columnNeedsAllow(S, T, e.data, false)) return false;
    return true;
}

/** Fixed values whose steps read a column of an earlier trait: [{ trait, col, value }]. */
export function columnNeedsFor(kind, fixed) {
    const out = [];
    for (const [T, f] of Object.entries(fixed)) {
        if (f.mode === 'append' || f.value === undefined || f.value === null || typeof f.value === 'object') continue;
        const st = kind.steps.find(x => x.trait === T && x.form === 'from' && x.source?.column && !x.when);
        if (st) out.push({ trait: st.source.column.trait, col: st.source.column.col, value: String(f.value) });
    }
    return out;
}

/**
 * Does an entry for trait T offer every column value asked for? An entry without the column passes
 * unless "strict" (a referring entry may carry the column for its leaves).
 */
function columnNeedsAllow(S, T, data, strict) {
    for (const n of S.columnNeeds ?? []) {
        if (n.trait !== T) continue;
        const col = data?.[n.col];
        if (col === undefined || col === null) { if (strict) return false; continue; }
        if (!columnHas(S.cast, col, n.value)) return false;
    }
    return true;
}

/** Whether a column value (a string, a list of strings, or "@list") includes v. */
export function columnHas(cast, col, v) {
    const one = x => (typeof x === 'string' && x.startsWith('@') && !x.startsWith('@@')
        ? listValues(cast, x.slice(1)).has(String(v).toLowerCase())
        : sameValue(String(x).replace(/^@@/, '@'), v));
    return Array.isArray(col) ? col.some(one) : one(col);
}

/** Restrictions from active modifiers and from requested modifiers' "appliesTo". */
function allowedValue(S, T, v) {
    for (const m of S.modifiers) {
        const r = m.restrict[T];
        if (!r) continue;
        if (!r.some(opt => (opt.startsWith('@') && !opt.startsWith('@@')) ? inList(S, opt.slice(1), v) : sameValue(opt, v))) return false;
    }
    return true;
}

function constraintsAllow(S, T, v) {
    for (const c of S.constraints ?? []) {
        for (const t of c.tests) {
            if (t.trait !== T) continue;
            if (!testOne(S, t, v)) return false;
        }
    }
    return true;
}

function applyFixedEntry(S, T, listId, value) {
    const e = findEntry(S.cast, listId, String(value), new Set());
    if (!e) return;
    if (e.data) S.vals.get(T).data = e.data;
    if (e.data?.body) S.bodyData.push(e.data.body);
    for (const g of e.groups) S.groups.add(g);
    for (const [k, sv] of Object.entries(e.set ?? {})) {
        if (S.vals.has(k)) continue;
        applySet(S, k, sv);
    }
}

function findEntry(cast, listId, value, seen) {
    const list = cast.lists[listId];
    if (!list || seen.has(listId)) return null;
    seen.add(listId);
    for (const e of list.entries) {
        if (e.ref) {
            const sub = findEntry(cast, e.ref, value, seen);
            if (sub) return { data: e.data || sub.data ? { ...(e.data ?? {}), ...(sub.data ?? {}) } : null, set: e.set || sub.set ? { ...(e.set ?? {}), ...(sub.set ?? {}) } : null, groups: [...(e.group ? [e.group] : []), ...sub.groups] };
        } else if (e.value.toLowerCase() === value.toLowerCase()) {
            return { data: e.data, set: e.set, groups: e.group ? [e.group] : [] };
        }
    }
    return null;
}

function assign(S, T, p) {
    applyPick(S, p);
    setVal(S, T, p.value, p.data);
}

function applyPick(S, p) {
    for (const g of p.groups) S.groups.add(g);
    if (p.list) {
        if (!S.picked.has(p.list)) S.picked.set(p.list, new Set());
        S.picked.get(p.list).add(p.value.toLowerCase());
    }
    if (p.data?.body) S.bodyData.push(p.data.body);
    for (const [k, sv] of Object.entries(p.set ?? {})) {
        if (S.vals.has(k)) continue;
        applySet(S, k, sv);
    }
}

function applySet(S, k, sv) {
    if (sv.startsWith('@') && !sv.startsWith('@@')) {
        const p = pickFromSource(S, sourceFromText(sv), k);
        if (p) assign(S, k, p);
    } else {
        setVal(S, k, sv.replace(/^@@/, '@'));
        if (S.cast.traits[k]?.type === 'modifiers') activateModifier(S, sv, false);
    }
    S.setBy.add(k);
}

// ---- Modifiers -------------------------------------------------------------------------------

function activateModifier(S, value, requested) {
    const m = findModifier(S.cast, value);
    if (!m) {
        S.notes.push(`"${value}" isn't a modifier in this cast.`);
        return false;
    }
    if (S.modifiers.includes(m)) return false;
    if (!requested && !canStack(S, m)) return false;
    S.modifiers.push(m);
    return true;
}

/** Can a rolled modifier join this character: max, one per group, exclusions, appliesTo. */
function canStack(S, m) {
    if (S.modifiers.includes(m)) return false;
    const modTrait = Object.values(S.cast.traits).find(t => t.type === 'modifiers');
    if (modTrait?.max && S.modifiers.length >= modTrait.max) return false;
    if (m.group && S.modifiers.some(x => x.group === m.group)) return false;
    const names = x => [x.id, x.name.toLowerCase()];
    if (S.modifiers.some(x => names(m).some(n => x.excludes.includes(n)) || names(x).some(n => m.excludes.includes(n)))) return false;
    if (m.appliesTo && !test(S, m.appliesTo)) return false;
    return true;
}

function replacementFor(S, T) {
    let best = null;
    for (const m of S.modifiers) {
        const r = m.replace[T];
        if (!r) continue;
        if (!best || m.priority > best.m.priority) best = { m, r };
    }
    if (!best) return null;
    return best.r.inline ? { inline: best.r.inline } : { value: best.r.value };
}

// ---- Conditions ------------------------------------------------------------------------------

function test(S, w) {
    for (const t of w.tests) {
        const cur = valueForTest(S, t.trait);
        if (cur === undefined) return false;
        if (!testOne(S, t, cur)) return false;
    }
    if (w.not && test(S, w.not)) return false;
    return true;
}

function testOne(S, t, cur) {
    const vals = Array.isArray(cur) ? cur : [cur];
    switch (t.kind) {
        case 'eq': return vals.some(v => sameValue(v, t.value));
        case 'list': return vals.some(v => inList(S, t.list, v));
        case 'any': return vals.some(v => t.options.some(o => (o.list ? inList(S, o.list, v) : sameValue(v, o.value))));
        case 'cmp': {
            const n = typeof cur === 'number' ? cur : Number(cur);
            if (!Number.isFinite(n)) return false;
            return t.ops.every(({ op, n: x }) => (op === '<' ? n < x : op === '<=' ? n <= x : op === '>' ? n > x : op === '>=' ? n >= x : op === '=' ? n === x : n !== x));
        }
    }
    return false;
}

function valueForTest(S, trait) {
    const v = S.vals.get(trait);
    if (v) {
        if (v.metric !== undefined) return v.metric;
        if (Array.isArray(v.value)) return v.value.map(x => (isPlainObject(x) ? x.what : x));
        return v.value;
    }
    const dim = derivedNumber(S, trait);
    return dim ?? undefined;
}

function derivedNumber(S, name) {
    if (!S.opts.derive) return null;
    const plan = planFor(S, bodyBasis(S.cast, S.bodyData, S.modifiers));
    if (!plan || (!plan.dims[name] && name !== 'height')) return null;
    const d = S.opts.derive(plan, fieldsOf(S));
    if (!d) return null;
    return name === 'height' ? d.height : (d.dims?.[name] ?? null);
}

/** The character's body plan with its own body settings applied (what the Scale module uses). */
function planFor(S, basis) {
    const bp = S.cast.bodyPlans[String(S.vals.get('body_plan')?.value ?? '')];
    if (!bp) return null;
    let plain = S.plainPlans?.get(bp.id);
    if (!plain) {
        S.plainPlans = S.plainPlans ?? new Map();
        plain = plainPlan(bp);
        S.plainPlans.set(bp.id, plain);
    }
    return effectivePlan(plain, basis);
}

function numberOf(S, name) {
    const v = S.vals.get(name);
    if (v) {
        if (v.metric !== undefined) return v.metric;
        if (typeof v.value === 'number') return v.value;
        const n = Number(v.value);
        return Number.isFinite(n) ? n : undefined;
    }
    return derivedNumber(S, name) ?? undefined;
}

const listCache = new WeakMap();
function inList(S, listId, value) {
    let byCast = listCache.get(S.cast);
    if (!byCast) { byCast = new Map(); listCache.set(S.cast, byCast); }
    let set = byCast.get(listId);
    if (!set) { set = listValues(S.cast, listId); byCast.set(listId, set); }
    return set.has(String(value).toLowerCase());
}

function sameValue(a, b) {
    return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

function sameItem(a, b) {
    const x = isPlainObject(a) ? a.what : a;
    const y = isPlainObject(b) ? b.what : b;
    return sameValue(x, y);
}

// ---- Values ----------------------------------------------------------------------------------

function setVal(S, T, value, data = null) {
    const prev = S.vals.get(T);
    if (prev?.src === 'fixed' && S.fixed[T]?.mode !== 'append') return;
    const type = S.cast.traits[T]?.type;
    if (['list', 'features', 'modifiers'].includes(type)) return pushItems(S, T, [value]);
    if (type === 'text' && S.fixed[T]?.mode === 'append') return pushItems(S, T, [value]);
    if (type === 'measure' || type === 'number') {
        const n = Number(value);
        if (Number.isFinite(n)) return setNumber(S, T, n, traitUnit(S.cast, T));
        const m = parseMeasurement(String(value));
        if (m) { S.vals.set(T, { ...m, src: 'roll' }); return; }
    }
    S.vals.set(T, { value, data: data ?? null, src: 'roll' });
}

function setNumber(S, T, n, unit) {
    const t = S.cast.traits[T];
    if (t?.type === 'measure') {
        const m = parseMeasurement(`${n} ${unit}`);
        if (m) {
            S.vals.set(T, { value: m.value, unit: m.unit, metric: m.metric, metricUnit: m.metricUnit, src: 'roll' });
            return;
        }
    }
    const entry = { value: n, src: 'roll' };
    if (unit) entry.unit = unit;
    S.vals.set(T, entry);
}

function pushItems(S, T, items) {
    const f = S.fixed[T];
    if (f && f.mode === 'append') {
        const part = S.rolledPart.get(T) ?? [];
        for (const it of items) if (!asArray(f.value).some(x => sameItem(x, it)) && !part.some(x => sameItem(x, it))) part.push(it);
        S.rolledPart.set(T, part);
        return;
    }
    const prev = S.vals.get(T);
    const cur = prev && prev.src === 'roll' ? asArray(prev.value) : [];
    for (const it of items) if (!cur.some(x => sameItem(x, it))) cur.push(it);
    const type = S.cast.traits[T]?.type;
    S.vals.set(T, { value: type === 'text' ? cur : cur, src: 'roll', multi: true });
}

function currentItems(S, T) {
    return [...asArray(S.vals.get(T)?.value), ...(S.rolledPart.get(T) ?? [])];
}

function hasItem(S, T, v) {
    return currentItems(S, T).some(x => sameItem(x, v));
}

function featureFor(S, what, group) {
    const plan = S.cast.bodyPlans[String(S.vals.get('body_plan')?.value ?? '')];
    const locs = plan?.locations?.[group ?? 'body'] ?? null;
    if (!locs?.length) {
        S.notes.push(`No "${group}" locations for body plan "${S.vals.get('body_plan')?.value ?? '?'}", so "${what}" has no location.`);
        return { what, where: '' };
    }
    const taken = currentItems(S, 'features').filter(isPlainObject).map(f => f.where.toLowerCase());
    const free = locs.filter(l => !taken.includes(l.toLowerCase()));
    const pool = free.length ? free : locs;
    return { what, where: pool[Math.floor(S.rng() * pool.length)] };
}

function columnOf(S, { trait, col }) {
    const v = S.vals.get(trait);
    return v?.data?.[col];
}

function renderTemplate(S, id) {
    const tpl = S.cast.templates[id];
    if (!tpl || S.tplDepth > 20) return '';
    S.tplDepth++;
    try {
        return tidy(renderParts(tpl.parts, {
            trait: (name) => displayOf(S, name),
            list: (listId) => {
                const p = pickFromList(S, listId, `@${listId}`, [], new Set());
                if (!p) return null;
                applyPick(S, p);
                return p.value;
            },
            inline: (options) => options[Math.floor(S.rng() * options.length)],
            template: (tid) => renderTemplate(S, tid),
        }));
    } finally {
        S.tplDepth--;
    }
}

function displayOf(S, name) {
    const v = S.vals.get(name);
    const part = S.rolledPart.get(name);
    if (!v && !part) {
        const n = derivedNumber(S, name);
        return n === null ? null : `${Math.round(n)} cm`;
    }
    const items = [...asArray(v?.value), ...(part ?? [])].map(x => (isPlainObject(x) ? `${x.what} on the ${x.where}` : String(x)));
    if (v && v.unit && !Array.isArray(v.value)) return v.unit === 'ft-in' ? String(v.value) : `${v.value} ${v.unit}`;
    return items.join(', ');
}

function joinFor(cast, T, items) {
    const t = cast.traits[T];
    if (t?.type === 'text') return items.join(t.joiner ?? '; ');
    return items;
}

function toEntry(cast, T, v) {
    const t = cast.traits[T];
    let value = v.value;
    if (t?.type === 'text' && Array.isArray(value)) value = value.join(t.joiner ?? '; ');
    if (['list', 'features', 'modifiers'].includes(t?.type) && !Array.isArray(value)) value = [value];
    const e = { value };
    if (v.unit !== undefined) e.unit = v.unit;
    if (v.metric !== undefined) { e.metric = v.metric; e.metricUnit = v.metricUnit; }
    return e;
}

function fieldsOf(S) {
    const out = {};
    for (const [t, v] of S.vals) out[t] = { value: v.value, unit: v.unit, metric: v.metric, metricUnit: v.metricUnit };
    return out;
}

// ---- Limits ----------------------------------------------------------------------------------

function checkResult(cast, r, opts) {
    const vals = r.vals;
    const plan = r.plan;
    const fields = {};
    for (const [t, v] of vals) fields[t] = { value: v.value, unit: v.unit, metric: v.metric };
    let derived = null;
    const getDerived = () => {
        if (derived === null) derived = (opts.derive && plan) ? (opts.derive(plan, fields) ?? {}) : {};
        return derived;
    };
    const num = (name) => {
        const v = vals.get(name);
        if (v) return v.metric ?? (typeof v.value === 'number' ? v.value : Number(v.value));
        const d = getDerived();
        if (name === 'height') return d.height ?? undefined;
        return d.dims?.[name];
    };
    for (const [t, [lo, hi]] of Object.entries(opts.bounds ?? {})) {
        const n = num(t);
        if (n === undefined || !Number.isFinite(n)) continue;
        if (n < lo || n > hi) return `${label(t)} ${round(n, 0.1)} is outside ${lo} to ${hi}`;
    }
    if (plan) {
        for (const [t, [lo, hi]] of Object.entries(plan.limits)) {
            const n = num(t);
            if (n === undefined || !Number.isFinite(n)) continue;
            if (n < lo || n > hi) {
                if (opts.fixed?.[t]) continue;
                return `${label(t)} ${round(n, 0.001)} is outside the ${plan.name} limits ${lo} to ${hi}`;
            }
        }
    }
    for (const name of r.modifiers ?? []) {
        const m = findModifier(cast, name);
        if (m?.appliesTo && !testFinal(cast, vals, m.appliesTo)) return `${m.name} doesn't apply to this base`;
    }
    return null;
}

function testFinal(cast, vals, w) {
    const S = { cast, vals, opts: {}, modifiers: [] };
    return test(S, w);
}

// ---- Small helpers ---------------------------------------------------------------------------

function uniform(rng, lo, hi) {
    return lo + rng() * (hi - lo);
}

function round(n, step) {
    if (!step) return n;
    const r = Math.round(n / step) * step;
    const decimals = Math.max(0, Math.ceil(-Math.log10(step)));
    return Number(r.toFixed(Math.min(10, decimals)));
}

function defaultRound(hi) {
    const a = Math.abs(hi);
    if (a >= 100) return 1;
    if (a >= 10) return 1;
    if (a >= 1) return 0.1;
    if (a >= 0.1) return 0.01;
    return 0.001;
}

function metricFactor(unit) {
    switch (unit) {
        case 'mm': return 0.1;
        case 'cm': return 1;
        case 'm': return 100;
        case 'in': return 2.54;
        case 'ft': return 30.48;
        case 'g': return 0.001;
        case 'kg': return 1;
        case 'lb': return 0.45359237;
        default: return 1;
    }
}

function asArray(v) {
    if (v === undefined || v === null || v === '') return [];
    return Array.isArray(v) ? [...v] : [v];
}

function label(t) {
    return String(t).replace(/^@/, 'list ').replace(/_/g, ' ');
}

/**
 * The body settings a character would get from this cast for the values it already has ("Update
 * to current cast"): the data.body of the list entries its values come from, and its modifiers.
 * @param {object} cast
 * @param {string|null} kindId
 * @param {object} fields  trait -> { value }
 */
export function basisForValues(cast, kindId, fields) {
    const kinds = kindId && cast.kinds[kindId] ? [cast.kinds[kindId]] : Object.values(cast.kinds);
    const bodyData = [];
    const seen = new Set();
    for (const kind of kinds) {
        for (const st of kind.steps) {
            if (st.form !== 'from' || !st.source?.list || seen.has(st.trait)) continue;
            const f = fields[st.trait];
            if (!f) continue;
            for (const v of asArray(f.value)) {
                const e = findEntry(cast, st.source.list, String(isPlainObject(v) ? v.what : v), new Set());
                if (e?.data?.body) {
                    bodyData.push(e.data.body);
                    seen.add(st.trait);
                }
            }
        }
        if (kindId) break;
    }
    const modifiers = [];
    for (const t of Object.values(cast.traits)) {
        if (t.type !== 'modifiers') continue;
        for (const v of asArray(fields[t.key]?.value)) {
            const m = findModifier(cast, v);
            if (m) modifiers.push(m);
        }
    }
    return bodyBasis(cast, bodyData, modifiers);
}
