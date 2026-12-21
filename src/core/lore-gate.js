// The lorebook gate for remembered facts (REQUIREMENTS.md P-6c to P-6e, P-2, AT-3-10; Phase 3, v0.5.13). Pure.
//
// A remembered fact is a lorebook entry (a MemoryBooks memory or any other entry). Story Engine keeps none of
// its own; it only lets a tagged entry through or takes it out, by who is present and which place is current,
// which SillyTavern's own character filter cannot see (it checks only the active cards and the persona).
//
// Tags are worked out from the state each time World Info loads; nothing is written into a lorebook (P-6e):
// - Title markers `[with:<name or alias>, ...]` and `[at:<space name>, ...]` tag any entry. A name Story Engine
//   doesn't know is ignored and logged.
// - A MemoryBooks memory from this chat (`stmemorybooks: true`, `STMB_chatId` = this chat, `STMB_start` and
//   `STMB_end` = the first and last message it records, as chat indexes; read in MemoryBooks 9.6.1's
//   index.build.js, docs/sillytavern-notes.md §21) with no markers is tagged with every character Story Engine
//   had present during those messages, except the player's character, and every space they took place in.
//   Markers on a memory replace its range tags.
// - Any other entry has no tags and is never touched.
//
// The gate (P-6d): a tagged entry passes when a character it is tagged with (not the player's character) is
// present, a space it is tagged with is the current space (on a turn that moves the player's character, the
// place the patch moves to, as the [Present] line names it), or the player's new message or the last narrator
// reply names a character it is tagged with, by name or alias. Otherwise it is removed before the scan, so no
// keyword, constant flag or vector search fires it. Story Engine never makes an entry fire.

import { namedIn } from './display.js';
import { playerOf, rosterAt, rosterIds } from './presence.js';
import { placeIndex, placeKey } from './spaces/locate.js';
import { reportKey } from './spaces/resolve.js';

const MARKER = /\[(with|at):([^\]]*)\]/gi;

/** The title markers of an entry: { with: [names], at: [names] }, or null when it has none. */
export function titleMarkers(title) {
    const out = { with: [], at: [] };
    let any = false;
    for (const m of String(title ?? '').matchAll(MARKER)) {
        any = true;
        for (const n of m[2].split(',').map(x => x.trim()).filter(Boolean)) out[m[1].toLowerCase()].push(n);
    }
    return any ? out : null;
}

/** Whether an entry is a MemoryBooks memory with a message range (any chat). */
function memoryRange(entry) {
    if (entry?.stmemorybooks !== true) return null;
    const s = Number(entry.STMB_start);
    const e = Number(entry.STMB_end);
    if (entry.STMB_start === undefined || entry.STMB_start === null || entry.STMB_start === '' || !Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < s) return null;
    return { start: s, end: e, chatId: String(entry.STMB_chatId ?? '').trim() };
}

const spaceRefId = (ref) => (ref?.type === 'library' ? `library:${ref.id}` : ref?.type === 'improvised' ? `improvised:${ref.key}` : null);

/** The index of the newest message from the player, or -1. */
function lastUserIdx(chat) {
    for (let i = (chat?.length ?? 0) - 1; i >= 0; i--) if (chat[i]?.is_user) return i;
    return -1;
}

/**
 * The space of the reply being written, as the [Present] line names it (LF-2): on a turn whose patch moves the
 * player's character (US-4), the reported place; otherwise the current space from the HUD.
 * @returns {{ id: string|null, pendingKey: string|null }}   id: "library:<id>" or "improvised:<key>"
 */
export function sceneSpace(state, { chat, setting, library } = {}) {
    const cur = state?.setting?.current ?? null;
    const userIdx = lastUserIdx(chat);
    const rep = userIdx >= 0 ? state?.setting?.reports?.[userIdx]?.space : null;
    if (rep && (cur?.at ?? -1) < userIdx) {
        if (rep.libraryId && library?.[rep.libraryId]) return { id: `library:${rep.libraryId}`, pendingKey: null };
        if (rep.name) {
            const key = reportKey(rep.name, placeIndex(setting, library));
            return { id: `improvised:${key}`, pendingKey: key };
        }
    }
    return { id: spaceRefId(cur?.ref), pendingKey: null };
}

/**
 * The tags of one entry, or null when it has none.
 * @returns {{ chars: Set<string>, spaces: Set<string>, how: 'markers'|'memory', unknown: string[] }|null}
 */
export function entryTags(entry, ctx) {
    const { state, chatId, setting, library } = ctx;
    const chars = Object.values(state?.roster?.characters ?? {});
    const player = playerOf(state);
    const markers = titleMarkers(entry?.comment);
    if (markers) {
        const out = { chars: new Set(), spaces: new Set(), how: 'markers', unknown: [] };
        for (const n of markers.with) {
            const want = n.toLowerCase();
            const c = chars.find(x => x.name?.toLowerCase() === want || (x.aliases ?? []).some(a => String(a).toLowerCase() === want));
            if (c && c.id !== player?.id) out.chars.add(c.id);
            else if (!c) out.unknown.push(n);
        }
        const index = placeIndex(setting, library);
        const imps = state?.setting?.improvised ?? {};
        for (const n of markers.at) {
            const libId = library?.[n] ? n : index.spaces.get(placeKey(n));
            if (libId && library?.[libId]) { out.spaces.add(`library:${libId}`); continue; }
            const key = reportKey(n, index);
            // A place the chat has been, or the one this turn's patch moves to (sceneSpace).
            if (imps[key] || (ctx.pendingKey && key === ctx.pendingKey)) { out.spaces.add(`improvised:${key}`); continue; }
            out.unknown.push(n);
        }
        return out;
    }
    const range = memoryRange(entry);
    if (!range || !chatId || range.chatId !== String(chatId)) return null;
    const out = { chars: new Set(), spaces: new Set(), how: 'memory', unknown: [] };
    const byReply = state?.setting?.byReply ?? {};
    for (let i = range.start; i <= range.end; i++) {
        for (const id of rosterAt(state, i, setting) ?? []) if (id !== player?.id) out.chars.add(id);
        // The roster set at a message in the range counts from that message on.
        const r = spaceRefId(byReply[i]?.ref);
        if (r) out.spaces.add(r);
    }
    for (const e of state?.scene?.timeline ?? []) {
        if (e.at < range.start || e.at > range.end) continue;
        for (const id of e.present) if (id !== player?.id && !e.inactive.includes(id)) out.chars.add(id);
    }
    return out;
}

/** The newest message from the player, and the last narrator reply before it. */
function lastTexts(chat) {
    let user = -1;
    for (let i = chat.length - 1; i >= 0; i--) if (chat[i]?.is_user) { user = i; break; }
    let reply = -1;
    for (let i = (user === -1 ? chat.length : user) - 1; i >= 0; i--) if (chat[i] && !chat[i].is_user && !chat[i].is_system) { reply = i; break; }
    return { user: user === -1 ? '' : String(chat[user].mes ?? ''), reply: reply === -1 ? '' : String(chat[reply].mes ?? '') };
}

/**
 * Gate the loaded lorebook entries (P-6d). Removes the blocked ones from the arrays in place.
 * @param {object} lists   SillyTavern's WORLDINFO_ENTRIES_LOADED payload: { globalLore, characterLore, chatLore, personaLore }
 * @param {object} ctx     { state, chat, chatId, setting, library }
 * @returns {{ passed: object[], removed: object[], notes: string[] }}   one record per tagged entry
 */
export function gateLoreEntries(lists, ctx) {
    const { state, chat, setting } = ctx;
    const present = new Set(rosterIds(state, setting));
    const player = playerOf(state);
    if (player) present.delete(player.id);
    const scene = sceneSpace(state, { chat, setting, library: ctx.library });
    const cur = scene.id;
    ctx = { ...ctx, pendingKey: scene.pendingKey };
    const texts = lastTexts(chat ?? []);
    const chars = Object.values(state?.roster?.characters ?? {});
    const named = new Set([...namedIn(texts.user, chars), ...namedIn(texts.reply, chars)].map(c => c.id));
    const out = { passed: [], removed: [], notes: [] };
    for (const key of ['globalLore', 'characterLore', 'chatLore', 'personaLore']) {
        const list = lists?.[key];
        if (!Array.isArray(list)) continue;
        for (let i = list.length - 1; i >= 0; i--) {
            const e = list[i];
            const tags = entryTags(e, ctx);
            if (!tags) continue;
            const title = String(e.comment ?? '').trim() || `entry ${e.uid}`;
            for (const n of tags.unknown) out.notes.push(`Lorebook entry "${title}" (${e.world ?? 'lorebook'}): "${n}" isn't a character or place Story Engine knows, so it was ignored.`);
            if (!tags.chars.size && !tags.spaces.size) continue;   // nothing to gate by: left alone
            const why = [];
            for (const id of tags.chars) if (present.has(id)) why.push(`${nameOf(state, id)} is present`);
            if (cur && tags.spaces.has(cur)) why.push('its place is the current space');
            for (const id of tags.chars) if (named.has(id) && !present.has(id)) why.push(`${nameOf(state, id)} is named`);
            const rec = { world: e.world ?? null, uid: e.uid ?? null, title, how: tags.how, why: why.join('; ') };
            if (why.length) out.passed.push(rec);
            else {
                list.splice(i, 1);
                out.removed.push({ ...rec, why: `nobody it is about is present or named, and its place isn't the current space` });
            }
        }
    }
    out.passed.reverse();
    out.removed.reverse();
    return out;
}

/**
 * Fail closed: when the gate can't work, every entry it would look at is removed (an entry with title markers,
 * or a MemoryBooks memory of this chat; with no chat id, any memory with a range).
 */
export function removeTaggedEntries(lists, chatId = null) {
    const removed = [];
    for (const key of ['globalLore', 'characterLore', 'chatLore', 'personaLore']) {
        const list = lists?.[key];
        if (!Array.isArray(list)) continue;
        for (let i = list.length - 1; i >= 0; i--) {
            const e = list[i];
            const range = memoryRange(e);
            const tagged = Boolean(titleMarkers(e?.comment)) || Boolean(range && (!chatId || range.chatId === String(chatId)));
            if (!tagged) continue;
            removed.unshift({ world: e.world ?? null, uid: e.uid ?? null, title: String(e.comment ?? '') });
            list.splice(i, 1);
        }
    }
    return removed;
}

const nameOf = (state, id) => state?.roster?.characters?.[id]?.name ?? id;
