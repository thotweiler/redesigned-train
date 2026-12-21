// Rebuild: derive the whole story state from the chat. Never saves state as a blob; never
// rolls dice; never calls an LLM. Deterministic for the same chat, header and persona.
// See docs/phase-1-design.md sections 4-5.

import { rulesBasis } from './cast/basis.js';
import { deriveClock } from './clock.js';
import { deriveHud } from './hud.js';
import { buildPersonaCharacter } from './persona.js';
import { getHeader, getRollSet, getTurns, hudReadingFor, isReply, isUserMessage, KEY_READ, rollSetTurns } from './records.js';
import { utilityTurnLog } from './utility/log.js';
import { fingerprint } from './util.js';
import { makeRules } from './rules.js';
import { editionNotes, resolveProfile, resolveSpaceData } from './setting/editions.js';
import { builtInSetting } from './setting/load.js';
import { deriveSpaces } from './spaces/resolve.js';
import { timeSkipSpans } from './time-skip.js';
import { placeOfLocation } from './flags.js';
import { groupMembers, linkMembers, memberCharacter } from './group.js';

/**
 * @param {object} p
 * @param {Array} p.chat                 SillyTavern chat array (read only here)
 * @param {object} p.meta                chat_metadata
 * @param {import('./registry.js').Registry} p.registry
 * @param {{key,name,description}|null} p.persona
 * @param {object|null} p.pendingRollSet a roll set for the reply being generated right now
 * @param {object|null} p.cast           the chat's cast (loadCast().cast), or null
 * @param {object|null} p.setting        the chat's setting file (loadSetting().setting), or null
 * @param {object|null} p.library        the setting's library spaces ({ id: space }), or null (v0.4.1, SP-14)
 * @param {object|null} p.group          the group chat: { members: [{ avatar, name }], muted: [avatar] }, or null (P-11)
 * @returns {{ state, log, changeIndex: Map<string, object>, turnInfo: object[] }}
 */
export function rebuild({ chat, meta, registry, persona = null, pendingRollSet = null, hudFormat = undefined, cast = null, setting = null, library = null, skipReply = null, group = null }) {
    const header = getHeader(meta);
    const state = registry.initialState();
    const world = setting ?? builtInSetting();
    // Trait rules: defaults -> cast (as each character got it) -> character -> chat; the chat wins.
    const castRules = cast ? rulesBasis(cast) : null;
    const { base: rules, rulesFor } = makeRules({ state, snapshots: header.snapshots, castRules, chatRules: header.settings.fieldRules });
    const log = [];
    const changeIndex = new Map();
    const turnInfo = [];

    const enabled = (mod) => mod.core || (header.settings.modules[mod.id] ?? mod.perChat?.default ?? true);

    // Your character first: built fresh from the persona, never from saved records.
    if (persona) {
        const { character, notes } = buildPersonaCharacter(persona);
        state.roster.characters[character.id] = character;
        for (const n of notes) log.push({ kind: 'persona', level: n.level, at: -1, text: n.text });
    }
    // A group chat's member cards (P-11): each member is a character, built fresh like the player's
    // character; one whose card a hand-written profile names by its card key is that character instead
    // (linked after the chat's changes, below).
    const members = groupMembers(group);
    for (const m of members) {
        if (!state.roster.characters[m.id]) state.roster.characters[m.id] = memberCharacter(m);
    }
    // Known as a group chat while the changes apply (the roster is in use from the start, P-11); the
    // members are linked to their profiles once those changes have made them.
    if (group) state.group = { members: members.map(m => ({ ...m, linked: false })) };

    // Pass 1: find tagged replies (for basis checks) and collect every change in chat order.
    const tags = new Map();
    chat.forEach((msg, i) => {
        const t = msg?.extra?.[KEY_READ]?.tag;
        if (t && isReply(msg)) tags.set(t, i);
    });

    const queue = [];
    for (const c of header.setup.changes) queue.push({ change: c, at: -1, turn: null, dropped: null, stale: false });

    // Your hand changes are kept on your latest message but were made after the replies that follow
    // it, so they apply after those replies' rolls (your latest word wins over the dice).
    let deferred = [];
    const flush = () => {
        for (const d of deferred) queue.push(d);
        deferred = [];
    };
    const seenTurns = new Map();
    // The replies each turn read, as indexes now (for time skips, US-16).
    const readByTurn = new Map();
    // Turns whose whole patch is dropped: a utility patch whose message was edited (S-10b). Rolls made
    // for them are dropped too.
    const droppedTurns = new Map();
    chat.forEach((msg, i) => {
        if (isUserMessage(msg)) {
            flush();
            for (const turn of getTurns(msg)) {
                seenTurns.set(turn.id, i);
                let readGone = false;
                let stale = false;
                let wholeDropped = null;
                const reasons = [];
                if (turn.kind === 'turn' && turn.read) {
                    // A utility patch lists every reply it read (a catch-up reads several, U-1e); an older
                    // turn names one.
                    const covers = Array.isArray(turn.read.covers) ? turn.read.covers
                        : (turn.read.replyTag ? [{ tag: turn.read.replyTag, print: turn.read.replyPrint }] : []);
                    readByTurn.set(turn.id, covers.map(cv => tags.get(cv.tag)).filter(r => r !== undefined));
                    for (const cv of covers) {
                        const r = tags.get(cv.tag);
                        if (r === undefined) {
                            readGone = true;
                            reasons.push(covers.length > 1 ? `reply #${cv.at ?? '?'} it read was deleted` : 'the reply it read was deleted');
                        } else if (fingerprint(chat[r].mes) !== cv.print) {
                            stale = true;
                            reasons.push(`reply #${r} was edited or swiped since it was read`);
                        }
                    }
                    if (turn.read.minePrint && fingerprint(msg.mes) !== turn.read.minePrint) {
                        if (turn.utility) {
                            // S-10b: editing the message removes its whole patch; the next send or edit re-runs the call.
                            wholeDropped = `your message #${i} was edited after the utility call read it`;
                        } else {
                            stale = true;
                            reasons.push(`your message #${i} was edited`);
                        }
                    }
                }
                if (turn.utility) log.push(...utilityTurnLog(turn, i, { dropped: wholeDropped }));
                if (wholeDropped) {
                    droppedTurns.set(turn.id, wholeDropped);
                    turnInfo.push({ id: turn.id, at: i, kind: turn.kind, stale: false, readGone: false, dropped: true, reasons: [wholeDropped], requests: turn.requests?.length ?? 0, utility: true });
                    for (const c of turn.changes ?? []) queue.push({ change: c, at: i, turn: turn.id, dropped: wholeDropped, stale: false });
                    continue;
                }
                turnInfo.push({ id: turn.id, at: i, kind: turn.kind, stale, readGone, reasons, requests: turn.requests?.length ?? 0, utility: Boolean(turn.utility) });
                if (stale) log.push({ kind: 'turn', level: 'warn', at: i, turn: turn.id, text: `Turn at message #${i} needs a re-check: ${reasons.join('; ')}.` });
                if (readGone) log.push({ kind: 'turn', level: 'info', at: i, turn: turn.id, text: `Turn at message #${i}: ${reasons.join('; ')}, so what it learned from ${reasons.length > 1 ? 'those replies' : 'that reply'} was undone.` });
                for (const c of turn.changes ?? []) {
                    const dropped = readGone && c.origin === 'reading' ? 'the reply it came from was deleted' : null;
                    (turn.kind === 'hand' ? deferred : queue).push({ change: c, at: i, turn: turn.id, dropped, stale });
                }
            }
        } else if (isReply(msg)) {
            const rs = getRollSet(msg);
            if (rs) {
                const own = rollSetTurns(rs);
                for (const c of rs.changes) {
                    // Each roll names the turn it rolls for (v0.5.0); older roll sets name one turn for all.
                    const forTurn = c.forTurn ?? own[0] ?? null;
                    const dropped = !seenTurns.has(forTurn) ? 'the message that asked for these rolls was deleted'
                        : droppedTurns.has(forTurn) ? 'the request it rolled for was removed: your message was edited' : null;
                    const { forTurn: _f, ...change } = c;
                    queue.push({ change: { ...change, origin: 'roll' }, at: i, turn: forTurn, dropped, stale: false });
                }
            }
        }
    });

    if (pendingRollSet) {
        for (const c of pendingRollSet.changes) {
            const { forTurn, ...change } = c;
            queue.push({ change: { ...change, origin: 'roll' }, at: chat.length, turn: forTurn ?? pendingRollSet.forTurn, dropped: null, stale: false, pending: true });
        }
    }
    flush();

    // Undo: a revert that is itself in effect removes its target.
    const reverted = new Map();
    for (const q of queue) {
        if (q.dropped) continue;
        const c = q.change;
        if (c.module === 'core' && c.type === 'revert' && typeof c.data?.target === 'string') reverted.set(c.data.target, c.id);
    }

    // What the contradiction flags (P-10a) look up about the reply a patch read: its in-world time and place.
    // Worked out only when a patch reports what it observed, so a chat without one pays nothing.
    let preClock = null;
    const lookups = {
        library: library ?? {},
        replyFor(turn, at) {
            const read = readByTurn.get(turn);
            if (read?.length) return Math.max(...read);
            for (let k = Math.min(at, chat.length) - 1; k >= 0; k--) if (isReply(chat[k])) return k;
            return null;
        },
        clock() {
            if (!preClock) {
                const reps = [];
                chat.forEach((m, i) => { if (isReply(m) && i !== skipReply) reps.push({ index: i, reading: hudReadingFor(m, hudFormat) }); });
                preClock = deriveClock(reps, world);
            }
            return preClock;
        },
        clockAt(r) {
            let best = null;
            for (const [k, v] of Object.entries(lookups.clock().byReply)) if (Number(k) <= r && (!best || Number(k) > best.at)) best = v;
            return best;
        },
        placeAt(r) {
            for (let k = r; k >= 0; k--) {
                if (!isReply(chat[k]) || k === skipReply) continue;
                const reading = hudReadingFor(chat[k], hudFormat);
                const loc = reading?.found && reading?.ok ? String(reading.values?.location ?? '').trim() : '';
                if (loc) return placeOfLocation(loc, { setting: world, library: library ?? {} });
            }
            return null;
        },
    };

    // Pass 2: apply.
    for (const q of queue) {
        const c = q.change;
        const base = { kind: 'change', at: q.at, turn: q.turn, changeId: c.id, module: c.module, type: c.type, origin: c.origin, stale: q.stale, pending: Boolean(q.pending) };
        changeIndex.set(c.id, { at: q.at, origin: c.origin, module: c.module, type: c.type });

        if (c.module === 'core' && c.type === 'revert') {
            const target = changeIndex.get(c.data?.target);
            log.push({ ...base, status: q.dropped ? 'dropped' : 'applied', level: 'info', text: `Undo of change ${c.data?.target}${target ? '' : ' (not found)'}.`, reason: q.dropped ?? undefined });
            continue;
        }
        if (q.dropped) {
            log.push({ ...base, status: 'dropped', level: 'info', text: describeSafe(registry, c, state, rules, q, world), reason: q.dropped });
            continue;
        }
        if (reverted.has(c.id)) {
            log.push({ ...base, status: 'undone', level: 'info', text: describeSafe(registry, c, state, rules, q, world), reason: `undone by ${reverted.get(c.id)}` });
            continue;
        }
        const mod = registry.get(c.module);
        if (!mod) {
            log.push({ ...base, status: 'parked', level: 'info', text: `Kept but not used: module "${c.module}" isn't installed.` });
            continue;
        }
        if (!enabled(mod)) {
            log.push({ ...base, status: 'parked', level: 'info', text: `Kept but not used: ${mod.name ?? mod.id} is switched off for this chat.` });
            continue;
        }
        const ct = mod.changes?.[c.type];
        if (!ct) {
            log.push({ ...base, status: 'rejected', level: 'warn', text: `Unknown change type "${c.type}" for ${mod.name ?? mod.id}.` });
            continue;
        }
        const ctx = { state, rules, rulesFor, turn: q.turn, at: q.at, registry, cast, setting: world, changeId: c.id ?? null, snapshots: header.snapshots, origin: c.origin ?? null, lookups };
        let v;
        try {
            v = ct.validate(c.data, ctx);
        } catch (e) {
            v = { ok: false, reason: `Check failed: ${e.message}` };
        }
        // A change type may skip a change that has nothing to do in this chat, with no log line ({ skip: true }).
        if (v?.skip) continue;
        if (!v?.ok) {
            log.push({ ...base, status: 'rejected', level: 'warn', highlight: Boolean(ct.highlight), text: describeSafe(registry, c, state, rules, q, world), reason: v?.reason ?? 'Rejected.' });
            continue;
        }
        const data = v.data ?? c.data;
        const text = describeSafe(registry, { ...c, data }, state, rules, q, world);
        try {
            const slice = registry.getSlice(state, mod);
            const next = ct.apply(slice, data, ctx);
            registry.setSlice(state, mod, next ?? slice);
        } catch (e) {
            log.push({ ...base, status: 'rejected', level: 'error', text, reason: `Couldn't apply: ${e.message}` });
            continue;
        }
        log.push({ ...base, status: 'applied', level: ct.highlight ? 'event' : 'info', highlight: Boolean(ct.highlight), text, notes: v.notes ?? [] });
    }

    applyEditions(state, setting, log);
    if (group) state.group = linkMembers(state, members, log);

    // HUD: each reply's stored reading (the values as read when it arrived or was edited). A reply
    // with no reading yet, or whose HUD line changed, is read now with the current format; the
    // engine stores those readings at its next save. Swipes and deletes need nothing special:
    // each swipe carries its own reading.
    const replies = [];
    const hudReadings = new Map();
    // In a group chat, the first reply after a message from the player that has a HUD sets the time and the
    // Location; the other members' replies to that message are not read for them (P-11).
    let hudTaken = false;
    chat.forEach((msg, i) => {
        if (isUserMessage(msg)) { hudTaken = false; return; }
        // A reply being rewritten by a swipe is not part of the state its new version is written from.
        if (!isReply(msg) || i === skipReply) return;
        const reading = hudReadingFor(msg, hudFormat);
        hudReadings.set(i, reading);
        if (group && hudTaken) {
            if (reading?.found) log.push({ kind: 'hud', level: 'info', at: i, text: `Reply #${i}'s HUD was not read: in a group chat, only the first reply with a HUD after your message sets the time and place.` });
            return;
        }
        if (reading?.found) hudTaken = true;
        replies.push({ index: i, reading });
    });
    const hud = deriveHud(replies, hudFormat);
    state.hud = hud.hud;
    log.push(...hud.log);

    // The in-world clock (ST-7, P-7a, P-9): each reply's point in in-world time, from its stored HUD
    // reading and the setting's calendar. Derived here, so swipes, edits and deletes roll it back.
    // A time skip the utility call reported (US-16, P-8) lets the HUD jump it covers: the reply its turn
    // read, or the reply answering the player's message (the first reply after it that is read for the time).
    const answering = (u) => {
        const next = replies.find(r => r.index > u);
        if (!next) return -1;
        for (let k = u + 1; k < next.index; k++) if (isUserMessage(chat[k])) return -1;
        return next.index;
    };
    state.clock = deriveClock(replies, world, { skipSpans: timeSkipSpans(state.core?.timeSkips, readByTurn, answering) });
    log.push(...state.clock.log);
    delete state.clock.log;

    // The setting's story state (S-11, ST-8, ST-9): the current space and region from each reply's
    // HUD Location, the chat's improvised spaces (built per swipe, stored on the reply that first went
    // there) and your space kind picks. Owned by the spaces module (state.setting).
    if (registry.get('spaces')) {
        const sp = deriveSpaces({ chat, replies, setting: world, library: library ?? {}, slice: state.setting, characters: state.roster.characters });
        state.setting = sp.slice;
        log.push(...sp.log);
    }

    // Contradiction flags (P-10a, P-10b): each one in the log at the message whose patch raised it.
    const choices = state.core?.flagChoices ?? {};
    for (const f of state.core?.flags ?? []) {
        const ch = choices[f.id];
        log.push({ kind: 'flag', level: ch ? 'info' : 'warn', at: f.at, turn: f.turn, flagId: f.id, text: `Contradiction flag: ${f.text}${ch ? (ch.choice === 'update' ? ' You updated the state.' : ' You kept the state.') : ` Open: ${f.choices.includes('update') ? '"update the state" or "keep the state"' : '"keep the state"'} in the panel.`}` });
    }

    return { state, log, changeIndex, turnInfo, rules, rulesFor, hudReadings };
}

function describeSafe(registry, c, state, rules, q, setting = null) {
    const mod = registry.get(c.module);
    const ct = mod?.changes?.[c.type];
    try {
        if (ct?.describe) return ct.describe(c.data, { state, rules, turn: q.turn, at: q.at, registry, setting });
    } catch { /* fall through */ }
    return `${c.module}/${c.type}`;
}

/**
 * New editions of the chat's files (REQUIREMENTS.md F-24a to F-24c, F-24f), resolved when read so the
 * stored records keep the ids they were written with:
 * - a hand-written character whose profile id the latest loaded edition of its profiles file lists
 *   under "removed" stays in play, unchanged (F-24f): it is marked `profileRemoved`
 *   and the log says so; re-loading the file no longer updates it (the file has no profile with that id);
 * - setting ids in profiles (faction, conditions, emitter types, ...) and in space profiles (region,
 *   space kind) follow the setting file's renamedFrom; ids it lists under "removed" are parked (left
 *   out of the profile code uses, kept in `profileAsWritten`) and logged (F-24c).
 */
function applyEditions(state, setting, log) {
    const files = state.files?.profiles ?? {};
    for (const c of Object.values(state.roster.characters)) {
        if (c.madeFrom !== 'hand-written' || !c.profileId) continue;
        const f = files[c.profileFile ?? ''];
        if (!f || !(f.removed ?? []).includes(c.profileId)) continue;
        const label = f.name || f.id;
        c.profileRemoved = { file: label, edition: f.edition ?? '' };
        log.push({ kind: 'edition', level: 'info', at: null, text: `${c.name}'s profile "${c.profileId}" was removed in ${f.edition ? `edition ${f.edition} of ` : ''}the profiles file "${label}". ${c.name} stays in this chat as written; re-loading that file no longer updates ${c.name}.` });
    }
    if (!setting || setting.builtIn) return;
    for (const c of Object.values(state.roster.characters)) {
        if (!c.profile) continue;
        const r = resolveProfile(c.profile, setting);
        if (!r.renamed.length && !r.parked.length) continue;
        c.profileAsWritten = c.profile;
        c.profile = r.profile;
        for (const n of editionNotes(c.name, r, setting)) log.push({ kind: 'edition', level: n.level, at: null, text: n.text });
    }
    for (const f of Object.values(files)) {
        for (const [id, sp] of Object.entries(f.spaces ?? {})) {
            const r = resolveSpaceData(sp, setting);
            if (!r.renamed.length && !r.parked.length) continue;
            f.spaces[id] = { ...r.data, asWritten: sp };
            for (const n of editionNotes(`The space ${sp.name ?? id}`, r, setting)) log.push({ kind: 'edition', level: n.level, at: null, text: n.text });
        }
    }
}
