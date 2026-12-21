// Building spaces (REQUIREMENTS.md SP-1, SP-2, SP-5, SP-7a, SP-7b, F-19a, F-19d, F-22, F-23).
// Pure, no SillyTavern imports. Dice come from the rng the caller passes; nothing here is stored.
//
// A space kind's ranges are written for its defaultSizeClass. Built for another size class or an
// owner, lengths scale by (built-for weight / reference weight)^(1/3) and load limits by the ratio
// itself (SP-7a). Derivations (F-22) are applied to the space kind's own numbers first, then
// everything is scaled, so "a cathedral has a 60 ft ceiling" means 60 ft for the space kind's
// default size class and grows with the space.
//
// A filled space:
// { id, name, aliases, spaceKind, region, owner, hidden, outdoor, made: 'library'|'improvised',
//   builtFor: size class id | 'owner', builtForWeight (lb), scale: { ratio, lengths, loads },
//   core: { floorLength, floorWidth, ceilingHeight, openings, surfaces, ventilation, light,
//           sightlineBlockers, fixedObjects, accommodations, status },   status: intact|damaged|destroyed (SP-15c)
//   how: { <core input>: 'given'|'rolled'|'derived'|'default' }, derived: [text],
//   open: { field: value }, openHow: { field: 'given'|'rolled'|'fixed' }, emitters: [] }

import { applyDerivations, rollOpenFields } from '../setting/derive.js';

const round = (x, step = 0.1) => Math.round(x / step) * step;
const ft = x => Math.round(x * 10) / 10;
const lb = x => Math.round(x);

/** A number from a [lowest, highest] range (uniform). */
function pick([lo, hi], rng) {
    return lo === hi ? lo : lo + (hi - lo) * rng();
}

/** One word from a list. */
function pickWord(list, rng) {
    if (!list?.length) return null;
    return list[Math.min(list.length - 1, Math.floor(rng() * list.length))];
}

/** The reference weight (lb) a space kind's ranges are written for. */
export function kindReferenceWeight(kind, setting) {
    return setting?.rules?.sizeClasses?.[kind?.defaultSizeClass]?.reference ?? null;
}

/**
 * The scale for building a space kind for someone (SP-7a).
 * @param {object} kind
 * @param {object} setting
 * @param {string} builtFor        a size class id, or 'owner'
 * @param {number|null} ownerWeight  the owner's weight (lb) when builtFor is 'owner'
 * @returns {{ ok: boolean, reason?: string, builtForWeight?: number, reference?: number, ratio?: number, lengths?: number, loads?: number }}
 */
export function buildScale(kind, setting, builtFor, ownerWeight = null) {
    const reference = kindReferenceWeight(kind, setting);
    if (!(reference > 0)) return { ok: false, reason: `the space kind "${kind?.id}" names no size class with a reference weight` };
    let w = null;
    if (builtFor === 'owner') {
        if (!(ownerWeight > 0)) return { ok: false, reason: 'built for its owner, but the owner\'s weight is unknown' };
        w = ownerWeight;
    } else {
        w = setting?.rules?.sizeClasses?.[builtFor]?.reference ?? null;
        if (!(w > 0)) return { ok: false, reason: `"${builtFor}" isn't a size class of this setting` };
    }
    const ratio = w / reference;
    return { ok: true, builtForWeight: w, reference, ratio, lengths: Math.cbrt(ratio), loads: ratio };
}

/** A space kind's own numbers, rolled at the kind's scale (before derivations and scaling). */
function rollKindNumbers(kind, rng) {
    const c = kind.core;
    return {
        floorLength: c.floorLength ? pick(c.floorLength, rng) : null,
        floorWidth: c.floorWidth ? pick(c.floorWidth, rng) : null,
        ceilingHeight: !kind.outdoor && c.ceilingHeight ? pick(c.ceilingHeight, rng) : null,
        openings: c.openings.map(o => ({ name: o.name, width: pick(o.width, rng), height: pick(o.height, rng) })),
        surfaces: c.surfaces.map(s => ({ name: s.name, loadLimit: pick(s.loadLimit, rng), absorbent: s.absorbent })),
        ventilation: pickWord(c.ventilation, rng),
        light: pickWord(c.light, rng),
        sightlineBlockers: c.sightlineBlockers.map(b => ({ name: b.name, width: pick(b.width, rng), height: pick(b.height, rng) })),
        fixedObjects: c.fixedObjects.map(o => ({ name: o.name, length: pick(o.length, rng), width: pick(o.width, rng), height: pick(o.height, rng) })),
    };
}

/** Scale rolled numbers (lengths by the cube root, loads by the ratio) and round them for people. */
function scaleNumbers(v, s, written) {
    const len = x => (x === null || x === undefined ? null : ft(x * s.lengths));
    const out = { ...v };
    for (const k of ['floorLength', 'floorWidth', 'ceilingHeight']) if (!written.has(k)) out[k] = len(v[k]);
    if (!written.has('openings')) out.openings = v.openings.map(o => ({ ...o, width: len(o.width), height: len(o.height) }));
    if (!written.has('surfaces')) out.surfaces = v.surfaces.map(x => ({ ...x, loadLimit: lb(x.loadLimit * s.loads) }));
    if (!written.has('sightlineBlockers')) out.sightlineBlockers = v.sightlineBlockers.map(b => ({ ...b, width: len(b.width), height: len(b.height) }));
    if (!written.has('fixedObjects')) out.fixedObjects = v.fixedObjects.map(o => ({ ...o, length: len(o.length), width: len(o.width), height: len(o.height) }));
    return out;
}

const CORE_LABEL = {
    floorLength: 'floor length', floorWidth: 'floor width', ceilingHeight: 'ceiling height', openings: 'openings', surfaces: 'surfaces',
    ventilation: 'ventilation', light: 'light', sightlineBlockers: 'sightline blockers', fixedObjects: 'fixed objects', accommodations: 'accommodations',
    status: 'status',
};

/**
 * Build a space from a space kind: an improvised space (SP-3, SP-4), or the missing parts of a
 * hand-written space profile (given: the values the profile writes, used as written).
 * @param {object} p
 * @param {object} p.kind          normalized space kind
 * @param {object} p.setting       normalized setting
 * @param {string} p.builtFor      size class id or 'owner'
 * @param {number|null} [p.ownerWeight]
 * @param {() => number} p.rng
 * @param {object} [p.given]       { core: {...}, open: {...} } written values
 * @returns {{ ok: boolean, reason?: string, space?: object }}
 */
export function buildFromKind({ kind, setting, builtFor, ownerWeight = null, rng, given = {} }) {
    const scale = buildScale(kind, setting, builtFor, ownerWeight);
    if (!scale.ok) return { ok: false, reason: scale.reason };
    const g = given.core ?? {};
    const written = new Set(Object.keys(g).filter(k => g[k] !== undefined && g[k] !== null && k !== 'builtFor' && k !== 'accommodations' && k !== 'status'));
    // Open fields: written ones kept, rolled ones rolled (F-23): the space kind's, then the setting's.
    const open = rollOpenFields({ ...(setting?.spaceFields ?? {}), ...(kind.fields ?? {}) }, rng, given.open ?? {});
    const rolled = rollKindNumbers(kind, rng);
    // Derivations on the space kind's own numbers (F-22); written values stay as written.
    const der = applyDerivations(kind.derive ?? [], Object.fromEntries(Object.entries(open).map(([k, v]) => [k, v.value])), rolled, [...written]);
    const scaled = scaleNumbers(der.values, scale, new Set());
    const how = {};
    const core = {};
    for (const k of ['floorLength', 'floorWidth', 'ceilingHeight', 'openings', 'surfaces', 'ventilation', 'light', 'sightlineBlockers', 'fixedObjects']) {
        if (written.has(k)) { core[k] = structuredClone(g[k]); how[CORE_LABEL[k]] = 'given'; continue; }
        core[k] = scaled[k];
        const derivedHere = der.applied.some(d => d.target === k || (d.target === 'loadLimit' && k === 'surfaces'));
        how[CORE_LABEL[k]] = derivedHere ? 'derived' : (['ventilation', 'light', 'sightlineBlockers', 'fixedObjects'].includes(k) && !kind.core[k]?.length ? 'default' : 'rolled');
    }
    if (kind.outdoor) {
        if (!written.has('ceilingHeight')) core.ceilingHeight = null;
        if (!written.has('floorLength') && !kind.core.floorLength) core.floorLength = null;
        if (!written.has('floorWidth') && !kind.core.floorWidth) core.floorWidth = null;
    }
    const acc = Array.isArray(g.accommodations) ? g.accommodations : kind.core.accommodations;
    core.accommodations = [...new Set([...(acc ?? []), ...(setting?.rules?.defaultAccommodations ?? [])])];
    how.accommodations = Array.isArray(g.accommodations) ? 'given' : 'default';
    // SP-15c: a space is intact unless its profile says otherwise.
    core.status = g.status ?? 'intact';
    how.status = g.status ? 'given' : 'default';
    return {
        ok: true,
        space: {
            spaceKind: kind.id,
            outdoor: Boolean(kind.outdoor),
            builtFor,
            builtForWeight: scale.builtForWeight,
            scale: { ratio: scale.ratio, lengths: scale.lengths, loads: scale.loads, reference: scale.reference },
            core,
            how,
            derived: der.applied.map(d => `${d.field} "${d.is}" ${d.op === 'set' ? 'sets' : 'multiplies'} ${d.target === 'loadLimit' ? `the ${d.surface} load limit` : CORE_LABEL[d.target] ?? d.target} ${d.op === 'set' ? 'to' : 'by'} ${d.value}`),
            open: Object.fromEntries(Object.entries(open).map(([k, v]) => [k, v.value])),
            openHow: Object.fromEntries(Object.entries(open).map(([k, v]) => [k, v.how])),
        },
    };
}

/**
 * A hand-written space profile, filled for the library (SP-8, SP-14c): what the profile writes is
 * used as written; anything it leaves out is rolled from its space kind (scaled to who it's built
 * for), or defaulted. With no space kind, every core input must be written (the validator says so).
 * @param {object} data       space block data (readProfilesFile(): { id, name, aliases, spaceKind, region, owner, core, open, hidden, emitters })
 * @param {object} setting
 * @param {() => number} rng
 * @param {(owner: string) => number|null} ownerWeightOf   the owner's weight (lb), when built for its owner
 * @returns {{ ok: boolean, reason?: string, space?: object }}
 */
export function fillSpaceProfile(data, setting, rng, ownerWeightOf = () => null) {
    const kind = data.spaceKind ? setting?.spaceKinds?.[data.spaceKind] ?? null : null;
    const sizeClasses = Object.keys(setting?.rules?.sizeClasses ?? {});
    let builtFor = data.core?.builtFor ?? null;
    let ownerWeight = null;
    // SP-7c: a space kind built for its owner sizes a profile with an owner and no "built for" line to that
    // owner, when the owner's weight is known; otherwise the space kind's default size class.
    if (!builtFor && kind?.builtForOwner && data.owner) {
        const w = ownerWeightOf(data.owner);
        if (w > 0) { builtFor = 'owner'; ownerWeight = w; }
    }
    builtFor ??= kind?.defaultSizeClass ?? (sizeClasses.length === 1 ? sizeClasses[0] : null);
    if (builtFor === 'owner' && ownerWeight === null) ownerWeight = ownerWeightOf(data.owner);
    const base = {
        id: data.id,
        name: data.name,
        aliases: [...(data.aliases ?? [])],
        region: data.region ?? setting?.defaultRegion ?? null,
        owner: data.owner ?? null,
        hidden: data.hidden ?? null,
        emitters: structuredClone(data.emitters ?? []),
        made: 'library',
    };
    if (kind) {
        const r = buildFromKind({ kind, setting, builtFor, ownerWeight, rng, given: { core: data.core ?? {}, open: data.open ?? {} } });
        if (!r.ok) return { ok: false, reason: `${data.name}: ${r.reason}.` };
        return { ok: true, space: { ...base, ...r.space } };
    }
    // No space kind: everything written (the validator refuses a profile that misses a core input).
    const c = data.core ?? {};
    if (!builtFor) return { ok: false, reason: `${data.name}: "built for" is missing and there is no space kind to take it from.` };
    let builtForWeight = null;
    if (builtFor === 'owner') {
        builtForWeight = ownerWeight;
        if (!(builtForWeight > 0)) return { ok: false, reason: `${data.name}: built for its owner, but the owner's weight is unknown.` };
    } else builtForWeight = setting?.rules?.sizeClasses?.[builtFor]?.reference ?? null;
    const core = {
        floorLength: c.floorLength ?? null,
        floorWidth: c.floorWidth ?? null,
        ceilingHeight: c.ceilingHeight ?? null,
        openings: structuredClone(c.openings ?? []),
        surfaces: structuredClone(c.surfaces ?? []),
        ventilation: c.ventilation ?? 'normal',
        light: c.light ?? 'normal',
        sightlineBlockers: structuredClone(c.sightlineBlockers ?? []),
        fixedObjects: structuredClone(c.fixedObjects ?? []),
        accommodations: [...new Set([...(c.accommodations ?? []), ...(setting?.rules?.defaultAccommodations ?? [])])],
        status: c.status ?? 'intact',
    };
    const how = {};
    for (const [k, label] of Object.entries(CORE_LABEL)) how[label] = c[k] !== undefined && c[k] !== null ? 'given' : 'default';
    const open = rollOpenFields(setting?.spaceFields ?? {}, rng, data.open ?? {});
    return {
        ok: true,
        space: {
            ...base,
            spaceKind: null,
            outdoor: c.ceilingHeight === undefined || c.ceilingHeight === null,
            builtFor,
            builtForWeight,
            scale: null,
            core,
            how,
            derived: [],
            open: Object.fromEntries(Object.entries(open).map(([k, v]) => [k, v.value])),
            openHow: Object.fromEntries(Object.entries(open).map(([k, v]) => [k, v.how])),
        },
    };
}

/** Core outputs of a space (F-19d): floor area (sq ft) and volume (cu ft); an outdoor space has neither. */
export function spaceOutputs(space) {
    const c = space?.core ?? {};
    if (!space || space.outdoor || !(c.floorLength > 0) || !(c.floorWidth > 0)) return { floorArea: null, volume: null };
    const floorArea = round(c.floorLength * c.floorWidth, 1);
    const volume = c.ceilingHeight > 0 ? round(c.floorLength * c.floorWidth * c.ceilingHeight, 1) : null;
    return { floorArea, volume };
}

/**
 * The space with its accommodations in effect (SP-7b): each one does exactly one thing.
 * - "multiply load": one surface's load limit times k;
 * - "add opening": an opening of the given size is added;
 * - "count as built-for": occupants count as the built-for size class (occupantWeight()).
 * @returns {{ openings, surfaces, occupantsCountAs: string|null, applied: Array<{ id, name, effect, text }>, notes: string[] }}
 */
export function effectiveSpace(space, setting) {
    const openings = structuredClone(space?.core?.openings ?? []);
    const surfaces = structuredClone(space?.core?.surfaces ?? []);
    const applied = [];
    const notes = [];
    let countsAs = null;
    for (const id of space?.core?.accommodations ?? []) {
        const a = setting?.rules?.accommodations?.[id];
        if (!a) { notes.push(`the accommodation "${id}" isn't in this setting, so it does nothing`); continue; }
        if (a.effect === 'multiply load') {
            const s = surfaces.find(x => x.name.toLowerCase() === a.surface);
            if (!s) { notes.push(`${a.name}: this space has no surface called "${a.surface}"`); continue; }
            s.loadLimit = lb(s.loadLimit * a.by);
            applied.push({ id, name: a.name, effect: a.effect, text: `${a.name}: the ${a.surface} holds ${a.by} times as much (${s.loadLimit.toLocaleString('en-US')} lb)` });
        } else if (a.effect === 'add opening') {
            openings.push({ name: a.opening.name, width: a.opening.width, height: a.opening.height, from: id });
            applied.push({ id, name: a.name, effect: a.effect, text: `${a.name}: adds an opening, ${a.opening.name} ${a.opening.width} ft x ${a.opening.height} ft` });
        } else if (a.effect === 'count as built-for') {
            countsAs = space.builtFor;
            applied.push({ id, name: a.name, effect: a.effect, text: `${a.name}: everyone inside counts as ${space.builtFor === 'owner' ? `its owner's size (${lb(space.builtForWeight).toLocaleString('en-US')} lb)` : `the ${setting.rules.sizeClasses[space.builtFor]?.name ?? space.builtFor} size class`}` });
        }
    }
    return { openings, surfaces, occupantsCountAs: countsAs, applied, notes };
}

/**
 * The weight (lb) an occupant counts as inside a space: their own, or, with a "count as built-for"
 * accommodation, the weight the space is built for (SP-7b).
 */
export function occupantWeight(space, weightLb, setting) {
    const eff = effectiveSpace(space, setting);
    return eff.occupantsCountAs ? space.builtForWeight : weightLb;
}
