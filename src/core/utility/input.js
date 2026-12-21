// What the utility call reads (REQUIREMENTS.md U-1e, U-12a, U-12b, U-14, U-15). Pure: tokens are
// counted with the host's counter, so in SillyTavern they are SillyTavern's own counts.
//
// The prompt has three parts:
//   1. the instructions: fixed rules plus one entry per built patch field of an enabled module (U-15);
//   2. the lists those fields need (U-12a): ids and names, never full option lists;
//   3. the chat to read: every narrator reply since the last successful patch, with the player's messages
//      between them, and the player's new message (U-1e).
// Over the input cap, ids of absent characters and places go first, least recently seen first, then
// the oldest replies of a catch-up; each is logged as not read. The new message, the newest narrator
// reply, present characters, the current space and the definitions are never cut. If it still doesn't
// fit, the call is skipped and logged as a failure (U-12b).

import { PATCH_FIELDS } from '../reserved.js';
import { namedIn, stripDialogueTags } from '../display.js';
import { rosterIds, rosterInUse, statusOf } from '../presence.js';
import { movementModesOf } from '../trait-reports.js';

/** The fixed part of the utility prompt. Every field entry comes from the module that reads it. */
export const UTILITY_RULES = [
    'You read a roleplay chat for Story Engine, a story tracker. You never write story. You report what the player\'s new message asks for and what the narrator\'s replies introduced, as one JSON object and nothing else: no code fence, no comment, no text before or after it.',
    'Rules:',
    '- Every id (characters, character kinds, request groups, encounter group kinds, places, regions) comes from the lists below. Name characters by their id. Trait values are the words the text uses, not words from the lists.',
    '- Leave out every field that has nothing to report.',
    '- Never give a number for anything tracked; a count of people, a time skip\'s minutes and a size the text states are fine.',
    '- Free text is one sentence of 15 words or fewer, with no pronoun (he, she, they, him, her, them, his, hers, their: repeat the name instead) and no hedge word (maybe, perhaps, probably, possibly, somewhat, seems, might).',
    '- The player marks out-of-character text with "OOC"; everything else the player writes is in the story.',
    '- "origin" is "user" when the player\'s new message states the change, "narrator" when a narrator reply states it.',
    'Fields:',
].join('\n');

/** The built patch fields of the enabled modules, in the order of REQUIREMENTS.md 5.2 (U-15). */
export function builtFields(registry, enabled) {
    const out = [];
    for (const [field, def] of Object.entries(PATCH_FIELDS)) {
        if (!def.built) continue;
        const mod = registry.get(def.owner);
        if (!mod || !enabled.has(mod.id)) continue;
        const tf = mod.turnFields?.[field];
        if (!tf || typeof tf.read !== 'function') continue;
        out.push({ field, module: mod.id, prompt: String(tf.prompt ?? `"${field}"`), read: tf.read, order: Number.isFinite(tf.order) ? tf.order : 50, always: tf.always === true });
    }
    return out;
}

/** Which words call a character what it is in the list. */
const WHAT = { persona: 'the player\'s character', invented: 'extra', rolled: 'rolled', 'hand-written': 'hand-written' };

/**
 * The lists for the built fields (U-12a): the characters (core) and each enabled module's own lists.
 * @param {object} ctx  { state, chat, ... } plus what the modules read (cast, setting, library)
 */
export function utilityLists(registry, enabled, ctx) {
    const sections = [];
    const present = new Set(rosterIds(ctx.state, ctx.setting));
    const inUse = rosterInUse(ctx.state, { utilityOn: true });
    const chars = Object.values(ctx.state.roster.characters);
    if (chars.length) {
        sections.push({
            title: 'Characters (id: name, what; "present" marks who was in the scene before the player\'s new message)',
            lines: chars.map(c => {
                const what = c.origin?.how === 'card' ? 'group chat member'
                    : c.encounter ? `extra, ${ctx.cast?.encounterGroupKinds?.[c.encounter.groupKind]?.name?.toLowerCase() ?? 'encounter group'} member` : WHAT[c.madeFrom] ?? c.madeFrom;
                const notes = [what];
                if (c.unnamed) notes.push('no name yet');
                if (c.madeFrom !== 'persona') {
                    const st = statusOf(ctx.state, c, ctx.setting);
                    if (st.core !== 'active' || st.word !== 'active') notes.push(st.word);
                }
                const modes = movementModesOf(c);
                if (modes.length) notes.push(`movement modes: ${modes.join(', ')}`);
                if (inUse && present.has(c.id)) notes.push('present');
                const keep = c.madeFrom === 'persona' || present.has(c.id);
                return { text: `${c.id}: ${c.name} (${notes.join(', ')})`, cut: keep ? null : { kind: 'character', lastSeen: ctx.lastSeenCharacter(c) } };
            }),
        });
    }
    const built = builtFields(registry, enabled);
    const mods = new Set(built.map(f => f.module));
    // Each module's lists may depend on which of its fields are built and on (ctx.fields).
    const fields = new Set(built.map(f => f.field));
    for (const id of mods) {
        const mod = registry.get(id);
        if (typeof mod.utilityLists !== 'function') continue;
        try {
            for (const s of mod.utilityLists({ ...ctx, fields }) ?? []) if (s?.lines?.length) sections.push(s);
        } catch (e) {
            sections.push({ title: `${mod.name ?? id}: list unavailable`, lines: [{ text: String(e.message ?? e) }] });
        }
    }
    return sections;
}

/** When each name was last written in the chat (message index), for "least recently seen" (U-12b). */
export function lastSeenFinder(chat, upTo) {
    const texts = chat.slice(0, upTo + 1).map(m => String(m?.mes ?? ''));
    const wordRe = (n) => new RegExp(`(^|[^\\p{L}\\p{N}])${String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^\\p{L}\\p{N}])`, 'iu');
    return {
        character(c) {
            for (let i = texts.length - 1; i >= 0; i--) if (namedIn(texts[i], [c]).length) return i;
            return -1;
        },
        names(names) {
            const res = names.filter(n => String(n ?? '').trim().length >= 2).map(wordRe);
            for (let i = texts.length - 1; i >= 0; i--) if (res.some(re => re.test(texts[i]))) return i;
            return -1;
        },
    };
}

/**
 * The messages the call reads (U-1e): from just after `fromIdx` (the last message with a successful
 * patch, or -1) to the player's message at `userIdx`. Hidden messages are left out, as the narrator never saw
 * them. The newest narrator reply and the new message are never cut.
 * @returns {Array<{ at, who: 'player'|'narrator', text, keep: boolean }>}
 */
export function chatToRead(chat, fromIdx, userIdx) {
    const out = [];
    for (let i = fromIdx + 1; i <= userIdx && i < chat.length; i++) {
        const m = chat[i];
        if (!m || m.is_system || m.extra?.isSmallSys) continue;
        out.push({ at: i, who: m.is_user ? 'player' : 'narrator', text: stripDialogueTags(String(m.mes ?? '')).trim(), keep: i === userIdx });
    }
    for (let i = out.length - 1; i >= 0; i--) {
        if (out[i].who === 'narrator') { out[i].keep = true; break; }
    }
    return out;
}

function renderEntry(e, newest) {
    const label = e.who === 'player'
        ? (e.keep ? `The player's new message (message ${e.at})` : `The player's message (message ${e.at})`)
        : `Narrator reply (message ${e.at}${e.at === newest ? ', the newest' : ''})`;
    return `${label}:\n${e.text || '(empty)'}`;
}

/**
 * Assemble the prompt under the input cap.
 * @param {object} p
 * @param {Array<{ field, prompt }>} p.fields
 * @param {Array<{ title, lines: Array<{ text, cut? }> }>} p.lists
 * @param {Array} p.entries     chatToRead(...)
 * @param {(s: string) => number|Promise<number>} p.countTokens
 * @param {number} p.cap
 * @returns {Promise<{ ok: boolean, messages: object[], tokens: number, notRead: number[], cutLines: Array<{ title, text }>, why?: string }>}
 */
export async function buildInput({ fields, lists, entries, countTokens, cap }) {
    const count = async (s) => Math.max(0, Number(await countTokens(s)) || 0);
    const instructions = `${UTILITY_RULES}\n${fields.map(f => f.prompt).join('\n')}`;
    const fixed = await count(instructions);
    const items = [];
    for (const s of lists) {
        items.push({ type: 'title', section: s, tokens: await count(`${s.title}:`) + 1 });
        for (const l of s.lines) items.push({ type: 'line', section: s, line: l, tokens: await count(l.text) + 1, out: false });
    }
    const newest = [...entries].reverse().find(e => e.who === 'narrator')?.at ?? null;
    const chatItems = [];
    for (const e of entries) chatItems.push({ e, tokens: await count(renderEntry(e, newest)) + 2, out: false });
    const total = () => fixed + items.filter(i => i.type === 'title' || !i.out).reduce((a, i) => a + i.tokens, 0) + chatItems.filter(c => !c.out).reduce((a, c) => a + c.tokens, 0) + 12;
    const cutLines = [];
    const notRead = [];
    const cuttable = items.filter(i => i.type === 'line' && i.line.cut).sort((a, b) => (a.line.cut.lastSeen ?? -1) - (b.line.cut.lastSeen ?? -1));
    const render = () => {
        const parts = [];
        for (const s of lists) {
            const lines = items.filter(i => i.type === 'line' && i.section === s && !i.out).map(i => `- ${i.line.text}`);
            if (lines.length) parts.push(`${s.title}:\n${lines.join('\n')}`);
        }
        const chatText = chatItems.filter(c => !c.out).map(c => renderEntry(c.e, newest)).join('\n\n');
        return [
            { role: 'system', content: instructions },
            { role: 'system', content: `Lists:\n${parts.join('\n\n') || '(none)'}` },
            { role: 'user', content: `Read this part of the chat and reply with the JSON object.\n\n${chatText}` },
        ];
    };
    const cutOne = () => {
        const line = cuttable.find(i => !i.out);
        if (line) {
            line.out = true;
            cutLines.push({ title: line.section.title, text: line.line.text });
            return true;
        }
        const c = chatItems.find(x => !x.out && !x.e.keep);
        if (c) {
            c.out = true;
            notRead.push(c.e.at);
            return true;
        }
        return false;
    };
    while (total() > cap) if (!cutOne()) break;
    // The sum of the parts is close to the whole; count the whole and keep cutting if it is over.
    let messages = render();
    let tokens = await count(messages.map(m => m.content).join('\n\n'));
    for (let guard = 0; tokens > cap && guard < 50; guard++) {
        if (!cutOne()) break;
        messages = render();
        tokens = await count(messages.map(m => m.content).join('\n\n'));
    }
    if (tokens > cap) {
        return { ok: false, messages, tokens, notRead, cutLines, why: `the input needs ${tokens} tokens even with everything that may be cut left out, over the ${cap}-token input cap` };
    }
    return { ok: true, messages, tokens, notRead, cutLines };
}
