// Where state lives inside a SillyTavern chat. See docs/phase-1-design.md section 3.
//
//   player messages    message.extra.story_engine        = { v, turns: [Turn] }
//   narrator replies   message.extra.story_engine_read   = { tag, print }        (a turn read this reply)
//                      message.extra.story_engine_rolls  = RollSet               (per swipe)
//                      message.extra.story_engine_hud    = HudReading            (per swipe)
//   chat header        chat_metadata.story_engine        = { v, setup: { changes }, settings,
//                                                            cast, snapshots, queue }
//     cast      = { id, hash } | null          the cast this chat rolls from (Phase 2)
//     snapshots = { [hash]: CastSnapshot }      rules + body plans of each cast version characters
//                                               were rolled from (immutable; src/core/cast/basis.js)
//     queue     = { chatId, items: [Item] }     requests from the panel, used by the next send
//
// Turn    = { id, kind: 'turn'|'hand', read?: { replyTag, replyPrint, minePrint, covers? },
//             changes: [Change], requests: [Request], utility? }
//   utility: the patch of a utility call (Phase 3, S-10a): { v, outcome, ms, attempts, tokens, notRead,
//            cut, notes, patch, fields }; read.covers lists every narrator reply it read ({ tag, print, at }).
// Change  = { id, module, type, data, origin: 'reading'|'request'|'hand'|'roll' }
// Request = { id, module, type, data }
// RollSet = { v, forTurn, forTurns?, changes: [Change] }   each roll change names its turn (forTurn)
// HudReading = { v, format, print, found, ok, onFirstLine, line, values, problems }
//   The HUD as read when the reply arrived (or was edited). From then on the stored values are
//   the truth: a later change to the HUD format never re-reads old replies.

import { fingerprint, makeId } from './util.js';
import { readHud } from './hud.js';
import { HUD_FORMAT } from './hud-format.js';

export const KEY_TURNS = 'story_engine';
export const KEY_READ = 'story_engine_read';
export const KEY_ROLLS = 'story_engine_rolls';
export const KEY_HUD = 'story_engine_hud';
export const KEY_INJECTION = 'story_engine_injection';
export const KEY_HEADER = 'story_engine';
export const RECORD_VERSION = 1;

export function isUserMessage(msg) {
    return Boolean(msg && msg.is_user);
}

/** A narrator reply: not from the player, not a small system note. Hidden replies still count. */
export function isReply(msg) {
    return Boolean(msg && !msg.is_user && !msg.extra?.isSmallSys);
}

export function getHeader(meta) {
    const h = meta?.[KEY_HEADER];
    return {
        v: RECORD_VERSION,
        setup: { changes: Array.isArray(h?.setup?.changes) ? h.setup.changes : [] },
        settings: {
            modules: h?.settings?.modules && typeof h.settings.modules === 'object' ? h.settings.modules : {},
            fieldRules: h?.settings?.fieldRules ?? null,
            // The utility call's per-chat settings (ST-24): timeout, input cap, retries (src/core/utility/settings.js).
            utility: h?.settings?.utility && typeof h.settings.utility === 'object' ? h.settings.utility : {},
        },
        cast: h?.cast && typeof h.cast.id === 'string' ? { id: h.cast.id, hash: typeof h.cast.hash === 'string' ? h.cast.hash : null } : null,
        // The chat's setting file (a per-chat setting, S-8), like the cast: { id, hash } or null.
        // { none: true }: this chat chose no setting file (the built-in default setting), so the card's
        // default setting file is not used either.
        setting: h?.setting?.none === true ? { none: true } : (h?.setting && typeof h.setting.id === 'string' ? { id: h.setting.id, hash: typeof h.setting.hash === 'string' ? h.setting.hash : null } : null),
        snapshots: h?.snapshots && typeof h.snapshots === 'object' ? h.snapshots : {},
        queue: h?.queue && Array.isArray(h.queue.items) ? { chatId: h.queue.chatId ?? null, items: h.queue.items } : { chatId: null, items: [] },
    };
}

/** The queue of panel requests for this chat (a branch's copied queue belongs to the old chat). */
export function getQueue(meta, chatId) {
    const q = getHeader(meta).queue;
    return q.chatId === chatId ? q.items : [];
}

/** Get the header object for writing, creating it in chat_metadata if needed. */
export function ensureHeader(meta) {
    const h = getHeader(meta);
    meta[KEY_HEADER] = h;
    return h;
}

export function getTurns(msg) {
    const r = msg?.extra?.[KEY_TURNS];
    return Array.isArray(r?.turns) ? r.turns : [];
}

function ensureTurnRecord(msg) {
    if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
    const r = msg.extra[KEY_TURNS];
    if (!r || !Array.isArray(r.turns)) msg.extra[KEY_TURNS] = { v: RECORD_VERSION, turns: [] };
    return msg.extra[KEY_TURNS];
}

export function lastUserIndex(chat, before = chat.length) {
    for (let i = Math.min(before, chat.length) - 1; i >= 0; i--) {
        if (isUserMessage(chat[i])) return i;
    }
    return -1;
}

export function lastReplyIndex(chat, before = chat.length) {
    for (let i = Math.min(before, chat.length) - 1; i >= 0; i--) {
        if (isReply(chat[i])) return i;
    }
    return -1;
}

/**
 * Start a new turn on the player's message at userIdx, recording which reply it read.
 * Tags that reply so a later rebuild can tell whether it was deleted, edited or swiped.
 */
export function addTurn(chat, userIdx, { changes = [], requests = [] }, rng) {
    const msg = chat[userIdx];
    const turnId = makeId('t', rng);
    const replyIdx = lastReplyIndex(chat, userIdx);
    let read = null;
    if (replyIdx !== -1) {
        const reply = chat[replyIdx];
        if (!reply.extra || typeof reply.extra !== 'object') reply.extra = {};
        const tag = reply.extra[KEY_READ]?.tag ?? makeId('r', rng);
        reply.extra[KEY_READ] = { tag, print: fingerprint(reply.mes) };
        read = { replyTag: tag, replyPrint: fingerprint(reply.mes), minePrint: fingerprint(msg.mes) };
    } else {
        read = { replyTag: null, replyPrint: null, minePrint: fingerprint(msg.mes) };
    }
    const turn = {
        id: turnId,
        kind: 'turn',
        read,
        changes: changes.map((c, i) => ({ id: `${turnId}.${i + 1}`, origin: c.origin ?? 'reading', module: c.module, type: c.type, data: c.data })),
        requests: requests.map((r, i) => ({ id: `${turnId}.r${i + 1}`, module: r.module, type: r.type, data: r.data })),
    };
    ensureTurnRecord(msg).turns.push(turn);
    return turn;
}

/**
 * Store a utility call's patch on the player's message (S-10a): one turn holding every item, the call's
 * outcome, duration and notes, and every narrator reply it read (a catch-up reads several, U-1e). Each
 * reply it read is tagged, so a later rebuild can tell whether it was deleted, edited or swiped.
 */
export function addUtilityTurn(chat, userIdx, { changes = [], requests = [], call, readAt = [] }, rng) {
    const msg = chat[userIdx];
    const turnId = makeId('t', rng);
    const covers = [];
    for (const i of readAt) {
        const reply = chat[i];
        if (!reply || !isReply(reply)) continue;
        if (!reply.extra || typeof reply.extra !== 'object') reply.extra = {};
        const tag = reply.extra[KEY_READ]?.tag ?? makeId('r', rng);
        reply.extra[KEY_READ] = { tag, print: fingerprint(reply.mes) };
        covers.push({ tag, print: fingerprint(reply.mes), at: i });
    }
    const newest = covers[covers.length - 1] ?? null;
    const turn = {
        id: turnId,
        kind: 'turn',
        read: { replyTag: newest?.tag ?? null, replyPrint: newest?.print ?? null, minePrint: fingerprint(msg.mes), covers },
        utility: { v: RECORD_VERSION, ...call },
        changes: changes.map((c, i) => ({ id: `${turnId}.${i + 1}`, origin: c.origin ?? 'reading', module: c.module, type: c.type, data: c.data })),
        requests: requests.map((r, i) => ({ id: `${turnId}.r${i + 1}`, module: r.module, type: r.type, data: r.data })),
    };
    ensureTurnRecord(msg).turns.push(turn);
    return turn;
}

/** The utility patch stored on a message from the player, or null. */
export function getUtilityTurn(msg) {
    return getTurns(msg).find(t => t.kind === 'turn' && t.utility) ?? null;
}

/** Whether a message from the player holds a patch read from its text as it is now (U-1b, U-1f, S-10b). */
export function hasCurrentPatch(msg) {
    const t = getUtilityTurn(msg);
    return Boolean(t && t.read?.minePrint === fingerprint(msg.mes));
}

/** Remove a message's utility patch (its text was edited, S-10b). @returns the removed turn ids */
export function removeUtilityTurns(msg) {
    const r = msg?.extra?.[KEY_TURNS];
    if (!r || !Array.isArray(r.turns)) return [];
    const gone = r.turns.filter(t => t.kind === 'turn' && t.utility).map(t => t.id);
    r.turns = r.turns.filter(t => !(t.kind === 'turn' && t.utility));
    return gone;
}

/**
 * The last message from the player before `before` that holds a current utility patch, or -1 (U-1e: a call
 * reads every narrator reply since the last successful patch).
 */
export function lastPatchedIndex(chat, before) {
    for (let i = Math.min(before, chat.length) - 1; i >= 0; i--) {
        if (isUserMessage(chat[i]) && hasCurrentPatch(chat[i])) return i;
    }
    return -1;
}

/** The narrator reply that answers the player's message at `userIdx` (the first reply after it), or -1. */
export function answeringReplyIndex(chat, userIdx) {
    for (let i = userIdx + 1; i < chat.length; i++) {
        if (isUserMessage(chat[i])) return -1;
        if (isReply(chat[i]) && !chat[i].extra?.isSmallSys) return i;
    }
    return -1;
}

/** The turns a roll set rolls for. */
export function rollSetTurns(rs) {
    return Array.isArray(rs?.forTurns) && rs.forTurns.length ? rs.forTurns : (rs?.forTurn ? [rs.forTurn] : []);
}

/**
 * Pin hand changes (your edits, undo) to your most recent message. Before your first message,
 * they go into the chat header's setup.
 * @returns {{ where: 'message'|'header', index: number, ids: string[] }}
 */
export function addHandChanges(chat, meta, changes, rng) {
    const userIdx = lastUserIndex(chat);
    if (userIdx === -1) {
        const h = ensureHeader(meta);
        const ids = changes.map(c => {
            const id = makeId('s', rng);
            h.setup.changes.push({ id, origin: 'hand', module: c.module, type: c.type, data: c.data });
            return id;
        });
        return { where: 'header', index: -1, ids };
    }
    const rec = ensureTurnRecord(chat[userIdx]);
    let turn = rec.turns[rec.turns.length - 1];
    if (!turn || turn.kind !== 'hand') {
        turn = { id: makeId('h', rng), kind: 'hand', changes: [], requests: [] };
        rec.turns.push(turn);
    }
    const ids = changes.map(c => {
        const id = `${turn.id}.${turn.changes.length + 1}`;
        turn.changes.push({ id, origin: 'hand', module: c.module, type: c.type, data: c.data });
        return id;
    });
    return { where: 'message', index: userIdx, ids };
}

/** Remove one hand change (used to take back an undo). Only hand changes can be removed. */
export function removeHandChange(chat, meta, changeId) {
    const h = meta?.[KEY_HEADER];
    if (h?.setup?.changes) {
        const i = h.setup.changes.findIndex(c => c.id === changeId && c.origin === 'hand');
        if (i !== -1) {
            h.setup.changes.splice(i, 1);
            return true;
        }
    }
    for (const msg of chat) {
        for (const t of getTurns(msg)) {
            const i = t.changes.findIndex(c => c.id === changeId && c.origin === 'hand');
            if (i !== -1) {
                t.changes.splice(i, 1);
                return true;
            }
        }
    }
    return false;
}

export function getRollSet(msg) {
    const r = msg?.extra?.[KEY_ROLLS];
    return r && Array.isArray(r.changes) && typeof r.forTurn === 'string' ? r : null;
}

export function setRollSet(msg, rollSet) {
    if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
    msg.extra[KEY_ROLLS] = rollSet;
}

/**
 * The injection a reply was written with (ST-11, C-R11), stored per swipe. The record names its swipe,
 * so one SillyTavern copies onto a new swipe is never shown for it.
 */
export function getInjectionRecord(msg) {
    const r = msg?.extra?.[KEY_INJECTION];
    return r && typeof r.text === 'string' && Number(r.swipe ?? 0) === Number(msg.swipe_id ?? 0) ? r : null;
}

export function setInjectionRecord(msg, record) {
    if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
    msg.extra[KEY_INJECTION] = { ...record, swipe: Number(msg.swipe_id ?? 0) };
}

/** Remove a reply's injection record (a new swipe is starting). */
export function stripInjectionRecord(msg) {
    if (msg?.extra && KEY_INJECTION in msg.extra) {
        delete msg.extra[KEY_INJECTION];
        return true;
    }
    return false;
}

/** Remove a roll set from a reply (a new swipe is starting; ST would otherwise copy it over). */
export function stripRollSet(msg) {
    if (msg?.extra && KEY_ROLLS in msg.extra) {
        delete msg.extra[KEY_ROLLS];
        return true;
    }
    return false;
}

/**
 * Which turns should a reply generated at `replyIdx` carry rolls for?
 * The turns on the nearest earlier user message that have requests (the panel's queue and the utility
 * call's patch may each have some), unless an earlier reply between that message and this one already
 * rolled them. `turn` is the newest of them.
 */
export function targetTurnForReply(chat, replyIdx) {
    const userIdx = lastUserIndex(chat, replyIdx);
    if (userIdx === -1) return null;
    const turns = getTurns(chat[userIdx]).filter(t => t.kind === 'turn' && t.requests?.length);
    if (!turns.length) return null;
    const ids = new Set(turns.map(t => t.id));
    for (let i = userIdx + 1; i < replyIdx; i++) {
        const rs = getRollSet(chat[i]);
        if (rs && rollSetTurns(rs).some(id => ids.has(id))) return null;
    }
    return { userIdx, turn: turns[turns.length - 1], turns };
}

// ---- HUD readings --------------------------------------------------------------------------

export function getHudReading(msg) {
    const r = msg?.extra?.[KEY_HUD];
    return r && typeof r === 'object' && typeof r.print === 'string' ? r : null;
}

export function setHudReading(msg, reading) {
    if (!msg.extra || typeof msg.extra !== 'object') msg.extra = {};
    msg.extra[KEY_HUD] = reading;
}

/**
 * The HUD reading for a reply as it stands now.
 * - The stored reading, if the text is unchanged, or if only text after the HUD line changed
 *   (its exact HUD line is still the first line).
 * - Otherwise the text is read now with the current format (a new reply, a new swipe that
 *   inherited an old reading, or an edit to the HUD line). `stored: false` marks it for saving.
 * @returns {object} HudReading plus { stored: boolean }
 */
export function hudReadingFor(msg, format = HUD_FORMAT) {
    const text = String(msg?.mes ?? '');
    const print = fingerprint(text);
    const saved = getHudReading(msg);
    if (saved) {
        if (saved.print === print) return { ...saved, stored: true };
        if (saved.found && saved.line) {
            const first = text.split(/\r?\n/).find(l => l.trim() !== '')?.trim();
            if (first === saved.line && saved.onFirstLine) return { ...saved, print, stored: false };
        }
    }
    const r = readHud(text, format);
    return { v: RECORD_VERSION, format: format.version, print, found: r.found, ok: r.ok, onFirstLine: r.onFirstLine, ...(r.injectionEcho ? { injectionEcho: true } : {}), line: r.line, values: r.values, problems: r.problems, stored: false };
}

/**
 * Store the current HUD reading on every reply that needs it.
 * @param {number|null} skipIndex  a reply being written right now (left alone)
 * @returns {boolean} whether anything changed (the chat needs saving)
 */
export function storeHudReadings(chat, { format = HUD_FORMAT, skipIndex = null } = {}) {
    let dirty = false;
    chat.forEach((msg, i) => {
        if (i === skipIndex || !isReply(msg)) return;
        const r = hudReadingFor(msg, format);
        if (r.stored) return;
        const { stored, ...reading } = r;
        setHudReading(msg, reading);
        dirty = true;
    });
    return dirty;
}
