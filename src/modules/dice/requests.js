// Requests for characters: what the panel (Phase 2) and the per-turn call (Phase 3) may ask the
// dice for. Only what the chat's cast defines can be asked for: its kinds, its request
// vocabulary (with aliases) and its bounds. Pure; no SillyTavern imports.

import { normalizeFieldName, parseMeasurement } from '../../core/fields.js';
import { isPlainObject } from '../../core/util.js';
import { findModifier, traitUnit, valuesForTraitDisplay } from '../../core/cast/load.js';
import { columnHas, columnNeedsFor } from '../../core/cast/roll.js';

/**
 * The request "menu" of a cast: per kind, the traits that can be asked for and their values.
 * @returns {{ kinds: Array<{ id, name }>, traits: Array<{ key, label, type, request, values: string[]|null, unit, bounds }>, aliases, groups, maxPerRequest }}
 */
export function requestMenu(cast) {
    const traits = [];
    for (const key of cast.requests.vocabulary) {
        const t = cast.traits[key];
        if (!t || t.type === 'hidden') continue;
        let values = null;
        if (['choice', 'list', 'modifiers'].includes(t.type) || key === 'body_plan') {
            values = valuesForTraitDisplay(cast, key);
            if (key === 'body_plan') values = Object.values(cast.bodyPlans).map(bp => bp.id);
            if (t.type === 'modifiers') values = Object.values(cast.modifiers).map(m => m.name);
        }
        traits.push({
            key,
            label: t.label,
            type: t.type,
            request: t.request || 'replace',
            values,
            unit: traitUnit(cast, key),
            bounds: cast.requests.bounds[key] ?? null,
        });
    }
    const dims = new Set();
    for (const bp of Object.values(cast.bodyPlans)) for (const d of Object.keys(bp.dims)) dims.add(d);
    const sizeBounds = Object.entries(cast.requests.bounds).filter(([k]) => k === 'height' || (dims.has(k) && !cast.traits[k])).map(([k, b]) => ({ key: k, bounds: b }));
    return {
        kinds: Object.values(cast.kinds).map(k => ({ id: k.id, name: k.name })),
        traits,
        sizes: sizeBounds,
        aliases: Object.keys(cast.requests.aliases),
        groups: Object.values(cast.requests.groups).map(g => ({ id: g.id, kind: g.kind, count: g.count, shared: g.shared, fromYou: g.fromYou ?? [] })),
        maxPerRequest: cast.requests.maxPerRequest,
    };
}

/**
 * Check and tidy one request against the cast.
 * @param {object} cast
 * @param {{ kind?: string, count?: number, group?: string, specifics?: object, bounds?: object, words?: string[] }} req
 *   specifics: trait -> value (text, or a list for list traits); bounds: trait or body size -> [lo, hi]
 *   (in the trait's unit, or cm/kg); words: aliases typed by the user ("collie", "freshie").
 * @returns {{ ok: boolean, request: object|null, problems: string[] }}
 */
export function checkRequest(cast, req) {
    const problems = [];
    const out = { kind: null, count: 1, group: null, shared: [], fromYou: [], specifics: {}, bounds: {} };
    if (!isPlainObject(req)) return { ok: false, request: null, problems: ['The request is empty.'] };

    if (req.group) {
        const g = cast.requests.groups[String(req.group).toLowerCase()];
        if (!g) problems.push(`This cast has no group called "${req.group}".`);
        else {
            out.group = g.id;
            out.kind = g.kind;
            out.shared = g.shared;
            out.fromYou = g.fromYou ?? [];
            out.count = clampCount(req.count ?? g.count[0], g.count[0], g.count[1]);
            Object.assign(out.specifics, g.specifics);
        }
    }
    if (!out.kind) {
        const kind = req.kind ? findKind(cast, req.kind) : (Object.keys(cast.kinds).length === 1 ? Object.values(cast.kinds)[0] : null);
        if (!kind) problems.push(req.kind ? `This cast has no kind called "${req.kind}". It has: ${Object.values(cast.kinds).map(k => k.name).join(', ')}.` : 'Choose a kind of character.');
        else out.kind = kind.id;
    }
    if (!out.group) {
        const n = Number(req.count ?? 1);
        if (!Number.isInteger(n) || n < 1) problems.push('Ask for at least one character.');
        else out.count = n;
    }
    if (out.count > cast.requests.maxPerRequest) {
        problems.push(`This cast allows at most ${cast.requests.maxPerRequest} characters per request.`);
        out.count = cast.requests.maxPerRequest;
    }

    // Aliases first; what is written out explicitly wins over an alias.
    for (const w of req.words ?? []) {
        const a = cast.requests.aliases[String(w).toLowerCase().trim()];
        if (!a) { problems.push(`"${w}" isn't a word this cast knows.`); continue; }
        for (const [k, spec] of Object.entries(a)) {
            if (spec.range) out.bounds[k] = spec.range;
            else out.specifics[k] = spec.value;
        }
    }
    for (const [k, v] of Object.entries(req.specifics ?? {})) {
        if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
        out.specifics[normalizeFieldName(k)] = v;
    }

    // Each specific: a known, requestable trait with a value the cast can produce.
    const specifics = {};
    for (const [k, v] of Object.entries(out.specifics)) {
        if (k === 'name') {
            specifics.name = String(v).trim();
            continue;
        }
        const t = cast.traits[k];
        if (!t || t.type === 'hidden') { problems.push(`"${k.replace(/_/g, ' ')}" isn't a trait in this cast.`); continue; }
        if (!cast.requests.vocabulary.includes(k) && !t.request) { problems.push(`${t.label} can't be asked for in this cast.`); continue; }
        const r = checkValue(cast, t, v);
        if (r.problem) problems.push(r.problem);
        else specifics[k] = r.value;
    }
    out.specifics = specifics;

    // Bounds: inside the cast's widest range; measures in cm/kg.
    const bounds = {};
    for (const [k0, b] of Object.entries({ ...out.bounds, ...(req.bounds ?? {}) })) {
        const k = normalizeFieldName(k0);
        if (!Array.isArray(b) || b.length !== 2) continue;
        let [lo, hi] = b.map(x => (x === null || x === '' || x === undefined ? null : x));
        const unit = traitUnit(cast, k);
        lo = toMetric(lo, unit);
        hi = toMetric(hi, unit);
        const widest = cast.requests.bounds[k];
        if (lo === null) lo = widest ? widest[0] : -Infinity;
        if (hi === null) hi = widest ? widest[1] : Infinity;
        if (!Number.isFinite(lo) && !Number.isFinite(hi)) continue;
        if (lo > hi) { problems.push(`The ${k.replace(/_/g, ' ')} range runs backwards.`); continue; }
        if (widest && (lo < widest[0] || hi > widest[1])) {
            problems.push(`This cast allows ${k.replace(/_/g, ' ')} from ${widest[0]} to ${widest[1]}${unitWord(cast, k)}.`);
            continue;
        }
        bounds[k] = [lo, hi];
    }
    out.bounds = bounds;

    // A requested modifier must be able to apply to what else was asked for, including what that
    // implies (a border collie is canine).
    const implied = impliedValues(cast, out.kind, specifics, problems);
    columnProblems(cast, out.kind, specifics, implied, problems);
    for (const [k, v] of Object.entries(specifics)) {
        if (cast.traits[k]?.type !== 'modifiers') continue;
        for (const name of [].concat(v)) {
            const m = findModifier(cast, name);
            if (!m?.appliesTo) continue;
            for (const test of m.appliesTo.tests) {
                const asked = implied[test.trait];
                if (asked === undefined) continue;
                if (valueMatches(cast, test, asked)) continue;
                const why = implied.from?.[test.trait];
                problems.push(`${m.name} can't apply to a character whose ${cast.traits[test.trait]?.label ?? test.trait.replace(/_/g, ' ')} is "${[].concat(asked).join(', ')}"${why ? ` (that comes with ${why.trait.replace(/_/g, ' ')} "${why.value}")` : ''}.`);
            }
        }
    }
    return { ok: !problems.length, request: out, problems };
}

/**
 * Asked-for values plus everything they imply, followed through (a "border collie" breed sets
 * species "dog", and "dog" sets category "canine"). Reports asks that contradict each other.
 */
function impliedValues(cast, kindId, specifics, problems = []) {
    const out = { ...specifics };
    const from = {};    // implied trait -> the asked trait and value it came from
    const kind = cast.kinds[kindId];
    if (!kind) return out;
    const label = t => cast.traits[t]?.label ?? t.replace(/_/g, ' ');
    const todo = Object.keys(specifics);
    const done = new Set();
    while (todo.length) {
        const k = todo.shift();
        if (done.has(k)) continue;
        done.add(k);
        const v = out[k];
        if (cast.traits[k]?.type !== 'choice' && k !== 'body_plan') continue;
        if (typeof v !== 'string') continue;
        const st = kind.steps.find(x => x.trait === k && x.form === 'from' && x.source?.list && findEntrySet(cast, x.source.list, v.toLowerCase(), new Set()));
        const e = st ? findEntrySet(cast, st.source.list, v.toLowerCase(), new Set()) : null;
        const root = from[k] ?? { trait: k, value: v };
        for (const [sk, sv] of Object.entries(e ?? {})) {
            if (sv.startsWith('@')) continue;
            if (out[sk] === undefined) {
                out[sk] = sv;
                from[sk] = root;
                todo.push(sk);
            } else if (String(out[sk]).toLowerCase() !== sv.toLowerCase()) {
                // Two asks that can't go together (a border collie wolf; a border collie cat).
                const other = from[sk] ? `"${from[sk].value}" (${label(from[sk].trait)}) means ${label(sk)} "${out[sk]}"` : `you asked for ${label(sk)} "${out[sk]}"`;
                problems.push(`"${root.value}" (${label(root.trait)}) comes with ${label(sk)} "${sv}", but ${other}.`);
            }
        }
    }
    Object.defineProperty(out, 'from', { value: from, enumerable: false });
    return out;
}

/**
 * Asked-for values the dice take from a column of another trait (a body plan from the species'
 * "plans"): that trait, when asked for or implied, must offer the value, and some option must.
 */
function columnProblems(cast, kindId, specifics, implied, problems) {
    const kind = cast.kinds[kindId];
    if (!kind) return;
    const label = t => cast.traits[t]?.label ?? t.replace(/_/g, ' ');
    for (const n of columnNeedsFor(kind, Object.fromEntries(Object.entries(specifics)
        .filter(([k]) => cast.traits[k]?.request !== 'append')
        .map(([k, v]) => [k, { value: v }])))) {
        const T = Object.keys(specifics).find(k => kind.steps.some(x => x.trait === k && x.source?.column?.trait === n.trait && x.source.column.col === n.col));
        const lists = kind.steps.filter(x => x.trait === n.trait && x.form === 'from' && x.source?.list).map(x => x.source.list);
        if (!lists.length) continue;
        const entries = lists.flatMap(l => leafEntries(cast, l));
        const known = implied[n.trait];
        if (known !== undefined) {
            const e = entries.find(x => x.value.toLowerCase() === String(known).toLowerCase());
            const col = e?.data?.[n.col];
            if (col === undefined || col === null || columnHas(cast, col, n.value)) continue;
            const offers = [].concat(col).map(String).join(', ');
            const what = label(n.trait);
            problems.push(`${what[0].toUpperCase()}${what.slice(1)} "${known}" can't have ${label(T)} "${n.value}" in this cast (it can have: ${offers}).`);
        } else if (!entries.some(x => x.data?.[n.col] !== undefined && columnHas(cast, x.data[n.col], n.value))) {
            problems.push(`No ${label(n.trait)} in this cast can have ${label(T)} "${n.value}".`);
        }
    }
}

/** Leaf entries of a list with the data they carry (a referring entry's data applies to its leaves). */
function leafEntries(cast, listId, seen = new Set(), inherited = null) {
    if (seen.has(listId)) return [];
    seen.add(listId);
    const out = [];
    for (const e of cast.lists[listId]?.entries ?? []) {
        if (e.ref) out.push(...leafEntries(cast, e.ref, seen, e.data || inherited ? { ...(inherited ?? {}), ...(e.data ?? {}) } : null));
        else out.push({ value: e.value, data: inherited || e.data ? { ...(inherited ?? {}), ...(e.data ?? {}) } : null });
    }
    return out;
}

function findEntrySet(cast, listId, value, seen) {
    if (seen.has(listId)) return null;
    seen.add(listId);
    for (const e of cast.lists[listId]?.entries ?? []) {
        if (e.ref) {
            const sub = findEntrySet(cast, e.ref, value, seen);
            if (sub) return { ...(e.set ?? {}), ...sub };
        } else if (e.value.toLowerCase() === value) return e.set ?? {};
    }
    return null;
}

function findKind(cast, k) {
    const v = String(k).toLowerCase().trim();
    return cast.kinds[k] ?? Object.values(cast.kinds).find(x => x.id.toLowerCase() === v || x.name.toLowerCase() === v) ?? null;
}

function clampCount(n, lo, hi) {
    const x = Math.round(Number(n));
    return Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : lo;
}

function checkValue(cast, t, v) {
    if (t.type === 'measure') {
        const m = parseMeasurement(String(v)) ?? parseMeasurement(`${v} ${traitUnit(cast, t.key)}`);
        if (!m) return { problem: `${t.label} needs a measurement, like ${t.dimension === 'mass' ? '60 kg' : '170 cm'}.` };
        return { value: `${m.value}${m.unit === 'ft-in' ? '' : ` ${m.unit}`}` };
    }
    if (t.type === 'number') {
        const n = Number(String(v).replace(/[^0-9.+-]/g, ''));
        if (!Number.isFinite(n)) return { problem: `${t.label} needs a number.` };
        return { value: n };
    }
    if (t.key === 'body_plan') {
        const bp = Object.values(cast.bodyPlans).find(p => p.id.toLowerCase() === String(v).toLowerCase() || p.name.toLowerCase() === String(v).toLowerCase());
        return bp ? { value: bp.id } : { problem: `"${v}" isn't a body plan in this cast.` };
    }
    if (t.type === 'modifiers') {
        const names = [].concat(v).map(String);
        const out = [];
        for (const n of names) {
            const m = findModifier(cast, n);
            if (!m) return { problem: `"${n}" isn't a ${t.label} in this cast.` };
            out.push(m.id);
        }
        if (t.max && out.length > t.max) return { problem: `A character can have at most ${t.max} ${t.label}.` };
        return { value: out };
    }
    if (t.type === 'choice') {
        const all = valuesForTraitDisplay(cast, t.key);
        if (!all.length) return { value: String(v).trim() };
        const hit = all.find(x => x.toLowerCase() === String(v).toLowerCase().trim());
        return hit ? { value: hit } : { problem: `"${v}" isn't a possible ${t.label} in this cast.` };
    }
    if (t.type === 'list' || t.type === 'features') {
        const items = Array.isArray(v) ? v : String(v).split(/\s*[,;]\s*/);
        return { value: items.map(x => (isPlainObject(x) ? x : String(x).trim())).filter(Boolean) };
    }
    return { value: String(v).trim() };
}

function valueMatches(cast, test, asked) {
    const vals = [].concat(asked).map(x => String(x).toLowerCase());
    switch (test.kind) {
        case 'eq': return vals.includes(String(test.value).toLowerCase());
        case 'any': return test.options.some(o => (o.value !== undefined ? vals.includes(o.value.toLowerCase()) : true));
        default: return true;
    }
}

function toMetric(x, unit) {
    if (x === null || x === undefined) return null;
    if (typeof x === 'number') {
        if (!unit) return x;
        const m = parseMeasurement(`${x} ${unit}`);
        return m ? m.metric : x;
    }
    const m = parseMeasurement(String(x));
    if (m) return m.metric;
    const n = Number(x);
    return Number.isFinite(n) ? toMetric(n, unit) : null;
}

function unitWord(cast, k) {
    const t = cast.traits[k];
    if (t?.type === 'measure') return t.dimension === 'mass' ? ' kg' : ' cm';
    if (!t) return ' cm';
    return t.unit ? ` ${t.unit}` : '';
}

// ---- Requests from the utility call (Phase 3: REQUIREMENTS.md U-9a to U-9d, D-7b) -----------------

/** Trait types code computes with: a value the dice cast can't produce is left for the dice to roll. */
const COMPUTED = new Set(['measure', 'number', 'modifiers']);

/**
 * Check one request the utility call made from the player's message. Unlike the panel (checkRequest), it is
 * refused only when its character kind or request group doesn't exist (U-9d); everything else is
 * clamped or kept and noted (S-9):
 * - a stated detail outside the request vocabulary, or a value the dice cast can't produce, is kept as
 *   stated with source "you" and logged (U-9c). A value of a trait code computes with (a measurement,
 *   a number, a modifier, the body plan) that the dice cast can't use is left for the dice and logged;
 * - a count outside the request group's range or the dice cast's maximum is clamped and logged.
 * @param {object} cast
 * @param {{ kind?: string, group?: string, count?: number, specifics?: object, bounds?: object }} req
 * @returns {{ ok: boolean, refused?: string, request?: { kind, count, group, shared, fromYou, specifics, kept, bounds, countStated }, notes: string[] }}
 */
export function checkChatRequest(cast, req) {
    const notes = [];
    const out = { kind: null, count: 1, group: null, shared: [], fromYou: [], specifics: {}, kept: {}, bounds: {}, countStated: false };
    const n = req.count === undefined || req.count === null ? null : Number(req.count);
    if (req.group !== undefined && req.group !== null && req.group !== '') {
        const g = cast.requests.groups[String(req.group).toLowerCase().trim()];
        if (!g) return { ok: false, refused: `This dice cast has no request group "${req.group}". It has: ${Object.keys(cast.requests.groups).join(', ') || 'none'}.`, notes };
        out.group = g.id;
        out.kind = g.kind;
        out.shared = g.shared;
        out.fromYou = g.fromYou ?? [];
        Object.assign(out.specifics, g.specifics);
        if (req.kind && findKind(cast, req.kind)?.id !== g.kind) notes.push(`The request group ${g.id} rolls ${cast.kinds[g.kind]?.name ?? g.kind} characters, so the character kind "${req.kind}" was not used.`);
        if (n === null || !Number.isFinite(n)) out.count = g.count[0];
        else {
            out.count = clampCount(n, g.count[0], g.count[1]);
            out.countStated = true;
            if (out.count !== n) notes.push(`The request group ${g.id} takes ${g.count[0]} to ${g.count[1]} characters, so ${n} became ${out.count}.`);
        }
    } else {
        const kind = req.kind ? findKind(cast, req.kind) : (Object.keys(cast.kinds).length === 1 ? Object.values(cast.kinds)[0] : null);
        if (!kind) {
            return {
                ok: false,
                refused: req.kind
                    ? `This dice cast has no character kind "${req.kind}". It has: ${Object.values(cast.kinds).map(k => k.id).join(', ') || 'none'}.`
                    : `The request names no character kind, and this dice cast has several: ${Object.values(cast.kinds).map(k => k.id).join(', ')}.`,
                notes,
            };
        }
        out.kind = kind.id;
        if (n !== null) {
            const whole = Math.round(n);
            if (!Number.isFinite(n) || whole < 1) notes.push(`"${req.count}" isn't a number of people, so one character is rolled.`);
            else {
                out.count = whole;
                out.countStated = true;
                if (whole !== n) notes.push(`${n} people became ${whole}.`);
            }
        }
    }
    if (out.count > cast.requests.maxPerRequest) {
        notes.push(`This dice cast rolls at most ${cast.requests.maxPerRequest} characters per request, so ${out.count} became ${cast.requests.maxPerRequest}.`);
        out.count = cast.requests.maxPerRequest;
    }

    for (const [k0, v] of Object.entries(isPlainObject(req.specifics) ? req.specifics : {})) {
        if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
        const k = normalizeFieldName(k0);
        if (!k) continue;
        if (k === 'name') {
            if (typeof v === 'string' && v.trim()) out.specifics.name = v.trim();
            else notes.push('The stated name was not text, so the dice name the character.');
            continue;
        }
        const t = cast.traits[k];
        const said = Array.isArray(v) ? v.map(x => String(isPlainObject(x) ? x.what ?? '' : x)).filter(Boolean).join(', ') : String(isPlainObject(v) ? v.value ?? '' : v);
        if (!said.trim()) continue;
        if (!t) {
            out.kept[k] = said.trim();
            notes.push(`"${k.replace(/_/g, ' ')}" isn't a trait in this dice cast, so it is kept as a free trait: ${said.trim()} (source you).`);
            continue;
        }
        if (t.type === 'hidden') {
            notes.push(`${k.replace(/_/g, ' ')} is worked out by the dice cast, so the stated value was not used.`);
            continue;
        }
        const askable = cast.requests.vocabulary.includes(k) || Boolean(t.request);
        const r = checkValue(cast, t, v);
        if (r.problem) {
            if (COMPUTED.has(t.type) || k === 'body_plan') {
                notes.push(`${r.problem} The dice roll ${t.label}.`);
                continue;
            }
            out.kept[k] = said.trim();
            notes.push(`"${said.trim()}" isn't a ${t.label} this dice cast can roll, so it is kept as stated (source you).`);
            continue;
        }
        if (!askable) {
            out.kept[k] = r.value;
            notes.push(`${t.label} isn't in this dice cast's request vocabulary, so it is kept as stated (source you).`);
            continue;
        }
        out.specifics[k] = r.value;
    }

    // Bounds: a range outside the dice cast's widest is left out and logged.
    for (const [k0, b] of Object.entries(isPlainObject(req.bounds) ? req.bounds : {})) {
        const k = normalizeFieldName(k0);
        if (!Array.isArray(b) || b.length !== 2) { notes.push(`The ${k.replace(/_/g, ' ')} range should be [lowest, highest]; it was left out.`); continue; }
        const unit = traitUnit(cast, k);
        let lo = toMetric(b[0] === '' ? null : b[0], unit);
        let hi = toMetric(b[1] === '' ? null : b[1], unit);
        const widest = cast.requests.bounds[k];
        if (!widest && !cast.traits[k]) { notes.push(`"${k.replace(/_/g, ' ')}" has no range in this dice cast; the range was left out.`); continue; }
        if (lo === null) lo = widest ? widest[0] : -Infinity;
        if (hi === null) hi = widest ? widest[1] : Infinity;
        if (lo > hi) { notes.push(`The ${k.replace(/_/g, ' ')} range runs backwards; it was left out.`); continue; }
        if (widest && (hi < widest[0] || lo > widest[1])) { notes.push(`This dice cast allows ${k.replace(/_/g, ' ')} from ${widest[0]} to ${widest[1]}${unitWord(cast, k)}; the range was left out.`); continue; }
        if (widest && (lo < widest[0] || hi > widest[1])) {
            notes.push(`The ${k.replace(/_/g, ' ')} range was narrowed to what this dice cast allows (${widest[0]} to ${widest[1]}${unitWord(cast, k)}).`);
            lo = Math.max(lo, widest[0]);
            hi = Math.min(hi, widest[1]);
        }
        out.bounds[k] = [lo, hi];
    }

    // Asks that can't go together are noted, never refused (U-9d): what you said is kept.
    const problems = [];
    const implied = impliedValues(cast, out.kind, out.specifics, problems);
    columnProblems(cast, out.kind, out.specifics, implied, problems);
    for (const p of problems) notes.push(`${p} Both are kept as stated; the dice roll around them.`);
    return { ok: true, request: out, notes };
}

/** A character kind by id or name (case doesn't matter), or null. */
export function findCharacterKind(cast, k) {
    return k ? findKind(cast, k) : null;
}
