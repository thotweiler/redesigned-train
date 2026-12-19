// Core modules: the roster (Character Objects) and the scene (who is present).
//
// Character Object (v1):
// {
//   id, v: 1, name, aliases: [],
//   madeFrom: 'invented' | 'rolled' | 'hand-written' | 'persona',   where the character came from
//             (REQUIREMENTS.md C-R15; was `tier` up to v0.3.6, read from old chats by madeFromOf()).
//             `tier` is left free for major, secondary and extra (PR-2a, Phase 4a).
//   profile: { ... } | undefined,                   reserved profile keys from a profiles file or the
//                                                    persona block, kept for later phases (SP-11)
//   origin: { how: 'requested'|'rolled'|'extra'|'encounter'|'promoted'|'clock'|'by-hand'|'hand-written'|'persona', turn,
//             group?, groupMates? },               group: the cast group it was rolled in (roommates), with the ids rolled with it
//   castRef: { cast, kind, edition, hash } | null,   the cast version it was rolled from (Phase 2)
//   basis: { overrides, multipliers } | null,        its own body settings (src/core/cast/basis.js)
//   rules: { fields } | null,                        its own trait-rule overrides (src/core/rules.js)
//   placeholder: true | undefined,                   named "New student" until the dice name it
//   profileId, profileFile: string | undefined,      a hand-written character's profile id and the
//                                                    profiles file it came from (F-24a, F-24d)
//   fields: { [name]: { value, unit?, metric?, metricUnit?, src: 'you'|'authored'|'story'|'roll', turn,
//                       parts?: [{ src, value }] } }   parts: an append trait's pieces by source
// }
// Body plan is the field `body_plan`, and body features the field `features`
// ([{ what, where }]), so the same fixed/changeable/change-event rules apply to them.

import { canOverwrite, fieldRule, formatValue, isSource, normalizeFieldName, parseMeasurement } from './fields.js';
import { isPlainObject } from './util.js';
import { rulesOf } from './rules.js';
import { NO_HEADER } from './files.js';
import { EXTRAS_PROMPT, readExtras } from './extras.js';
import { PRESENCE_PROMPTS, SCENE_CHANGES, presenceLines, readIntensity, readNames, readPositions, readPresent, readStatus, readWhereabouts } from './presence.js';
import { MOVEMENT_MODE_CHANGE, TRAIT_PROMPTS, readChangeEvents, readMovementMode, readUpdates } from './trait-reports.js';

/** A new character's origin: how it came in, and the group it was rolled in, if any. */
function originOf(origin, turn) {
    const out = { how: typeof origin?.how === 'string' ? origin.how : 'by-hand', turn: turn ?? null };
    if (typeof origin?.group === 'string' && origin.group.trim()) {
        out.group = origin.group.trim().slice(0, 80);
        out.groupMates = Array.isArray(origin.groupMates) ? origin.groupMates.filter(x => typeof x === 'string').slice(0, 50) : [];
    }
    return out;
}

export const CHARACTER_VERSION = 1;
export const MADE_FROM = Object.freeze(['invented', 'rolled', 'hand-written', 'persona']);
// v0.3.6 and earlier stored where a character came from as `tier`, with "extra" for "invented".
const LEGACY_TIER = { extra: 'invented', rolled: 'rolled', 'hand-written': 'hand-written', persona: 'persona' };

/** Where a character came from, read from a new record (`madeFrom`) or a v0.3.6 one (`tier`). */
export function madeFromOf(data) {
    if (MADE_FROM.includes(data?.madeFrom)) return data.madeFrom;
    if (typeof data?.tier === 'string' && Object.hasOwn(LEGACY_TIER, data.tier)) return LEGACY_TIER[data.tier];
    return 'invented';
}

/** Plain words for where a character came from (panel, cards, log). */
export const MADE_FROM_LABEL = Object.freeze({ invented: 'extra', rolled: 'rolled', 'hand-written': 'hand-written', persona: 'you' });

function charName(ctx, id) {
    return ctx.state.roster.characters[id]?.name ?? id;
}

function normalizeFields(fields, src, turn) {
    const out = {};
    for (const [k, f] of Object.entries(fields ?? {})) {
        const key = normalizeFieldName(k);
        if (!key) continue;
        const entry = isPlainObject(f) && 'value' in f ? { ...f } : { value: f };
        entry.src = isSource(entry.src) ? entry.src : src;
        entry.turn = entry.turn ?? turn ?? null;
        out[key] = entry;
    }
    return out;
}

function fieldEntry(data, src, turn) {
    const e = { value: data.value, src, turn: turn ?? null };
    if (data.unit !== undefined) e.unit = data.unit;
    if (data.metric !== undefined) e.metric = data.metric;
    if (data.metricUnit !== undefined) e.metricUnit = data.metricUnit;
    return e;
}

function checkTarget(data, ctx) {
    if (!data || typeof data.char !== 'string') return 'No character was named.';
    if (!ctx.state.roster.characters[data.char]) return `There is no character with id ${data.char} (it may have been removed or undone).`;
    if (!normalizeFieldName(data.field)) return 'No field was named.';
    if (data.value === undefined || data.value === null || data.value === '') return 'The new value is empty.';
    return null;
}

/**
 * A trait that holds a measurement (it has a unit) only takes a measurement. A bare number takes
 * the trait's own unit ("40" for a height in cm becomes 40 cm); a height in feet and inches needs
 * a unit, because "6" could mean anything. Anything else is refused with an example.
 */
function fitMeasurement(data, ctx, field) {
    const current = ctx.state.roster.characters[data.char]?.fields[field];
    if (!current || current.unit === undefined || current.metric === undefined) return { ok: true, data };
    if (data.unit !== undefined && data.metric !== undefined) return { ok: true, data };
    const raw = String(data.value ?? '').trim();
    const label = `${charName(ctx, data.char)}'s ${field.replace(/_/g, ' ')}`;
    const parsed = parseMeasurement(raw);
    if (parsed) return { ok: true, data: { ...data, ...parsed } };
    if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
        if (current.unit === 'ft-in') {
            return { ok: false, reason: `${label} is in feet and inches. Add a unit, for example 5'9" or 175 cm.` };
        }
        const withUnit = parseMeasurement(`${raw} ${current.unit}`);
        if (withUnit) return { ok: true, data: { ...data, ...withUnit } };
    }
    const example = current.unit === 'ft-in' ? '5\'9"' : `${current.value} ${current.unit}`;
    return { ok: false, reason: `${label} is a measurement (${formatValue(current)}). Give a number with a unit, for example ${example}.` };
}

const SOURCE_ORDER = ['roll', 'story', 'authored', 'you'];
const SOURCE_WORDS = { you: 'you', authored: 'its profile', story: 'the story', roll: 'the dice' };

/** Replace the rolled part of a field (null removes it), keeping the parts you and the story set. */
function withRolledPart(entry, value, joiner = '; ', turn = null) {
    const parts = (entry?.parts ?? (entry ? [{ src: entry.src, value: entry.value }] : [])).filter(p => p.src !== 'roll');
    if (value !== null && value !== undefined && !(Array.isArray(value) && !value.length)) parts.push({ src: 'roll', value });
    if (!parts.length) return undefined;
    const listy = parts.some(p => Array.isArray(p.value));
    let joined;
    if (listy) {
        joined = [];
        for (const p of parts) {
            for (const it of (Array.isArray(p.value) ? p.value : [p.value])) {
                const key = JSON.stringify(isPlainObject(it) ? String(it.what).toLowerCase() : String(it).toLowerCase());
                if (!joined.some(x => JSON.stringify(isPlainObject(x) ? String(x.what).toLowerCase() : String(x).toLowerCase()) === key)) joined.push(it);
            }
        }
    } else joined = parts.map(p => String(p.value)).filter(Boolean).join(joiner ?? '; ');
    const src = parts.reduce((best, p) => (SOURCE_ORDER.indexOf(p.src) > SOURCE_ORDER.indexOf(best) ? p.src : best), 'roll');
    const out = { value: joined, src, turn: entry?.turn ?? turn ?? null };
    if (parts.length > 1 || parts[0].src !== src) out.parts = parts;
    else if (parts[0].src === 'roll' && entry?.parts) out.parts = parts;
    return out;
}

const REROLL_PARTS = new Set(['field.clear', 'field.set', 'field.add', 'character.rename', 'character.rebase']);

export const rosterModule = {
    id: 'roster',
    version: 1,
    name: 'Characters',
    core: true,
    slice: 'roster',
    initialState: () => ({ characters: {} }),
    // The utility call's trait fields (US-11 to US-13, v0.5.5), read after the presence fields.
    turnFields: {
        updates: { prompt: TRAIT_PROMPTS.updates, read: readUpdates, order: 70 },
        changeEvents: { prompt: TRAIT_PROMPTS.changeEvents, read: readChangeEvents, order: 70 },
        movementMode: { prompt: TRAIT_PROMPTS.movementMode, read: readMovementMode, order: 70 },
    },
    changes: {
        // US-13: the movement mode in use, one of the character's movement modes.
        'movement.mode': MOVEMENT_MODE_CHANGE,

        'character.create': {
            validate(data, ctx) {
                if (!isPlainObject(data) || typeof data.id !== 'string' || !data.id) return { ok: false, reason: 'A new character needs an id.' };
                if (ctx.state.roster.characters[data.id]) return { ok: false, reason: `A character with id ${data.id} already exists.` };
                if (typeof data.name !== 'string' || !data.name.trim()) return { ok: false, reason: 'A new character needs a name.' };
                const madeFrom = madeFromOf(data);
                const { tier: _legacy, ...rest } = data;
                return { ok: true, data: { ...rest, name: data.name.trim(), madeFrom } };
            },
            apply(slice, data, ctx) {
                let src = isSource(data.src) ? data.src : 'you';
                // Hand-written characters' values are authored (F-15a). Chats saved by v0.3.6 and
                // earlier stored them as "you"; they are read as authored.
                if (data.madeFrom === 'hand-written' && src === 'you') src = 'authored';
                const fields = normalizeFields(data.fields, src, ctx.turn);
                if (data.madeFrom === 'hand-written') for (const f of Object.values(fields)) if (f.src === 'you') f.src = 'authored';
                slice.characters[data.id] = {
                    id: data.id,
                    v: CHARACTER_VERSION,
                    name: data.name,
                    aliases: Array.isArray(data.aliases) ? data.aliases.map(String) : [],
                    madeFrom: data.madeFrom,
                    origin: originOf(data.origin, ctx.turn),
                    castRef: isPlainObject(data.castRef) ? { ...data.castRef } : null,
                    basis: isPlainObject(data.basis) ? data.basis : null,
                    rules: null,
                    fields,
                };
                if (isPlainObject(data.profile) && Object.keys(data.profile).length) slice.characters[data.id].profile = structuredClone(data.profile);
                // A hand-written character remembers its profile id and file (F-24a, F-24d).
                if (typeof data.profileId === 'string' && data.profileId) slice.characters[data.id].profileId = data.profileId;
                if (typeof data.profileFile === 'string' && data.profileFile) slice.characters[data.id].profileFile = data.profileFile;
                if (data.placeholder) slice.characters[data.id].placeholder = true;
                // An extra the narrator introduced: whether the utility call said it is still in the scene (US-3).
                if (isPlainObject(data.introduced)) slice.characters[data.id].introduced = { present: data.introduced.present === true };
                // Known only by a description ("the bartender") until a name is given (P-12).
                if (data.unnamed === true) slice.characters[data.id].unnamed = true;
                // A member of an encounter group (D-11a): its encounter group, kind and whether it leads.
                if (isPlainObject(data.encounter) && typeof data.encounter.group === 'string') {
                    slice.characters[data.id].encounter = { group: data.encounter.group, groupKind: String(data.encounter.groupKind ?? ''), leader: Boolean(data.encounter.leader) };
                }
                return slice;
            },
            describe(data) {
                const n = Object.keys(data.fields ?? {}).length;
                return `New character: ${data.name} (${MADE_FROM_LABEL[madeFromOf(data)]}${n ? `, ${n} trait${n === 1 ? '' : 's'}` : ''}).`;
            },
        },

        // You set a trait by hand, or the dice fill one in. Rolls never replace what you or the
        // story set.
        'field.set': {
            validate(data, ctx) {
                const problem = checkTarget(data, ctx);
                if (problem) return { ok: false, reason: problem };
                const src = data.src === 'roll' ? 'roll' : 'you';
                const field = normalizeFieldName(data.field);
                const current = ctx.state.roster.characters[data.char].fields[field];
                const rule = fieldRule(rulesOf(ctx, data.char), field);
                if (!canOverwrite(current, src, rule)) {
                    return { ok: false, reason: `The dice can't replace ${charName(ctx, data.char)}'s ${field.replace(/_/g, ' ')}: it was already set by ${SOURCE_WORDS[current.src] ?? 'the story'}.` };
                }
                const m = fitMeasurement(data, ctx, field);
                if (!m.ok) return m;
                return { ok: true, data: { ...m.data, field, src } };
            },
            apply(slice, data, ctx) {
                slice.characters[data.char].fields[data.field] = fieldEntry(data, data.src, ctx.turn);
                return slice;
            },
            describe(data, ctx) {
                const who = charName(ctx, data.char);
                const how = data.src === 'roll' ? 'rolled' : 'set by you';
                return `${who}: ${data.field.replace(/_/g, ' ')} ${how} to ${formatValue(data)}.`;
            },
        },

        // An ordinary update established by the story. Allowed on changeable traits at any time,
        // and on fixed traits only to fill one in for the first time. Never changes an existing
        // fixed trait: that needs a change event.
        'field.update': {
            validate(data, ctx) {
                const problem = checkTarget(data, ctx);
                if (problem) return { ok: false, reason: problem };
                const field = normalizeFieldName(data.field);
                const current = ctx.state.roster.characters[data.char].fields[field];
                const rule = fieldRule(rulesOf(ctx, data.char), field);
                if (rule.kind === 'fixed' && current) {
                    return { ok: false, reason: `Ignored: ${charName(ctx, data.char)}'s ${field.replace(/_/g, ' ')} is a fixed trait (${formatValue(current)}). The narrator described it differently, but fixed traits only change through a deliberate change event.` };
                }
                if (!canOverwrite(current, 'story', rule)) {
                    return { ok: false, reason: `The story can't replace ${charName(ctx, data.char)}'s ${field.replace(/_/g, ' ')}: ${SOURCE_WORDS[current.src] ?? 'you'} set it.` };
                }
                const m = fitMeasurement(data, ctx, field);
                if (!m.ok) return m;
                return { ok: true, data: { ...m.data, field } };
            },
            apply(slice, data, ctx) {
                slice.characters[data.char].fields[data.field] = fieldEntry(data, 'story', ctx.turn);
                return slice;
            },
            describe(data, ctx) {
                return `${charName(ctx, data.char)}: ${data.field.replace(/_/g, ' ')} is now ${formatValue(data)} (from the story).`;
            },
        },

        // A deliberate in-story change to a fixed trait (size change, transformation, aging).
        // Only for traits the setting marks as able to change this way.
        'field.changeEvent': {
            highlight: true,
            validate(data, ctx) {
                const problem = checkTarget(data, ctx);
                if (problem) return { ok: false, reason: problem };
                if (typeof data.cause !== 'string' || !data.cause.trim()) {
                    return { ok: false, reason: 'A change event needs a cause (what happened in the story).' };
                }
                const field = normalizeFieldName(data.field);
                const rule = fieldRule(rulesOf(ctx, data.char), field);
                if (rule.kind !== 'fixed') {
                    return { ok: false, reason: `${field.replace(/_/g, ' ')} is a changeable trait; it changes with ordinary updates, not change events.` };
                }
                if (!rule.event) {
                    return { ok: false, reason: `This setting doesn't allow ${field.replace(/_/g, ' ')} to change in the story. Only you can change it.` };
                }
                // F-15a: a change event may change an event-changeable trait whose source is below
                // "you". One the player makes in the panel, or states in a message (origin "user", U-18),
                // is the player's own, so it may, and it is locked as the player's ("you").
                const current = ctx.state.roster.characters[data.char].fields[field];
                const mine = ctx.origin === 'hand' || data.src === 'you';
                if (current?.src === 'you' && !mine) {
                    return { ok: false, reason: `${charName(ctx, data.char)}'s ${field.replace(/_/g, ' ')} was set by you, so the story can't change it. Change it yourself in the panel.` };
                }
                const m = fitMeasurement(data, ctx, field);
                if (!m.ok) return m;
                return { ok: true, data: { ...m.data, field, cause: data.cause.trim(), ...(data.src === 'you' ? { src: 'you' } : {}) } };
            },
            apply(slice, data, ctx) {
                const prev = slice.characters[data.char].fields[data.field];
                const entry = fieldEntry(data, data.src === 'you' ? 'you' : 'story', ctx.turn);
                entry.changedBy = { cause: data.cause, from: prev ? formatValue(prev) : null };
                slice.characters[data.char].fields[data.field] = entry;
                return slice;
            },
            describe(data, ctx) {
                const prev = ctx.state.roster.characters[data.char]?.fields[data.field];
                return `CHANGE EVENT: ${charName(ctx, data.char)}'s ${data.field.replace(/_/g, ' ')} ${prev ? `changed from ${formatValue(prev)} ` : ''}to ${formatValue(data)}${data.src === 'you' ? ' (from your message)' : ''}. Cause: ${data.cause}`;
            },
        },

        // The rolled part of an append trait (the user's own part is kept; a re-roll replaces only
        // this part). Lists and features add items; text is joined with the trait's joiner.
        'field.add': {
            validate(data, ctx) {
                const problem = checkTarget(data, ctx);
                if (problem) return { ok: false, reason: problem };
                return { ok: true, data: { ...data, field: normalizeFieldName(data.field), src: 'roll' } };
            },
            apply(slice, data, ctx) {
                const c = slice.characters[data.char];
                c.fields[data.field] = withRolledPart(c.fields[data.field], data.value, data.joiner, ctx.turn);
                return slice;
            },
            describe(data, ctx) {
                return `${charName(ctx, data.char)}: ${data.field.replace(/_/g, ' ')} gets a rolled addition: ${formatValue({ value: data.value })}.`;
            },
        },

        // Remove a value the dice set (a re-roll that no longer rolls it). Never removes what you
        // or the story set.
        'field.clear': {
            validate(data, ctx) {
                const c = ctx.state.roster.characters[data?.char];
                if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
                const field = normalizeFieldName(data.field);
                const cur = c.fields[field];
                if (!cur) return { ok: false, reason: 'There is nothing to clear.' };
                if (cur.src !== 'roll' && !cur.parts?.some(p => p.src === 'roll')) return { ok: false, reason: `${field.replace(/_/g, ' ')} wasn't set by the dice, so a re-roll keeps it.` };
                return { ok: true, data: { char: data.char, field } };
            },
            apply(slice, data) {
                const c = slice.characters[data.char];
                const cur = c.fields[data.field];
                if (cur.parts?.some(p => p.src !== 'roll')) c.fields[data.field] = withRolledPart(cur, null);
                else delete c.fields[data.field];
                return slice;
            },
            describe(data, ctx) {
                return `${charName(ctx, data.char)}: rolled ${data.field.replace(/_/g, ' ')} cleared.`;
            },
        },

        // The dice name a character that was asked for without a name; you can always rename. A character
        // known only by a description ("the bartender") takes the name the story or your message gives it,
        // and the description becomes an alias (P-12).
        'character.rename': {
            validate(data, ctx) {
                const c = ctx.state.roster.characters[data?.char];
                if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
                if (typeof data.name !== 'string' || !data.name.trim()) return { ok: false, reason: 'The new name is empty.' };
                const src = data.src === 'roll' || data.src === 'story' ? data.src : 'you';
                if (src === 'roll' && !c.placeholder) return { ok: false, reason: `${c.name} already has a name, so the dice keep it.` };
                if (data.given && !c.unnamed) return { ok: false, reason: `${c.name} already has a name, so a name from the story isn't used.` };
                const name = data.name.trim();
                const other = Object.values(ctx.state.roster.characters).find(o => o.id !== c.id && [o.name, ...(o.aliases ?? [])].some(n => String(n).trim().toLowerCase() === name.toLowerCase()));
                if (data.given && other) return { ok: false, reason: `${name} is already ${other.id === undefined ? 'a character' : `${other.name}'s name`} in this chat, so ${c.name} keeps the name ${c.name}.` };
                return { ok: true, data: { char: data.char, name, src, ...(data.given ? { given: true } : {}) } };
            },
            apply(slice, data) {
                const c = slice.characters[data.char];
                if (data.given || c.unnamed) {
                    const was = c.name;
                    c.aliases = [...(c.aliases ?? []).filter(a => a.toLowerCase() !== data.name.toLowerCase())];
                    if (was && !c.aliases.some(a => a.toLowerCase() === was.toLowerCase())) c.aliases.push(was);
                    delete c.unnamed;
                }
                c.name = data.name;
                delete c.placeholder;
                return slice;
            },
            describe(data, ctx) {
                const was = charName(ctx, data.char);
                if (data.given) return `${was} is named ${data.name} (${data.src === 'you' ? 'by you' : 'from the story'}); "${was}" is kept as another name for ${data.name}.`;
                return `${was} is named ${data.name}${data.src === 'roll' ? ' (rolled)' : ''}.`;
            },
        },

        // An unrolled extra becomes a full character; the dice fill in what isn't known yet.
        'character.promote': {
            validate(data, ctx) {
                const c = ctx.state.roster.characters[data?.char];
                if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
                if (c.madeFrom !== 'invented') return { ok: false, reason: `${c.name} is already a full character.` };
                return { ok: true, data };
            },
            apply(slice, data, ctx) {
                const c = slice.characters[data.char];
                c.madeFrom = 'rolled';
                c.origin = { how: data.how === 'clock' ? 'clock' : 'promoted', turn: ctx.turn ?? null };
                if (isPlainObject(data.castRef)) c.castRef = { ...data.castRef };
                return slice;
            },
            describe(data, ctx) {
                return `Promoted ${charName(ctx, data.char)} to a full character.`;
            },
        },

        // Which cast version a character follows (its rules and body settings). Set by a roll,
        // or by "Update to current cast".
        'character.rebase': {
            validate(data, ctx) {
                const c = ctx.state.roster.characters[data?.char];
                if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
                if (!isPlainObject(data.castRef) || typeof data.castRef.cast !== 'string') return { ok: false, reason: 'No cast was named.' };
                return { ok: true, data, notes: Array.isArray(data.notes) ? data.notes : [] };
            },
            apply(slice, data) {
                const c = slice.characters[data.char];
                c.castRef = { ...(c.castRef ?? {}), ...data.castRef };
                c.basis = isPlainObject(data.basis) ? data.basis : null;
                return slice;
            },
            describe(data, ctx) {
                const prev = ctx.state.roster.characters[data.char]?.castRef;
                const ed = data.castRef.edition ? ` (edition ${data.castRef.edition})` : '';
                if (data.update && prev?.hash && prev.hash !== data.castRef.hash) {
                    return `${charName(ctx, data.char)} now follows the current ${data.castRef.name ?? data.castRef.cast}${ed}${prev.edition ? `, was edition ${prev.edition}` : ''}.`;
                }
                return `${charName(ctx, data.char)} follows ${data.castRef.name ?? data.castRef.cast}${ed}.`;
            },
        },

        // A re-roll from the panel, as ONE change so one undo takes it all back: the rolled traits
        // cleared, the new roll set or added, and the character's cast copy replaced. Each part is
        // checked like the change it stands for; a part that can't apply is left out and noted.
        'character.reroll': {
            validate(data, ctx) {
                const c = ctx.state.roster.characters[data?.char];
                if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
                if (!Array.isArray(data.steps) || !data.steps.length) return { ok: false, reason: 'Nothing to re-roll.' };
                const work = { ...ctx.state, roster: structuredClone(ctx.state.roster) };
                const wctx = { ...ctx, state: work };
                const steps = [];
                const notes = [];
                for (const st of data.steps) {
                    if (!REROLL_PARTS.has(st?.type) || st.data?.char !== data.char) continue;
                    const h = rosterModule.changes[st.type];
                    const v = h.validate(st.data, wctx);
                    if (!v?.ok) {
                        if (v?.reason) notes.push(v.reason);
                        continue;
                    }
                    const d = v.data ?? st.data;
                    work.roster = h.apply(work.roster, d, wctx) ?? work.roster;
                    steps.push({ type: st.type, data: d });
                    if (Array.isArray(v.notes)) notes.push(...v.notes);
                }
                if (!steps.length) return { ok: false, reason: notes.join(' ') || 'Nothing to re-roll.' };
                return { ok: true, data: { char: data.char, steps }, notes };
            },
            apply(slice, data, ctx) {
                let out = slice;
                for (const st of data.steps) out = rosterModule.changes[st.type].apply(out, st.data, ctx) ?? out;
                return out;
            },
            describe(data, ctx) {
                const steps = Array.isArray(data?.steps) ? data.steps : [];
                const n = steps.filter(x => x.type === 'field.set' || x.type === 'field.add').length;
                const ref = steps.find(x => x.type === 'character.rebase')?.data?.castRef;
                const from = ref ? ` from ${ref.name ?? ref.cast}${ref.edition ? ` (edition ${ref.edition})` : ''}` : '';
                return `${charName(ctx, data.char)} re-rolled${from}: ${n} trait${n === 1 ? '' : 's'} from the dice.`;
            },
        },

        // One character's own rule for a trait (null clears it). The chat's rule still wins.
        'character.rules': {
            validate(data, ctx) {
                const c = ctx.state.roster.characters[data?.char];
                if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
                const field = normalizeFieldName(data.field);
                if (!field) return { ok: false, reason: 'No trait was named.' };
                if (data.rule !== null && !['fixed', 'changeable', 'event'].includes(data.rule)) return { ok: false, reason: 'A rule is fixed, changeable or event.' };
                return { ok: true, data: { char: data.char, field, rule: data.rule } };
            },
            apply(slice, data) {
                const c = slice.characters[data.char];
                const fields = { ...(c.rules?.fields ?? {}) };
                if (data.rule === null) delete fields[data.field];
                else fields[data.field] = data.rule === 'changeable' ? { kind: 'changeable' } : { kind: 'fixed', event: data.rule === 'event' };
                c.rules = Object.keys(fields).length ? { fields } : null;
                return slice;
            },
            describe(data, ctx) {
                const words = { fixed: 'fixed', changeable: 'changeable', event: 'fixed, can change through a change event' };
                return data.rule === null
                    ? `${charName(ctx, data.char)}: ${data.field.replace(/_/g, ' ')} follows the cast's rule again.`
                    : `${charName(ctx, data.char)}: ${data.field.replace(/_/g, ' ')} is now ${words[data.rule]} for this character.`;
            },
        },

        // "Update this chat" after re-loading a profiles file (F-24d): the character takes the
        // profile's values as authored. A fixed trait you set yourself is never replaced (F-15a).
        'character.profileUpdate': {
            validate(data, ctx) {
                const c = ctx.state.roster.characters[data?.char];
                if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
                if (c.madeFrom !== 'hand-written') return { ok: false, reason: `${c.name} didn't come from a profiles file.` };
                const set = {};
                const kept = [];
                for (const [k, f] of Object.entries(isPlainObject(data.set) ? data.set : {})) {
                    const field = normalizeFieldName(k);
                    if (!field || !isPlainObject(f) || !('value' in f)) continue;
                    const cur = c.fields[field];
                    if (!canOverwrite(cur, 'authored', fieldRule(rulesOf(ctx, data.char), field))) {
                        kept.push(field);
                        continue;
                    }
                    set[field] = f;
                }
                const remove = (Array.isArray(data.remove) ? data.remove : []).map(normalizeFieldName).filter(k => k && c.fields[k]?.src === 'authored');
                const out = { char: data.char, set, remove };
                if (typeof data.name === 'string' && data.name.trim()) out.name = data.name.trim();
                if (Array.isArray(data.aliases)) out.aliases = data.aliases.map(String);
                if (isPlainObject(data.profile)) out.profile = structuredClone(data.profile);
                if (typeof data.profileId === 'string' && data.profileId) out.profileId = data.profileId;
                if (typeof data.profileFile === 'string' && data.profileFile) out.profileFile = data.profileFile;
                if (!Object.keys(set).length && !remove.length && !out.name && !out.aliases && !out.profile && !out.profileId) {
                    return { ok: false, reason: kept.length ? `Nothing to update: you set ${kept.map(k => k.replace(/_/g, ' ')).join(', ')} yourself.` : 'Nothing to update.' };
                }
                const notes = kept.map(k => `${c.name}'s ${k.replace(/_/g, ' ')} was kept: you set it yourself.`);
                return { ok: true, data: out, notes };
            },
            apply(slice, data, ctx) {
                const c = slice.characters[data.char];
                for (const [k, f] of Object.entries(data.set)) c.fields[k] = { ...f, src: 'authored', turn: ctx.turn ?? null };
                for (const k of data.remove) delete c.fields[k];
                if (data.name) c.name = data.name;
                if (data.aliases) c.aliases = data.aliases;
                if (data.profile) {
                    if (Object.keys(data.profile).length) c.profile = structuredClone(data.profile);
                    else delete c.profile;
                }
                if (data.profileId) c.profileId = data.profileId;
                if (data.profileFile) c.profileFile = data.profileFile;
                return slice;
            },
            describe(data, ctx) {
                const n = Object.keys(data?.set ?? {}).length + (data?.remove?.length ?? 0);
                const file = data?.profileFile && data.profileFile !== NO_HEADER ? ` "${data.profileFile}"` : '';
                return `${charName(ctx, data.char)} updated from the profiles file${file}: ${n} trait${n === 1 ? '' : 's'}${data?.profile ? ' and the profile keys' : ''}.`;
            },
        },

        'character.remove': {
            validate(data, ctx) {
                if (!ctx.state.roster.characters[data?.char]) return { ok: false, reason: `There is no character with id ${data?.char}.` };
                return { ok: true, data };
            },
            apply(slice, data) {
                delete slice.characters[data.char];
                return slice;
            },
            describe(data, ctx) {
                return `Removed ${charName(ctx, data.char)} from this chat.`;
            },
        },
    },
};

export const sceneModule = {
    id: 'scene',
    // The utility call's presence fields (src/core/reserved.js PATCH_FIELDS): extras in v0.5.0; present,
    // positions, intensity, status, whereabouts and names in v0.5.5 (src/core/presence.js). `order`: a status
    // change applies before the present list, and the present list before the characters a request or an
    // extra brings in (P-1e).
    turnFields: {
        names: { prompt: PRESENCE_PROMPTS.names, read: readNames, order: 5 },
        status: { prompt: PRESENCE_PROMPTS.status, read: readStatus, order: 10 },
        whereabouts: { prompt: PRESENCE_PROMPTS.whereabouts, read: readWhereabouts, order: 20 },
        present: { prompt: PRESENCE_PROMPTS.present, read: readPresent, order: 30, always: true },
        positions: { prompt: PRESENCE_PROMPTS.positions, read: readPositions, order: 40 },
        intensity: { prompt: PRESENCE_PROMPTS.intensity, read: readIntensity, order: 40, always: true },
        extras: { prompt: EXTRAS_PROMPT, read: readExtras, order: 60 },
    },
    version: 1,
    name: 'Scene',
    core: true,
    slice: 'scene',
    reads: ['roster'],
    // present: who is present besides the player's character; rosterSet: a patch or a hand change has set it;
    // timeline: the present list after each change, for the character strip of each reply.
    initialState: () => ({ present: [], location: null, rosterSet: false, positions: {}, intensity: {}, status: {}, whereabouts: {}, timeline: [] }),
    changes: SCENE_CHANGES,
    /** [Present] and [Absent] (LF-2, LF-3, P-2). */
    inject(state, ctx) {
        return presenceLines(state, ctx);
    },
};
