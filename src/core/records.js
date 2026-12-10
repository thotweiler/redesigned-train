// Where state lives inside a SillyTavern chat. See docs/phase-1-design.md section 3.
//
//   player messages    message.extra.story_engine        = { v, turns: [Turn] }
//   narrator replies   message.extra.story_engine_read   = { tag, print }        (a turn read this reply)
//                      message.extra.story_engine_rolls  = RollSet               (per swipe)
//   chat header        chat_metadata.story_engine        = { v, setup: { changes }, settings }
//
// Turn    = { id, kind: 'turn'|'hand', read?: { replyTag, replyPrint, minePrint },
//             changes: [Change], requests: [Request] }
// Change  = { id, module, type, data, origin: 'reading'|'request'|'hand'|'roll' }
// Request = { id, module, type, data }
// RollSet = { v, forTurn, changes: [Change] }

import { fingerprint, makeId } from './util.js';

export const KEY_TURNS = 'story_engine';
export const KEY_READ = 'story_engine_read';
export const KEY_ROLLS = 'story_engine_rolls';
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
        },
    };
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

/** Remove a roll set from a reply (a new swipe is starting; ST would otherwise copy it over). */
export function stripRollSet(msg) {
    if (msg?.extra && KEY_ROLLS in msg.extra) {
        delete msg.extra[KEY_ROLLS];
        return true;
    }
    return false;
}

/**
 * Which turn should a reply generated at `replyIdx` carry rolls for?
 * The newest turn on the nearest earlier user message that has requests and isn't already
 * rolled by an earlier reply between that message and this one.
 */
export function targetTurnForReply(chat, replyIdx) {
    const userIdx = lastUserIndex(chat, replyIdx);
    if (userIdx === -1) return null;
    const turns = getTurns(chat[userIdx]).filter(t => t.kind === 'turn' && t.requests?.length);
    if (!turns.length) return null;
    const turn = turns[turns.length - 1];
    for (let i = userIdx + 1; i < replyIdx; i++) {
        if (getRollSet(chat[i])?.forTurn === turn.id) return null;
    }
    return { userIdx, turn };
}
