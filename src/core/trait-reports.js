// Trait updates, change events and movement modes the utility call reports (REQUIREMENTS.md US-11, US-12,
// US-13, C-R5b, U-18, F-15a, F-15b; Phase 3, v0.5.5). Owned by the roster module. Pure.
//
// Each item carries an origin (U-18): "user" when the player's message stated it, so it gets source "you"
// and is locked as F-15a says; "narrator" when the reply did, so it gets source "story". An item with no
// origin is left out. The roster's own change types do the checking (fixed traits change only through a
// change event; a change event only on a trait the setting lets change in the story).

import { normalizeFieldName } from './fields.js';
import { freeTextProblems } from './profile-keys.js';
import { bannedWord, PRONOUNS_LABEL } from './inject.js';
import { isPlainObject } from './util.js';

export const TRAIT_PROMPTS = Object.freeze({
    updates: '"updates": [{"characterId": "<id>", "trait": "<trait name>", "value": "<new value, a few words>", "origin": "user" or "narrator"}] when the text changes something about a character that can change from moment to moment (clothing, mood, a held object, hair), never a body measurement.',
    changeEvents: '"changeEvents": [{"characterId": "<id>", "trait": "<trait name>", "value": "<new value>", "cause": "<what caused it, one sentence>", "origin": "user" or "narrator"}] when something in the story deliberately changes a lasting trait: a size change, a transformation, aging. A change of body shape (two legs to four, anthro to feral) is "body_plan", with the new body plan as the value, never "species". Report only traits whose value changed: a dog who becomes a feral dog is still a dog, so its "species" is not reported.',
    movementMode: '"movementMode": [{"characterId": "<id>", "mode": "<one of that character\'s movement modes>"}] when a character switches how it moves (flying, swimming, walking); only modes listed for that character.',
});

const nameOf = (ctx, id) => ctx.state.roster.characters[id]?.name ?? id;

function sourceOf(item, ctx) {
    const o = String(item?.origin ?? '').trim().toLowerCase();
    if (ctx.byHand) return 'you';
    if (o === 'user') return 'you';
    if (o === 'narrator') return 'story';
    return null;
}

/** A trait value from the call: 15 words or fewer, no pronoun (outside a "pronouns" trait), no hedge word. */
function checkValue(trait, value) {
    if (value === undefined || value === null) return 'it has no value';
    const v = typeof value === 'number' ? String(value) : (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : null);
    if (v === null || v === '') return 'its value is empty';
    if (v.split(' ').length > 15) return 'its value is longer than 15 words';
    const bad = bannedWord(v, { pronounsAllowed: trait.replace(/_/g, ' ') === PRONOUNS_LABEL });
    if (bad) return `its value holds "${bad}"`;
    return null;
}

function common(item, ctx, tag, res, what) {
    const note = (level, text) => res.notes.push({ level, text });
    if (!isPlainObject(item)) { note('warn', `${tag} was not an object, so it was left out.`); return null; }
    const id = typeof item.characterId === 'string' ? item.characterId : '';
    if (!ctx.state.roster.characters[id]) { note('warn', `${tag}: "${String(id).slice(0, 40)}" isn't a character id in this chat, so it was left out.`); return null; }
    const src = sourceOf(item, ctx);
    if (!src) { note('warn', `${tag}: ${nameOf(ctx, id)}'s ${what} came without "origin" ("user" or "narrator"), so it was left out.`); return null; }
    const trait = normalizeFieldName(item.trait);
    if (!trait) { note('warn', `${tag}: no trait was named for ${nameOf(ctx, id)}, so it was left out.`); return null; }
    const bad = checkValue(trait, item.value);
    if (bad) { note('warn', `${tag}: ${nameOf(ctx, id)}'s ${trait.replace(/_/g, ' ')} was left out: ${bad}.`); return null; }
    return { id, src, trait, value: typeof item.value === 'string' ? item.value.trim().replace(/\s+/g, ' ') : String(item.value) };
}

/** US-11: changeable traits. Origin "user" is the player's own word (a hand-set value); "narrator" is the story's. */
export function readUpdates(value, ctx) {
    const res = { changes: [], notes: [] };
    if (!Array.isArray(value)) { res.notes.push({ level: 'warn', text: 'Updates: the utility call sent something other than a list, so no trait changed.' }); return res; }
    value.forEach((item, i) => {
        const ok = common(item, ctx, `Update ${i + 1}`, res, 'update');
        if (!ok) return;
        res.changes.push(ok.src === 'you'
            ? { module: 'roster', type: 'field.set', origin: 'reading', data: { char: ok.id, field: ok.trait, value: ok.value, src: 'you' } }
            : { module: 'roster', type: 'field.update', origin: 'reading', data: { char: ok.id, field: ok.trait, value: ok.value } });
    });
    return res;
}

/** US-12, C-R5b: change events, each with its cause. */
export function readChangeEvents(value, ctx) {
    const res = { changes: [], notes: [] };
    if (!Array.isArray(value)) { res.notes.push({ level: 'warn', text: 'Change events: the utility call sent something other than a list, so none was read.' }); return res; }
    value.forEach((item, i) => {
        const tag = `Change event ${i + 1}`;
        const ok = common(item, ctx, tag, res, 'change event');
        if (!ok) return;
        const cause = typeof item.cause === 'string' ? item.cause.trim().replace(/\s+/g, ' ') : '';
        const problems = cause ? freeTextProblems(cause) : ['it has no cause'];
        if (problems.length) { res.notes.push({ level: 'warn', text: `${tag}: ${nameOf(ctx, ok.id)}'s ${ok.trait.replace(/_/g, ' ')} change was left out: the cause ${problems.join('; ')}.` }); return; }
        res.changes.push({ module: 'roster', type: 'field.changeEvent', origin: 'reading', data: { char: ok.id, field: ok.trait, value: ok.value, cause, src: ok.src } });
    });
    return res;
}

/** US-13: the movement mode in use, one of the character's movement modes. */
export function readMovementMode(value, ctx) {
    const res = { changes: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (!Array.isArray(value)) { note('warn', 'Movement modes: the utility call sent something other than a list, so none changed.'); return res; }
    value.forEach((item, i) => {
        const tag = `Movement mode ${i + 1}`;
        if (!isPlainObject(item)) { note('warn', `${tag} was not an object, so it was left out.`); return; }
        const id = typeof item.characterId === 'string' ? item.characterId : '';
        if (!ctx.state.roster.characters[id]) { note('warn', `${tag}: "${String(id).slice(0, 40)}" isn't a character id in this chat, so it was left out.`); return; }
        const mode = String(item.mode ?? '').trim().toLowerCase();
        if (!mode) { note('warn', `${tag}: no mode was given for ${nameOf(ctx, id)}, so it was left out.`); return; }
        res.changes.push({ module: 'roster', type: 'movement.mode', origin: 'reading', data: { char: id, mode, src: ctx.byHand ? 'you' : 'story' } });
    });
    return res;
}

/** The movement modes a character has (its profile's "movement modes"). */
export function movementModesOf(c) {
    return Array.isArray(c?.profile?.movementModes) ? c.profile.movementModes : [];
}

/** The roster's change type for US-13. */
export const MOVEMENT_MODE_CHANGE = {
    validate(data, ctx) {
        const c = ctx.state.roster.characters[data?.char];
        if (!c) return { ok: false, reason: `There is no character with id ${data?.char}.` };
        const modes = movementModesOf(c);
        const mode = String(data.mode ?? '').trim().toLowerCase();
        if (!modes.length) return { ok: false, reason: `${c.name} has no movement modes, so "${mode}" can't be its movement mode.` };
        if (!modes.includes(mode)) return { ok: false, reason: `"${mode}" isn't one of ${c.name}'s movement modes (${modes.join(', ')}).` };
        return { ok: true, data: { char: c.id, mode, src: ctx.origin === 'hand' ? 'you' : (data.src === 'you' ? 'you' : 'story') } };
    },
    apply(slice, data, ctx) {
        slice.characters[data.char].movementMode = { value: data.mode, src: data.src, turn: ctx.turn ?? null };
        return slice;
    },
    describe(data, ctx) {
        return `${ctx.state.roster.characters[data.char]?.name ?? data.char} is now ${data.mode} (movement mode).`;
    },
};
