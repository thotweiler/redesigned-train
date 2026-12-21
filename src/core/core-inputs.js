// Engine core inputs (REQUIREMENTS.md F-18 to F-20): the short fixed list of values code computes
// with, for characters (F-19b) and spaces (F-19a). Every character and every space has each one,
// given or defaulted; these functions say which, so the validator and the panel can show it.
// Open fields (F-21) are everything else: stored, shown, never computed with.
//
// Pure and dependency-free apart from ./fields.js, ./profile-keys.js and ./setting/derive.js: bundled into the
// standalone validator.

import { lengthFt, parseMeasurement, weightLb } from './fields.js';
import { applyDerivations } from './setting/derive.js';

/** F-19b, in the order the author's guide lists them. */
export const CHARACTER_CORE_INPUTS = Object.freeze(['height or length', 'weight', 'per-character variation', 'body plan', 'body features', 'outfit items', 'movement override', 'emitters', 'conditions', 'status', 'tier', 'values']);
/** F-19a (status arrives with Phase 3, SP-15c, and is not read before then). */
export const SPACE_CORE_INPUTS = Object.freeze(['floor length', 'floor width', 'ceiling height', 'openings', 'built-for size class', 'surfaces', 'ventilation', 'sightline blockers', 'light', 'accommodations', 'fixed objects', 'region', 'status']);

/** Tier when a profile names none: major (REQUIREMENTS.md PR-2c). Rolled characters start major; invented extras are extras. */
export const DEFAULT_TIER = Object.freeze({ 'hand-written': 'major', rolled: 'major', invented: 'extra' });

/** "green scarf (neck); boots (left foot, right foot)" -> [{ name, areas }]. Plain text keeps no areas. */
export function parseOutfit(value) {
    if (Array.isArray(value)) return value.map(v => (typeof v === 'object' && v ? { name: String(v.name ?? ''), areas: Array.isArray(v.areas) ? v.areas.map(String) : [] } : { name: String(v), areas: [] }));
    const out = [];
    for (const part of String(value ?? '').split(';').map(s => s.trim()).filter(Boolean)) {
        const m = part.match(/^(.+?)\s*\(([^)]*)\)\s*$/);
        if (m) out.push({ name: m[1].trim(), areas: m[2].split(',').map(s => s.trim()).filter(Boolean) });
        else out.push({ name: part, areas: [] });
    }
    return out;
}

const fieldValue = (fields, k) => (fields && fields[k] ? fields[k] : null);

function measureOf(f) {
    if (!f) return null;
    if (f.metricUnit) return { value: f.value, unit: f.unit, metric: f.metric, metricUnit: f.metricUnit };
    return parseMeasurement(String(f.value));
}

/**
 * A character's fields with the setting file's character derivations applied (F-22): a rule sets or
 * multiplies weight or height from one of the character's open-field values. Only a weight or height
 * the dice rolled, or one nothing gives, is changed; a written one (profile, persona block, you, the
 * story) is used as written.
 * @returns {{ fields: object, applied: Array, skipped: Array }}
 */
export function derivedCharacterFields(fields, setting) {
    const derive = setting?.characterDerive ?? [];
    if (!derive.length) return { fields, applied: [], skipped: [] };
    const h = measureOf(fieldValue(fields, 'height'));
    const w = measureOf(fieldValue(fields, 'weight'));
    const open = Object.fromEntries(Object.entries(fields ?? {}).map(([k, f]) => [k, f?.value]));
    // Written: in a profile, the persona block, by you or by the story. Only rolled values (and
    // missing ones) are the setting's to change.
    const isWritten = k => Boolean(fields?.[k]) && fields[k].src !== 'roll';
    const written = ['weight', 'height'].filter(isWritten);
    const r = applyDerivations(derive, open, { weight: w ? weightLb(w) : null, height: h ? lengthFt(h) : null }, written);
    if (!r.applied.length) return { fields, applied: r.applied, skipped: r.skipped };
    const out = { ...fields };
    for (const d of r.applied) {
        const v = Math.round(r.values[d.target] * 100) / 100;
        out[d.target] = { ...parseMeasurement(`${v} ${d.target === 'weight' ? 'lb' : 'ft'}`), derived: true };
    }
    return { fields: out, applied: r.applied, skipped: r.skipped };
}

/**
 * The core inputs of one character.
 * @param {{ fields: object, profile?: object, madeFrom?: string }} c   a character record, or a block's data
 *   shaped the same way ({ fields, profile }, with bodyPlan and features folded into fields).
 * @returns {{ inputs: Object<string, { value: any, how: 'given'|'derived'|'default', note: string }> }}
 */
export function characterCoreInputs(c, { setting = null, status = null } = {}) {
    const der = derivedCharacterFields(c?.fields ?? {}, setting);
    const fields = der.fields;
    const profile = c?.profile ?? {};
    const inputs = {};
    const put = (k, value, how, note = '') => { inputs[k] = { value, how, note }; };

    const h = measureOf(fieldValue(fields, 'height')) ?? measureOf(fieldValue(fields, 'length'));
    const w = measureOf(fieldValue(fields, 'weight'));
    const heightFt = h ? lengthFt(h) : null;
    const lb = w ? weightLb(w) : null;
    const plan = fieldValue(fields, 'body_plan')?.value ?? null;
    const ruleNote = t => {
        const a = der.applied.find(d => d.target === t);
        if (a) return `ft, ${a.op === 'set' ? 'set' : `multiplied by ${a.value}`} by the setting file because ${a.field.replace(/_/g, ' ')} is ${a.is}`;
        const k = der.skipped.find(d => d.target === t && d.reason === 'written in the profile');
        return k ? `as written (the setting file's rule for ${k.field.replace(/_/g, ' ')} ${k.is} leaves a written value alone)` : '';
    };
    const isDerived = k => Boolean(fields[k]?.derived);
    if (heightFt !== null) put('height or length', Math.round(heightFt * 100) / 100, isDerived('height') ? 'derived' : 'given', ruleNote('height') || 'ft');
    else if (lb !== null && plan) put('height or length', null, 'derived', 'worked out from weight by the body math');
    else put('height or length', null, 'default', 'unknown, so this character is left out of size math');
    if (lb !== null) put('weight', Math.round(lb * 100) / 100, isDerived('weight') ? 'derived' : 'given', ruleNote('weight').replace(/^ft, /, 'lb, ') || 'lb');
    else if (heightFt !== null && plan) put('weight', null, 'derived', 'estimated from height by the body math');
    else put('weight', null, 'default', 'unknown, so this character is left out of size math');
    const v = fieldValue(fields, 'body_variation');
    put('per-character variation', v ? v.value : 0, v ? 'given' : 'default', v ? '' : 'none (0)');
    put('body plan', plan, plan ? 'given' : 'default', plan ? '' : 'none, so this character is left out of size and visibility math');
    const feats = fieldValue(fields, 'features')?.value;
    put('body features', Array.isArray(feats) ? feats : [], Array.isArray(feats) && feats.length ? 'given' : 'default', Array.isArray(feats) && feats.length ? '' : 'none');
    const outfitRaw = fieldValue(fields, 'outfit')?.value;
    const outfit = outfitRaw ? parseOutfit(outfitRaw) : [];
    put('outfit items', outfit, outfit.length ? 'given' : 'default', outfit.length ? (outfit.some(o => !o.areas.length) ? 'some items name no body areas, so visibility can\'t use them' : '') : 'none');
    const mv = { words: profile.movement ?? [], modes: profile.movementModes ?? [], mode: c?.movementMode?.value ?? profile.movementMode ?? null, travel: profile.travel ?? null };
    const anyMv = mv.words.length || mv.modes.length || mv.mode || mv.travel;
    put('movement override', mv, anyMv ? 'given' : 'default', anyMv ? '' : 'none: movement follows weight');
    const em = Object.entries(profile.emitters ?? {}).map(([type, e]) => ({ type, ...e }));
    put('emitters', em, em.length ? 'given' : 'default', em.length ? '' : 'none');
    const cond = Object.entries(profile.conditions ?? {}).map(([id, x]) => ({ id, ...x }));
    put('conditions', cond, cond.length ? 'given' : 'default', cond.length ? '' : 'none: the setting\'s rates apply when a condition starts');
    // The status now (P-5): reported by the story or set by hand, else the profile's, else active.
    if (status && status.src !== 'default' && status.src !== 'authored') put('status', status.word, 'given', status.src === 'you' ? 'set by you' : 'from the story');
    else put('status', profile.status ?? 'active', profile.status ? 'given' : 'default', profile.status ? '' : 'active');
    if (c?.madeFrom === 'persona') put('tier', null, 'default', 'the player\'s character has no tier');
    else if (profile.tier) put('tier', profile.tier, 'given');
    else {
        const t = DEFAULT_TIER[c?.madeFrom ?? 'hand-written'] ?? 'major';
        put('tier', t, 'default', t);
    }
    const vals = fieldValue(fields, 'values')?.value;
    const valList = Array.isArray(vals) ? vals : (typeof vals === 'string' ? vals.split(',').map(s => s.trim()).filter(Boolean) : []);
    put('values', valList, valList.length ? 'given' : 'default', valList.length ? '' : 'none');
    return { inputs };
}

/** A block's data ({ bodyPlan, features, fields, profile }) as the fields characterCoreInputs reads. */
export function blockAsCharacter(data, madeFrom = 'hand-written') {
    const fields = { ...(data?.fields ?? {}) };
    if (data?.bodyPlan) fields.body_plan = { value: data.bodyPlan };
    if (data?.features?.length) fields.features = { value: data.features };
    return { fields, profile: data?.profile ?? {}, madeFrom };
}
