// The player's character (from the active persona) and hand-written NPCs, both from text blocks.

import { parseBlocks } from './blocks.js';
import { CHARACTER_VERSION } from './roster.js';
import { makeId } from './util.js';

export function personaId(personaKey) {
    return `p_${String(personaKey ?? 'default')}`;
}

// Profiles and the persona block are authored (REQUIREMENTS.md F-15a): below the player's own changes
// ("you"), above the story and the dice.
function blockFields(data) {
    const fields = {};
    for (const [k, f] of Object.entries(data.fields)) fields[k] = { ...f, src: 'authored', turn: null };
    if (data.bodyPlan) fields.body_plan = { value: data.bodyPlan, src: 'authored', turn: null };
    if (data.features.length) fields.features = { value: data.features, src: 'authored', turn: null };
    return fields;
}

/**
 * Build the player's Character Object from the active persona.
 * @param {{ key: string, name: string, description: string }} persona
 * @returns {{ character: object, notes: Array<{level, text}> }}
 *   With no usable block the character still exists (name only) and has no body plan, so size
 *   and visibility math leave it out. Never throws.
 */
export function buildPersonaCharacter(persona) {
    const notes = [];
    const name = String(persona?.name ?? '').trim() || 'You';
    const character = {
        id: personaId(persona?.key),
        v: CHARACTER_VERSION,
        name,
        aliases: [],
        madeFrom: 'persona',
        origin: { how: 'persona', turn: null },
        castRef: null,
        fields: {},
    };
    const { blocks, problems } = parseBlocks(persona?.description ?? '');
    const personaBlocks = blocks.filter(b => b.kind === 'persona');
    for (const p of problems) notes.push({ level: 'warn', text: `Persona description: ${p}` });
    if (!personaBlocks.length) {
        notes.push({ level: 'info', text: `${name} has no Story Engine block in the persona description, so they're left out of size and visibility math.` });
        return { character, notes };
    }
    if (personaBlocks.length > 1) {
        notes.push({ level: 'warn', text: `The persona description has ${personaBlocks.length} [story-engine] blocks; only the first one is used.` });
    }
    const b = personaBlocks[0];
    for (const w of b.warnings) notes.push({ level: 'warn', text: `Persona block: ${w}` });
    if (!b.usable) {
        for (const e of b.errors) notes.push({ level: 'error', text: `Persona block ignored: ${e}` });
        return { character, notes };
    }
    if (b.data.name) character.name = b.data.name;
    character.aliases = b.data.aliases;
    character.fields = blockFields(b.data);
    if (Object.keys(b.data.profile).length) character.profile = b.data.profile;
    return { character, notes };
}

/**
 * Turn pasted NPC blocks into roster changes (hand-written characters).
 * @returns {{ changes: Array<{module, type, data}>, notes: Array<{level, text}> }}
 */
export function npcBlocksToChanges(text, rng, existingNames = []) {
    const notes = [];
    const changes = [];
    const { blocks, problems } = parseBlocks(text);
    for (const p of problems) notes.push({ level: 'warn', text: p });
    const npcBlocks = blocks.filter(b => b.kind === 'npc');
    if (!npcBlocks.length) notes.push({ level: 'error', text: 'No [story-engine npc] blocks found.' });
    const taken = new Set(existingNames.map(n => n.toLowerCase()));
    for (const b of npcBlocks) {
        for (const w of b.warnings) notes.push({ level: 'warn', text: `NPC on line ${b.line}: ${w}` });
        if (!b.usable) {
            for (const e of b.errors) notes.push({ level: 'error', text: `Skipped: ${e}` });
            continue;
        }
        if (taken.has(b.data.name.toLowerCase())) {
            notes.push({ level: 'warn', text: `${b.data.name} is already in this chat; skipped.` });
            continue;
        }
        taken.add(b.data.name.toLowerCase());
        changes.push({
            module: 'roster',
            type: 'character.create',
            data: {
                id: makeId('c', rng),
                name: b.data.name,
                aliases: b.data.aliases,
                madeFrom: 'hand-written',
                origin: { how: 'hand-written' },
                src: 'authored',
                fields: blockFields(b.data),
                ...(Object.keys(b.data.profile).length ? { profile: b.data.profile } : {}),
            },
        });
    }
    return { changes, notes };
}
