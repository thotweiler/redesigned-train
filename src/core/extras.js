// Extras the narrator introduces (REQUIREMENTS.md US-3, U-9a, PR-2a; Phase 3, v0.5.0). Owned by the
// scene module (presence). Pure.
//
// The utility call names each new person a narrator reply introduced; code makes each one an extra: a
// character with a name and one line (field `detail`), source "story", until the player promotes it (PR-3b).
// It is read from the reply, so deleting that reply removes it (origin "reading", S-10e).

import { isPlainObject, makeId } from './util.js';
import { freeTextProblems } from './profile-keys.js';

export const EXTRAS_PROMPT = '"extras": [{"name": "<name>", "oneLine": "<who they are, one sentence of 15 words or fewer>", "present": true or false, "unnamed": true}] for each new person a narrator reply introduced who is not in the character list. Use the name the story gives; when it gives none, use a short description such as "the bartender" and add "unnamed": true. A listed character with "no name yet" who is given a name is not new: report the name in "names", never here. "present": whether they are still in the scene after the player\'s new message. People the player\'s new message brings in are never here: they are a request, or they become extras when a narrator reply writes them.';

/** Words in a free-text slot (U-14: 15 or fewer). */
export function wordCount(text) {
    return String(text ?? '').trim().split(/\s+/).filter(Boolean).length;
}

/**
 * @returns {{ changes: object[], requests: object[], notes: Array<{ level, text }> }}
 */
export function readExtras(value, ctx) {
    const res = { changes: [], requests: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    if (!Array.isArray(value)) { note('warn', 'Extras: the utility call sent something other than a list, so no extra was read.'); return res; }
    const taken = new Set();
    for (const c of Object.values(ctx.state.roster.characters)) for (const n of [c.name, ...(c.aliases ?? [])]) taken.add(String(n).trim().toLowerCase());
    // P-12: a name this same patch gives a character of the chat (US-34) is that character's, so an extra
    // with that name is the same person, not a new one.
    for (const n of Array.isArray(ctx.patch?.names) ? ctx.patch.names : []) {
        if (isPlainObject(n) && typeof n.name === 'string' && ctx.state.roster.characters[n.characterId]) taken.add(n.name.trim().replace(/\s+/g, ' ').toLowerCase());
    }
    value.forEach((item, i) => {
        const tag = `Extra ${i + 1}`;
        if (!isPlainObject(item)) { note('warn', `${tag} was not an object, so it was left out.`); return; }
        const name = typeof item.name === 'string' ? item.name.trim().replace(/\s+/g, ' ') : '';
        if (!name) { note('warn', `${tag} had no name, so it was left out.`); return; }
        if (wordCount(name) > 8) { note('warn', `${tag}: "${name.slice(0, 60)}" is too long for a name, so it was left out.`); return; }
        if (taken.has(name.toLowerCase())) { note('info', `${tag}: ${name} is already a character in this chat, so no new extra was made.`); return; }
        let line = typeof item.oneLine === 'string' ? item.oneLine.trim().replace(/\s+/g, ' ') : '';
        // I-12a, I-12b: one sentence of 15 words or fewer, with no pronoun and no hedge word.
        const problems = line ? freeTextProblems(line) : [];
        if (problems.length) {
            note('warn', `${tag}: ${name}'s line was left out: ${problems.join('; ')}.`);
            line = '';
        }
        taken.add(name.toLowerCase());
        const src = ctx.byHand ? 'you' : 'story';
        const fields = line ? { detail: { value: line, src } } : {};
        const id = makeId('c', ctx.rng);
        res.changes.push({
            module: 'roster',
            type: 'character.create',
            origin: 'reading',
            data: {
                id,
                name,
                madeFrom: 'invented',
                origin: { how: 'extra' },
                introduced: { present: item.present === true },
                // P-12: known only by a description until the story or the player names them (US-34).
                ...(item.unnamed === true ? { unnamed: true } : {}),
                src,
                fields,
            },
        });
        // Still in the scene after the player's message: present (US-3, US-6).
        if (item.present === true) res.changes.push({ module: 'scene', type: 'present.join', origin: 'reading', data: { ids: [id] } });
        note('info', `${tag}: ${name}${item.unnamed === true ? ' (no name yet)' : ''}${line ? `, ${line}` : ''}${item.present === true ? ', present' : ''}.`);
    });
    return res;
}
