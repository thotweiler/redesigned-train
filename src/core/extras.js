// Extras the narrator introduces (REQUIREMENTS.md US-3, U-9a, PR-2a; Phase 3, v0.5.0). Owned by the
// scene module (presence). Pure.
//
// The utility call names each new person a narrator reply introduced; code makes each one an extra: a
// character with a name and one line (field `detail`), source "story", until the player promotes it (PR-3b).
// It is read from the reply, so deleting that reply removes it (origin "reading", S-10e).

import { isPlainObject, makeId } from './util.js';

export const EXTRAS_PROMPT = '"extras": [{"name": "<name>", "oneLine": "<who they are, one sentence of 15 words or fewer>", "present": true or false}] for each new person a narrator reply introduced who is not in the character list. Use the name the story gives, or a short label such as "the bartender" when it gives none. "present": whether they are still in the scene after the player\'s new message.';

const MAX_WORDS = 15;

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
    value.forEach((item, i) => {
        const tag = `Extra ${i + 1}`;
        if (!isPlainObject(item)) { note('warn', `${tag} was not an object, so it was left out.`); return; }
        const name = typeof item.name === 'string' ? item.name.trim().replace(/\s+/g, ' ') : '';
        if (!name) { note('warn', `${tag} had no name, so it was left out.`); return; }
        if (wordCount(name) > 8) { note('warn', `${tag}: "${name.slice(0, 60)}" is too long for a name, so it was left out.`); return; }
        if (taken.has(name.toLowerCase())) { note('info', `${tag}: ${name} is already a character in this chat, so no new extra was made.`); return; }
        let line = typeof item.oneLine === 'string' ? item.oneLine.trim().replace(/\s+/g, ' ') : '';
        if (line && wordCount(line) > MAX_WORDS) {
            note('warn', `${tag}: ${name}'s line had more than ${MAX_WORDS} words, so it was left out (U-14).`);
            line = '';
        }
        taken.add(name.toLowerCase());
        const src = ctx.byHand ? 'you' : 'story';
        const fields = line ? { detail: { value: line, src } } : {};
        res.changes.push({
            module: 'roster',
            type: 'character.create',
            origin: 'reading',
            data: {
                id: makeId('c', ctx.rng),
                name,
                madeFrom: 'invented',
                origin: { how: 'extra' },
                introduced: { present: item.present === true },
                src,
                fields,
            },
        });
        note('info', `${tag}: ${name}${line ? `, ${line}` : ''}.`);
    });
    return res;
}
