// The engine: ties records, rebuild, rolls and injection together. Talks to SillyTavern only
// through a `host` object, so the whole thing runs in plain Node against a fake chat.
//
// host = {
//   getChat(): Array,                     the live chat array
//   getMeta(): object,                    the live chat_metadata
//   getChatId(): string|null,
//   getPersona(): { key, name, description } | null,
//   saveChat(): Promise<void>,
//   saveMeta(): Promise<void>,
//   setPrompt(text: string): void,        write the injection slot
//   countTokens(text: string): Promise<number>|number,
//   getSettings(): { tokenCap: number },
//   rng: () => number,
//   versions(): { extension, sillyTavern },
//   castIO?: CastStore io (src/core/cast/store.js)  where cast files live (Phase 2)
//   getCardCast?(): string|null,          the current card's default cast id
//   setCardCast?(castId): Promise<void>,  remember a cast as the current card's default
//   settingIO?: the same io shape, for setting files (v0.4.0, REQUIREMENTS.md F-3a)
//   getCardSetting?(): string|null,       the current card's default setting file id
//   setCardSetting?(id): Promise<void>,   remember a setting file as the current card's default
//   libraryIO?: { read(name): Promise<string|null>, write(name, text): Promise<void> }
//                                         where setting libraries live (v0.4.1, SP-14b); without it the
//                                         library is kept in memory for this session only
//   utilityStatus?(): { on, profileId, profileName, why }   the utility model (Phase 3, U-3a to U-3d)
//   utilityProfiles?(): Array<{ id, name }>                 the Connection Profiles that can be picked
//   setUtilityProfile?(id|null): Promise<void>
//   callUtility?(profileId, messages, { signal, maxTokens, temperature }): Promise<string>
//                                         one request to the utility model; never switches the active
//                                         connection (U-3b)
// }

import { assemble, collectLines, prepareLines } from './inject.js';
import { renderCleaned, LINE_FORMATS } from './lines.js';
import {
    addHandChanges, addTurn, addUtilityTurn, answeringReplyIndex, ensureHeader, getHeader, getInjectionRecord, getQueue, getRollSet, getTurns,
    getUtilityTurn, hasCurrentPatch, isReply, isUserMessage, lastPatchedIndex, lastReplyIndex, lastUserIndex, removeHandChange,
    removeUtilityTurns, RECORD_VERSION, rollSetTurns, setInjectionRecord, setRollSet, storeHudReadings, stripInjectionRecord,
    stripRollSet, targetTurnForReply,
} from './records.js';
import { buildInput, builtFields, chatToRead, lastSeenFinder, utilityLists } from './utility/input.js';
import { runUtilityCall } from './utility/call.js';
import { readPatch } from './utility/patch.js';
import { clampSetting, UTILITY_DEFAULTS, UTILITY_REQUEST, utilitySettings } from './utility/settings.js';
import { utilityFailureLog } from './utility/log.js';
import { PASS_RULE, RUNS_PER_EVAL, evalReport, evalResult, scoreReply } from './utility/evals.js';
import { EVALS } from '../evals/evals.js';
import { rebuild } from './rebuild.js';
import { BLOCK_FORMAT } from './blocks.js';
import { fingerprint, makeId } from './util.js';
import { stripTagsForPrompt } from './display.js';
import { CastStore, settingFileName } from './cast/store.js';
import { builtInSetting, loadSetting, SETTING_FORMAT } from './setting/load.js';
import { compareSettings, resolveSpaceData } from './setting/editions.js';
import { checkProfilesAgainst, characterProfileId, profileDiff, readProfilesFile } from './profiles.js';
import { NO_HEADER, profilesFileKey } from './files.js';
import { featureStatus } from './features.js';
import { fieldRule } from './fields.js';
import { CAST_FORMAT } from './cast/load.js';
import { castSnapshot } from './cast/basis.js';
import { basisForValues, rollCharacter } from './cast/roll.js';
import { effectivePlan, plainPlan } from './cast/basis.js';
import { setSpaceBuild, stripSpaceBuild, SPACE_RECORD_VERSION } from './spaces/resolve.js';
import { buildFromKind, effectiveSpace, fillSpaceProfile, spaceOutputs } from './spaces/build.js';
import { exportLibrary, libraryFileName, librarySettingId, parseLibrary, serializeLibrary, uniqueSpaceId } from './spaces/library.js';
import { placeKey } from './spaces/locate.js';
import { changesBySpace, checkSpaceChange, SPACE_CHANGE_FIELDS, withChanges } from './spaces/changes.js';
import { gateLoreEntries, removeTaggedEntries } from './lore-gate.js';
import { characterCoreInputs, DEFAULT_TIER } from './core-inputs.js';
import { formatValue, parseMeasurement } from './fields.js';
import { MADE_FROM_LABEL } from './roster.js';
import { formatDuration } from './clock.js';
import { HUD_FORMAT } from './hud-format.js';
import { placeRef, presentPlace, rosterAt, rosterIds, rosterInUse, statusOf, statusWords, tierOf, whereaboutsOf } from './presence.js';
import { freeTextProblems } from './profile-keys.js';

const SKIP_TYPES = new Set(['quiet', 'impersonate']);
const NEW_REPLY_TYPES = new Set(['normal', 'swipe', 'regenerate', undefined]);

export class Engine {
    constructor(host, registry) {
        this.host = host;
        this.registry = registry;
        this.pending = null;
        this.last = null;
        this.lastInjection = { text: '', kept: [], dropped: [], refused: [], tokens: 0, byModule: {}, cap: 0 };
        /** The injection sent for a reply being written: stored on the reply when it arrives (ST-11). */
        this.pendingInjection = null;
        this.listeners = new Set();
        this.casts = host.castIO ? new CastStore(host.castIO) : null;
        /** The current chat's cast: { id, hash, cast, name, edition, updated, fromCard, refused } | null */
        this.chatCast = null;
        this.settingFiles = host.settingIO
            ? new CastStore(host.settingIO, { load: loadSetting, pick: r => r.setting, fileName: settingFileName, label: 'setting file', where: 'Setting file' })
            : null;
        /** The current chat's setting file: { id, hash, setting, name, edition, updated, fromCard, refused, problems } | null */
        this.chatSetting = null;
        /** Characters whose profile changed in a profiles file loaded again: waiting for "update this chat" or "keep" (F-24d). */
        this.profileDiffs = { chatId: null, items: [] };
        /** The setting's library of spaces (SP-14): { settingId, file, spaces, problems, loaded, readOnly } */
        this.library = { settingId: null, file: null, spaces: {}, problems: [], loaded: false, readOnly: false };
        this.libraryIO = host.libraryIO ?? memoryLibraryIO();
        /** Utility calls that stored nothing (failed, timed out, stopped, skipped), for this session's log (U-6). */
        this.callLog = [];
        /** Stop for the utility call in progress (U-1g). */
        this.utilityAbort = null;
        /** The last utility call's input, for the panel and the copy block. */
        this.lastUtilityInput = null;
    }

    onUpdate(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    emit() {
        for (const fn of this.listeners) {
            try { fn(this); } catch (e) { console.error('[Story Engine] panel update failed', e); }
        }
    }

    enabledIds() {
        const header = getHeader(this.host.getMeta());
        const ids = new Set();
        for (const m of this.registry.list()) {
            if (m.core || (header.settings.modules[m.id] ?? m.perChat?.default ?? true)) ids.add(m.id);
        }
        return ids;
    }

    /**
     * Rebuild state from the chat. Cheap; call after anything changes. skipReply: a reply a swipe is
     * rewriting, left out of the state its new version is written from.
     */
    refresh({ withPending = true, skipReply = null } = {}) {
        this.last = rebuild({
            skipReply,
            chat: this.host.getChat(),
            meta: this.host.getMeta(),
            registry: this.registry,
            persona: this.host.getPersona(),
            pendingRollSet: withPending ? this.pending?.rollSet ?? null : null,
            cast: this.chatCast?.cast ?? null,
            setting: this.chatSetting?.setting ?? null,
            library: this.libraryNow(),
            group: this.host.getGroup?.() ?? null,
        });
        // Calls that stored nothing are kept for this session only (U-1g, U-5c).
        const chatId = this.host.getChatId();
        for (const e of this.callLog) if (e.chatId === chatId) this.last.log.push(e);
        this.emit();
        return this.last;
    }

    /**
     * Rebuild, build the fact block under the cap (I-8, I-11a) and write it to the prompt slot.
     * Lines are checked and rendered in their fixed formats (src/core/lines.js, inject.js).
     */
    async inject({ skipReply = null } = {}) {
        const result = this.refresh({ skipReply });
        const count = (s) => this.host.countTokens(s);
        const raw = collectLines({
            state: result.state,
            registry: this.registry,
            enabledIds: this.enabledIds(),
            log: result.log,
            ctx: { ...this.castCtx(), ...this.presenceCtx(result.state), pendingRollSet: this.pending?.rollSet ?? null, replyIdx: this.pending?.replyIdx ?? null },
        });
        const prepared = await prepareLines(raw, count);
        for (const r of prepared.refused) {
            result.log.push({ kind: 'inject', level: 'warn', at: null, text: `Left out of the ${LINE_FORMATS[r.format]?.tag ?? ''} line${r.subject && r.subject !== 'the in-world time' ? ` about ${r.subject}` : ''}: ${r.why}.` });
        }
        const cap = Math.max(0, Number(this.host.getSettings().tokenCap) || 0);
        const player = Object.values(result.state.roster.characters).find(c => c.madeFrom === 'persona');
        const out = await assemble(prepared.lines, cap, count, { playerId: player?.id ?? null });
        for (const d of out.dropped) {
            result.log.push({ kind: 'inject', level: 'warn', at: null, text: `Left out of the prompt to stay under the ${cap}-token cap: "${d.text.slice(0, 80)}${d.text.length > 80 ? '…' : ''}" (${d.module}).` });
        }
        this.lastInjection = {
            ...out,
            cap,
            refused: prepared.refused,
        };
        this.host.setPrompt(out.text);
        this.emit();
        return this.lastInjection;
    }

    /** The record of an injection, as stored on the reply it was sent for (ST-11). */
    injectionRecord(inj = this.lastInjection) {
        const brief = (l) => ({ format: l.format ?? null, module: l.module, text: l.text });
        return {
            v: 1,
            text: inj.text,
            tokens: inj.tokens,
            cap: inj.cap,
            byModule: { ...inj.byModule },
            lines: inj.kept.map(brief),
            dropped: inj.dropped.map(brief),
            refused: (inj.refused ?? []).map(r => ({ format: r.format, module: r.module, subject: r.subject, why: r.why })),
        };
    }

    /** The reply a pending injection was sent for has arrived: store the record on it. */
    attachInjection(mesId, type) {
        const p = this.pendingInjection;
        if (!p) return false;
        const chat = this.host.getChat();
        const msg = chat[mesId];
        if (!msg || !isReply(msg) || mesId !== p.replyIdx || ['continue', 'first_message', 'command'].includes(type)) return false;
        setInjectionRecord(msg, p.record);
        this.pendingInjection = null;
        return true;
    }

    /**
     * Called by the generation interceptor, before the narrator writes.
     * Never throws: a failure here must not block the narrator.
     */
    async onGenerate(type, promptChat = null) {
        try {
            // SillyTavern's per-generation copy of the chat: dialogue tags in older narrator
            // messages are left out to save context. Saved messages are never touched.
            if (Array.isArray(promptChat)) stripTagsForPrompt(promptChat, { keepLastReplies: 2 });
            if (SKIP_TYPES.has(type)) return { skipped: true };
            // Load the chat's cast if it isn't loaded (a queued request needs it to roll).
            if (this.casts && (this.chatCastFor !== this.host.getChatId() || (!this.chatCast?.cast && this.queued().length))) await this.loadChatCast();
            const chat = this.host.getChat();
            let dirty = false;

            if (type === 'swipe') {
                // Don't save here: ST is mid-swipe. The stripped extra is saved with the new reply.
                const lastIdx = chat.length - 1;
                if (lastIdx >= 0 && isReply(chat[lastIdx])) {
                    stripRollSet(chat[lastIdx]);
                    stripSpaceBuild(chat[lastIdx]);
                    stripInjectionRecord(chat[lastIdx]);
                }
            }

            // The utility call (U-1a, U-1b, U-1f): a normal generation for a message from the player runs it,
            // unless that message already holds a patch read from its text as it is now; a swipe or
            // regenerate reuses the stored patch, or runs a call when there is none. Continue,
            // impersonate and quiet generations never call.
            let callFor = -1;
            const isNew = type === 'normal' || type === undefined;
            if (isNew && chat.length && isUserMessage(chat[chat.length - 1])) {
                dirty = this.readNewMessage(chat.length - 1) || dirty;
                callFor = chat.length - 1;
            } else if (isNew && this.queued().length) {
                // An empty send: the queued requests join your last message. No utility call (U-1f).
                const u = lastUserIndex(chat);
                if (u !== -1) dirty = this.readNewMessage(u, { queueOnly: true }) || dirty;
            } else if (type === 'swipe' || type === 'regenerate') {
                callFor = lastUserIndex(chat, type === 'swipe' ? chat.length - 1 : chat.length);
            }
            if (callFor !== -1 && !hasCurrentPatch(chat[callFor])) {
                const r = await this.runUtility(callFor, { skipReply: type === 'swipe' ? chat.length - 1 : null, save: false });
                if (r.outcome === 'stopped') {
                    // U-1g: nothing stored; SillyTavern writes no reply (the interceptor aborts).
                    if (dirty) await this.host.saveChat();
                    this.pending = null;
                    this.pendingInjection = null;
                    this.refresh();
                    return { stopped: true };
                }
                if (r.stored) dirty = true;
            }

            this.pending = null;
            if (NEW_REPLY_TYPES.has(type)) {
                const replyIdx = type === 'swipe' ? chat.length - 1 : chat.length;
                this.prepareRolls(replyIdx, type);
            }

            // Store the HUD as read on every reply that doesn't have it yet (the reply being
            // rewritten by a swipe or continue is left until it arrives).
            const busy = (type === 'swipe' || type === 'continue') ? chat.length - 1 : null;
            dirty = storeHudReadings(chat, { skipIndex: busy }) || dirty;
            // Improvised spaces not built yet (a setting file chosen mid-chat, a reply that arrived
            // while the panel was closed). The reply being rewritten is left until it arrives.
            dirty = this.buildMissingSpaces({ skipIndex: busy }) || dirty;

            if (dirty) await this.host.saveChat();
            const out = await this.inject({ skipReply: type === 'swipe' ? chat.length - 1 : null });
            this.pendingInjection = null;
            if (NEW_REPLY_TYPES.has(type)) {
                const lastIdx = chat.length - 1;
                this.pendingInjection = {
                    record: this.injectionRecord(out),
                    replyIdx: type === 'swipe' ? lastIdx : chat.length,
                    type,
                    chatLength: chat.length,
                    swipeCount: type === 'swipe' && lastIdx >= 0 ? (chat[lastIdx].swipes?.length ?? 0) : null,
                };
            }
            return out;
        } catch (e) {
            console.error('[Story Engine] interceptor failed; the narrator continues with the last good state', e);
            this.pending = null;
            return { error: e };
        }
    }

    /**
     * Run every enabled module's offline reader on the player's new message, and hand each module
     * its queued panel requests; record a turn. queueOnly: only the queue (an empty send).
     */
    readNewMessage(userIdx, { queueOnly = false } = {}) {
        const chat = this.host.getChat();
        const msg = chat[userIdx];
        const queue = this.queued();
        if (!queueOnly) {
            const already = getTurns(msg).some(t => t.kind === 'turn' && !t.utility && t.read?.minePrint === fingerprint(msg.mes));
            if (already) return false;
        }
        const base = this.refresh({ withPending: false });
        const enabled = this.enabledIds();
        const changes = [];
        const requests = [];
        const used = new Set();
        for (const mod of this.registry.list()) {
            if (typeof mod.readMessage !== 'function' || !enabled.has(mod.id)) continue;
            const queued = queue.filter(q => q.module === mod.id && q.what !== 'patch');
            if (queueOnly && !queued.length) continue;
            try {
                const out = mod.readMessage(queueOnly ? '' : msg.mes, { state: base.state, rng: this.host.rng, registry: this.registry, ...this.castCtx(), queued }) ?? {};
                for (const c of out.changes ?? []) changes.push({ module: c.module ?? mod.id, type: c.type, data: c.data, origin: c.origin ?? 'request' });
                for (const r of out.requests ?? []) requests.push({ module: mod.id, type: r.type, data: r.data });
                // A module that couldn't act on its queued requests says which ones it used;
                // the rest stay queued for the next message instead of being lost.
                for (const id of Array.isArray(out.used) ? out.used : queued.map(q => q.id)) used.add(id);
            } catch (e) {
                console.error(`[Story Engine] ${mod.id} failed to read the message`, e);
            }
        }
        // Patch values queued through the API (U-19): read by the same readers as the utility call's patch,
        // with no utility model, and kept on this message like a request from the panel.
        const patchItems = queue.filter(q => q.what === 'patch');
        if (patchItems.length) {
            const ctx = { ...this.utilityCtx(base.state, userIdx), byHand: true };
            for (const q of patchItems) {
                const read = readPatch(q.patch ?? {}, { registry: this.registry, enabled, ctx });
                for (const c of read.changes) changes.push({ ...c, origin: 'request' });
                for (const r of read.requests) requests.push(r);
                used.add(q.id);
            }
        }
        if (used.size) {
            const h = ensureHeader(this.host.getMeta());
            h.queue = { chatId: this.host.getChatId(), items: queue.filter(q => !used.has(q.id)) };
            this.ensureSnapshot();
        }
        if (!changes.length && !requests.length) return used.size > 0;
        addTurn(chat, userIdx, { changes, requests }, this.host.rng);
        return true;
    }

    /**
     * Roll fresh dice for the turns the upcoming reply belongs to (swipes re-roll): the panel's queued
     * requests and the utility call's requests on the same message share one roll set; each roll names
     * the turn it rolls for.
     */
    prepareRolls(replyIdx, type) {
        const chat = this.host.getChat();
        const target = targetTurnForReply(chat, replyIdx);
        if (!target) return;
        const base = this.refresh({ withPending: false });
        const changes = this.rollTurns(target.turns, base);
        if (changes.some(c => c.type === 'character.rebase')) this.ensureSnapshot();
        const lastIdx = chat.length - 1;
        this.pending = {
            rollSet: { v: RECORD_VERSION, forTurn: target.turn.id, forTurns: target.turns.map(t => t.id), changes },
            replyIdx,
            type,
            chatLength: chat.length,
            swipeCount: type === 'swipe' && lastIdx >= 0 ? (chat[lastIdx].swipes?.length ?? 0) : null,
        };
    }

    /** Roll every request of these turns against `base` (a rebuild result). */
    rollTurns(turns, base) {
        const changes = [];
        for (const turn of turns) {
            for (const req of turn.requests ?? []) {
                const mod = this.registry.get(req.module);
                if (!mod || typeof mod.roll !== 'function' || !this.enabledIds().has(mod.id)) continue;
                try {
                    for (const c of mod.roll(req, { state: base.state, rules: base.rules, rulesFor: base.rulesFor, rng: this.host.rng, registry: this.registry, ...this.castCtx() }) ?? []) {
                        changes.push({ id: makeId(`${turn.id}.x`, this.host.rng, 5), forTurn: turn.id, module: c.module ?? 'roster', type: c.type, data: c.data, origin: 'roll' });
                    }
                } catch (e) {
                    console.error(`[Story Engine] ${req.module} failed to roll`, e);
                }
            }
        }
        return changes;
    }

    /** A new swipe is starting on this reply: remove its roll set before ST copies it over. */
    onSwipeStarted(mesId) {
        const chat = this.host.getChat();
        const msg = chat[mesId];
        if (!msg || !isReply(msg)) return false;
        const isNewSwipe = Array.isArray(msg.swipes) && Number(msg.swipe_id) >= msg.swipes.length;
        if (!isNewSwipe) return false;
        const a = stripRollSet(msg);
        const b = stripSpaceBuild(msg);
        const c = stripInjectionRecord(msg);
        return a || b || c;
    }

    /**
     * Store HUD readings in memory on replies that need one. SillyTavern saves the chat right
     * after the events this is called from (reply received, message edited), so no save here.
     */
    keepHudReadings() {
        try {
            return storeHudReadings(this.host.getChat());
        } catch (e) {
            console.error('[Story Engine] could not store HUD readings', e);
            return false;
        }
    }

    /**
     * A message was edited (SillyTavern saves the chat right after this event). Editing a message from
     * the player that holds a utility patch removes the patch (S-10b) and runs the call again for that
     * message only (S-4b); requests in the new patch are rolled into the reply that answers it.
     */
    async onMessageEdited(mesId = null) {
        this.keepHudReadings();
        const chat = this.host.getChat();
        const msg = Number.isInteger(mesId) ? chat[mesId] : null;
        if (msg && isUserMessage(msg) && getUtilityTurn(msg) && !hasCurrentPatch(msg)) {
            const gone = new Set(removeUtilityTurns(msg));
            const r = await this.runUtility(mesId, { save: false });
            this.rerollAnswer(mesId, gone, r.stored ? getUtilityTurn(msg) : null);
            await this.host.saveChat();
        }
        this.refresh();
        await this.ensureSpaces();
    }

    /**
     * After a message's patch was replaced (S-4b): the reply that answers it keeps the rolls of its other
     * turns, drops the rolls of the removed patch, and gets rolls for the new patch's requests.
     */
    rerollAnswer(userIdx, goneTurnIds, newTurn) {
        const chat = this.host.getChat();
        const ri = answeringReplyIndex(chat, userIdx);
        if (ri === -1) return false;
        const reply = chat[ri];
        const rs = getRollSet(reply);
        const own = rs ? rollSetTurns(rs) : [];
        const kept = (rs?.changes ?? []).filter(c => !goneTurnIds.has(c.forTurn ?? own[0]));
        let added = [];
        if (newTurn?.requests?.length) {
            const base = rebuild({ ...this.rebuildArgs(), chat: chat.slice(0, ri) });
            added = this.rollTurns([newTurn], base);
            if (added.some(c => c.type === 'character.rebase')) this.ensureSnapshot();
        }
        if (!rs && !added.length) return false;
        const turns = [...own.filter(id => !goneTurnIds.has(id)), ...(added.length ? [newTurn.id] : [])];
        setRollSet(reply, { v: RECORD_VERSION, forTurn: turns[turns.length - 1] ?? null, forTurns: turns, changes: [...kept, ...added] });
        return true;
    }

    /** The arguments of a rebuild of the current chat (without a pending roll set). */
    rebuildArgs() {
        return {
            chat: this.host.getChat(),
            meta: this.host.getMeta(),
            registry: this.registry,
            persona: this.host.getPersona(),
            pendingRollSet: null,
            cast: this.chatCast?.cast ?? null,
            setting: this.chatSetting?.setting ?? null,
            library: this.libraryNow(),
            group: this.host.getGroup?.() ?? null,
        };
    }

    // ---- The utility call (Phase 3, REQUIREMENTS.md section 5) ---------------------------------

    /** U-3a to U-3d: whether the utility call is on and with which profile, or why it is off. */
    utilityStatus() {
        const s = typeof this.host.utilityStatus === 'function' ? this.host.utilityStatus() : null;
        if (!s) return { on: false, profileId: null, profileName: null, why: 'needs a utility model' };
        return { on: Boolean(s.on), profileId: s.profileId ?? null, profileName: s.profileName ?? null, why: s.on ? null : (s.why ?? 'needs a utility model') };
    }

    /** The Connection Profiles the utility model can be picked from (U-3a). */
    utilityProfiles() {
        return typeof this.host.utilityProfiles === 'function' ? this.host.utilityProfiles() : [];
    }

    /** Pick the utility model's Connection Profile, or null for none (U-3a, U-3c). Never switches the active connection. */
    async setUtilityProfile(profileId) {
        if (typeof this.host.setUtilityProfile !== 'function') return this.utilityStatus();
        await this.host.setUtilityProfile(profileId || null);
        this.refresh();
        return this.utilityStatus();
    }

    /** This chat's utility settings: timeout (s), input cap (tokens), retries (ST-24). */
    utilitySettings() {
        return utilitySettings(getHeader(this.host.getMeta()).settings.utility);
    }

    /** Change this chat's utility settings; each value is clamped to its range. */
    async setUtilitySettings(values = {}) {
        const h = ensureHeader(this.host.getMeta());
        const cur = { ...(h.settings.utility ?? {}) };
        for (const k of Object.keys(UTILITY_DEFAULTS)) {
            if (values[k] !== undefined && values[k] !== null && values[k] !== '') cur[k] = clampSetting(k, values[k]);
        }
        h.settings.utility = cur;
        await this.host.saveMeta();
        this.refresh();
        return utilitySettings(cur);
    }

    /** Stop the utility call in progress (U-1g). */
    stopUtility() {
        if (!this.utilityAbort) return false;
        this.utilityAbort.abort();
        return true;
    }

    /**
     * Run the utility call for the player's message at `userIdx` and store its patch on that message (S-10a).
     * Reads every narrator reply since the last successful patch (U-1e). A call that fails, times out, is
     * stopped or is skipped stores nothing and is logged (U-1g, U-5c, U-12b).
     * @returns {Promise<{ outcome: string, stored: boolean }>}
     */
    async runUtility(userIdx, { skipReply = null, save = true } = {}) {
        const status = this.utilityStatus();
        if (!status.on) return { outcome: 'off', stored: false };
        const chat = this.host.getChat();
        const msg = chat[userIdx];
        if (!msg || !isUserMessage(msg)) return { outcome: 'off', stored: false };
        const chatId = this.host.getChatId();
        if (getUtilityTurn(msg) && !hasCurrentPatch(msg)) removeUtilityTurns(msg);
        const settings = this.utilitySettings();
        const { input, entries, ctx, enabled } = await this.buildUtilityInput(userIdx, { skipReply, cap: settings.inputCap });
        this.lastUtilityInput = { at: userIdx, chatId, messages: input.messages, tokens: input.tokens, cap: settings.inputCap };
        if (!input.ok) {
            this.logCall({ outcome: 'skipped', why: input.why }, userIdx, chatId);
            return { outcome: 'skipped', stored: false };
        }
        const abort = new AbortController();
        this.utilityAbort = abort;
        let r;
        try {
            r = await runUtilityCall({
                send: (messages, { signal }) => this.host.callUtility(status.profileId, messages, { signal, maxTokens: UTILITY_REQUEST.maxTokens, temperature: UTILITY_REQUEST.temperature, reasoningEffort: UTILITY_REQUEST.reasoningEffort }),
                messages: input.messages,
                timeoutMs: settings.timeoutSec * 1000,
                retries: settings.retries,
                signal: abort.signal,
            });
        } finally {
            if (this.utilityAbort === abort) this.utilityAbort = null;
        }
        // The chat changed while the call ran (a chat switch, a delete): nothing is stored.
        if (this.host.getChatId() !== chatId || this.host.getChat()[userIdx] !== msg) {
            if (r.outcome === 'ok') r = { ...r, outcome: 'stopped', why: 'the chat changed while the call ran' };
        }
        if (r.outcome !== 'ok') {
            this.logCall(r, userIdx, chatId);
            return { outcome: r.outcome, stored: false };
        }
        const read = readPatch(r.patch, { registry: this.registry, enabled, ctx });
        const readAt = entries.filter(e => e.who === 'narrator' && !input.notRead.includes(e.at)).map(e => e.at);
        addUtilityTurn(chat, userIdx, {
            changes: read.changes,
            requests: read.requests,
            readAt,
            call: {
                outcome: 'ok', ms: r.ms, attempts: r.attempts, tokens: input.tokens, cap: settings.inputCap,
                notRead: input.notRead, cut: input.cutLines.length, notes: read.notes, fields: read.fields, patch: r.patch,
                profile: status.profileName ?? null,
            },
        }, this.host.rng);
        if (read.changes.length || read.requests.length) this.ensureSnapshot();
        if (save) await this.host.saveChat();
        this.refresh();
        return { outcome: 'ok', stored: true };
    }

    /**
     * The utility call's input for the player's message at `userIdx` (U-1e, U-12a, U-12b, U-15): the state
     * as of that message, the messages to read since the last patch, and the prompt under the input cap.
     */
    async buildUtilityInput(userIdx, { skipReply = null, cap = this.utilitySettings().inputCap } = {}) {
        const chat = this.host.getChat();
        // The state as of this message: later replies (and a reply a swipe is rewriting) are left out.
        const upTo = skipReply !== null && skipReply <= userIdx ? skipReply : userIdx + 1;
        const base = rebuild({ ...this.rebuildArgs(), chat: chat.slice(0, upTo) });
        const enabled = this.enabledIds();
        const entries = chatToRead(chat, lastPatchedIndex(chat, userIdx), userIdx);
        // U-12a: the player's messages this call reads, so the lists show only the aliases they use.
        const ctx = { ...this.utilityCtx(base.state, userIdx), playerText: entries.filter(e => e.who === 'player').map(e => e.text).join('\n') };
        const fields = builtFields(this.registry, enabled);
        const lists = utilityLists(this.registry, enabled, ctx);
        const input = await buildInput({ fields, lists, entries, countTokens: (t) => this.host.countTokens(t), cap });
        return { input, entries, ctx, enabled };
    }

    /** What the utility call's lists and readers get, for the player's message at `userIdx`. */
    utilityCtx(state, userIdx) {
        const chat = this.host.getChat();
        const seen = lastSeenFinder(chat, userIdx);
        return {
            state, chat, ...this.castCtx(), setting: this.settingNow(), library: this.libraryNow(), rng: this.host.rng,
            at: userIdx, lastSeen: seen.names, lastSeenCharacter: seen.character,
        };
    }

    /**
     * U-19: make any change the utility call can make, from plain values with no utility model. `patch` is
     * written exactly as the utility call writes its JSON (REQUIREMENTS.md 5.2): any of the built fields
     * (requests, promotions, extras, space, region). It is checked now, the way the call's patch is, and
     * queued: the player's next message applies it, like a request from the panel.
     * @returns {Promise<{ ok: boolean, notes: Array<{ level, field, text }>, item?: object }>}
     */
    async queuePatch(patch) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, notes: [{ level: 'warn', field: null, text: 'A patch is one object of patch fields (REQUIREMENTS.md 5.2).' }] };
        const enabled = this.enabledIds();
        const built = new Map(builtFields(this.registry, enabled).map(f => [f.field, f]));
        if (Object.keys(patch).some(f => built.get(f)?.module === 'dice') && !this.chatCast?.cast) {
            return { ok: false, notes: [{ level: 'warn', field: null, text: this.chatCast?.refused ?? 'Choose a dice cast for this chat first.' }] };
        }
        const chat = this.host.getChat();
        const state = (this.last ?? this.refresh()).state;
        // A dry run with the state as it is now: refusals and notes are shown at once.
        const dry = readPatch(patch, { registry: this.registry, enabled, ctx: { ...this.utilityCtx(state, chat.length), rng: () => 0.5, byHand: true } });
        if (!dry.changes.length && !dry.requests.length) return { ok: false, notes: dry.notes };
        const item = { id: makeId('q', this.host.rng), module: 'core', what: 'patch', patch: structuredClone(patch) };
        const h = ensureHeader(this.host.getMeta());
        const chatId = this.host.getChatId();
        const items = h.queue.chatId === chatId ? h.queue.items : [];
        h.queue = { chatId, items: [...items, item] };
        await this.host.saveMeta();
        this.emit();
        return { ok: true, notes: dry.notes, item };
    }

    // ---- Prompt evals (U-17a, U-17b, U-17d) ------------------------------------------------------

    /** The prompt evals this release carries: id, what they cover, title. */
    evalList() {
        return EVALS.map(e => ({ id: e.id, covers: e.covers, title: e.title }));
    }

    /**
     * Send every prompt eval to the chosen utility profile RUNS_PER_EVAL times and score each reply alone
     * (U-17b): a run passes at 90%, and an eval passes when RUNS_TO_PASS of its runs pass (decided
     * 2026-12-19). Returns the results and a copyable report; the report shows each eval's count of passing
     * runs and, for every run below 90%, what it expected and what came back, for the builder to fix the
     * prompt (U-17d). Uses this chat's timeout and retries; changes nothing in the chat. Stop ends the run;
     * the evals finished so far are kept.
     * @param {{ ids?: string[], onProgress?: (runsDone: number, runsTotal: number, finished: object|null) => void }} o
     *   `finished`: the eval result when that run was an eval's last, else null
     */
    async runEvals({ ids = null, onProgress = null } = {}) {
        const status = this.utilityStatus();
        if (!status.on) return { ok: false, why: `The utility call is off: ${status.why}.`, results: [], report: '', rule: PASS_RULE };
        const settings = this.utilitySettings();
        const list = EVALS.filter(e => !ids || ids.includes(e.id));
        const report = (results) => evalReport(results, { version: this.host.versions?.().extension, profile: status.profileName });
        const results = [];
        const runsTotal = list.length * RUNS_PER_EVAL;
        let runsDone = 0;
        for (const e of list) {
            const runs = [];
            for (let n = 0; n < RUNS_PER_EVAL; n++) {
                const abort = new AbortController();
                this.utilityAbort = abort;
                let r;
                try {
                    r = await runUtilityCall({
                        send: (messages, { signal }) => this.host.callUtility(status.profileId, messages, { signal, maxTokens: UTILITY_REQUEST.maxTokens, temperature: UTILITY_REQUEST.temperature, reasoningEffort: UTILITY_REQUEST.reasoningEffort }),
                        messages: e.messages,
                        timeoutMs: settings.timeoutSec * 1000,
                        retries: settings.retries,
                        signal: abort.signal,
                    });
                } finally {
                    if (this.utilityAbort === abort) this.utilityAbort = null;
                }
                if (r.outcome === 'stopped') return { ok: false, why: 'Stopped.', passed: results.filter(x => x.pass).length, total: results.length, results, report: report(results), rule: PASS_RULE };
                const score = r.outcome === 'ok' || r.outcome === 'unreadable'
                    ? scoreReply(e.expected, r.text ?? JSON.stringify(r.patch ?? {}), { ownerBuilt: e.ownerBuilt ?? [], playerId: e.playerId ?? null })
                    : { score: 0, pass: false, matched: [], missed: [], extra: [] };
                runs.push({ reply: r.text ?? null, outcome: r.outcome, problems: r.problems, ms: r.ms, ...score });
                runsDone++;
                const finished = runs.length === RUNS_PER_EVAL ? evalResult(e, runs) : null;
                if (finished) results.push(finished);
                onProgress?.(runsDone, runsTotal, finished);
            }
        }
        return { ok: true, passed: results.filter(r => r.pass).length, total: results.length, results, report: report(results), rule: PASS_RULE };
    }

    /** Keep a call that stored nothing in this session's log (U-6). */
    logCall(r, userIdx, chatId = this.host.getChatId()) {
        this.callLog.push(utilityFailureLog(r, userIdx, { chatId }));
        if (this.callLog.length > 200) this.callLog.splice(0, this.callLog.length - 200);
    }

    /** A message was deleted: a reply that now goes somewhere first gets its space built (SP-6). */
    async onMessageDeleted() {
        this.refresh();
        await this.ensureSpaces();
    }

    /**
     * After MESSAGE_SWIPED. Swiping back to an existing swipe brings back its own space build; a new
     * swipe is being written, so nothing is built or saved for it until its reply arrives.
     */
    async onSwiped(mesId) {
        const chat = this.host.getChat();
        const msg = chat[mesId];
        const isNewSwipe = msg && Array.isArray(msg.swipes) && Number(msg.swipe_id) >= msg.swipes.length;
        this.refresh();
        if (!isNewSwipe) await this.ensureSpaces();
    }

    /** The narrator's reply has arrived: attach the pending roll set to it. */
    async onReplyReceived(mesId, type) {
        const chat = this.host.getChat();
        this.keepHudReadings();
        this.attachInjection(mesId, type);
        if (!this.pending) {
            this.refresh();
            await this.ensureSpaces();
            return false;
        }
        const msg = chat[mesId];
        if (!msg || !isReply(msg) || mesId !== this.pending.replyIdx || ['continue', 'first_message', 'command'].includes(type)) {
            this.refresh();
            await this.ensureSpaces();
            return false;
        }
        setRollSet(msg, this.pending.rollSet);
        this.pending = null;
        this.refresh();
        this.buildMissingSpaces();
        await this.host.saveChat();
        this.refresh();
        return true;
    }

    /** Generation finished (or stopped). Attach the roll set if a reply arrived without an event. */
    async onGenerationEnded() {
        const chat = this.host.getChat();
        const pi = this.pendingInjection;
        if (pi) {
            const m = chat[pi.replyIdx];
            const came = pi.type === 'swipe' ? (m && (m.swipes?.length ?? 0) > (pi.swipeCount ?? Infinity)) : (chat.length > pi.chatLength);
            if (came && m && isReply(m) && !getInjectionRecord(m) && this.attachInjection(pi.replyIdx, pi.type) && !this.pending) {
                await this.host.saveChat();
                this.refresh();
            }
        }
        const p = this.pending;
        if (!p) return false;
        const msg = chat[p.replyIdx];
        const arrived = p.type === 'swipe'
            ? (msg && (msg.swipes?.length ?? 0) > (p.swipeCount ?? Infinity))
            : (chat.length > p.chatLength);
        if (arrived && msg && isReply(msg) && !getRollSet(msg)) {
            setRollSet(msg, p.rollSet);
            this.keepHudReadings();
            this.pending = null;
            this.refresh();
            this.buildMissingSpaces();
            await this.host.saveChat();
            this.refresh();
            return true;
        }
        return false;
    }

    onChatChanged() {
        this.stopUtility();
        this.pending = null;
        this.pendingInjection = null;
        this.chatCast = null;
        this.chatSetting = null;
        this.library = { settingId: null, file: null, spaces: {}, problems: [], loaded: false, readOnly: false };
        this.profileDiffs = { chatId: null, items: [] };
        this.keepHudReadings();
        this.refresh();
    }

    /** Load the current chat's cast (or its card's default), then rebuild. Call after a chat change. */
    async loadChatCast() {
        this.chatCastFor = this.host.getChatId();
        await this.loadChatSetting({ refresh: false });
        if (!this.casts) {
            this.chatCast = null;
            await this.loadLibrary();
            this.refresh();
            await this.ensureSpaces();
            return null;
        }
        const header = getHeader(this.host.getMeta());
        let ref = header.cast;
        let fromCard = false;
        if (!ref) {
            const id = this.host.getCardCast?.() ?? null;
            if (id && this.casts.get(id)) {
                ref = { id, hash: null };
                fromCard = true;
            }
        }
        if (!ref) {
            this.chatCast = null;
            await this.loadLibrary();
            this.refresh();
            await this.ensureSpaces();
            return null;
        }
        const r = await this.casts.load(ref.id, ref.hash);
        this.chatCast = r.ok
            ? { id: ref.id, hash: r.hash, cast: r.cast, name: r.cast.name, edition: r.cast.edition, updated: Boolean(r.updated), fromCard, refused: null, problems: r.problems }
            : { id: ref.id, hash: null, cast: null, name: ref.id, edition: '', updated: false, fromCard, refused: r.refused, problems: r.problems ?? [] };
        // A new chat whose card has a default cast starts with it.
        if (fromCard && r.ok && lastUserIndex(this.host.getChat()) === -1) {
            await this.chooseCast(ref.id, { quiet: true });
            return this.chatCast;
        }
        await this.loadLibrary();
        this.refresh();
        await this.ensureSpaces();
        return this.chatCast;
    }

    // ---- Hand actions (panel) -------------------------------------------------------------

    async handChanges(changes) {
        const chat = this.host.getChat();
        const meta = this.host.getMeta();
        const where = addHandChanges(chat, meta, changes, this.host.rng);
        if (where.where === 'header') await this.host.saveMeta();
        else await this.host.saveChat();
        await this.inject();
        return where;
    }

    /**
     * One edit from the panel. If it is refused, it is not kept: a refused edit stays refused,
     * even if this chat's rules change later. Returns { ok, reason, entry }.
     */
    async handEdit(change) {
        const res = await this.handChanges([change]);
        const id = res?.ids?.[0];
        const entry = this.last?.log.find(e => e.kind === 'change' && e.changeId === id) ?? null;
        if (entry?.status === 'rejected') {
            await this.removeHandChange(id);
            return { ok: false, reason: entry.reason, entry };
        }
        return { ok: Boolean(entry), reason: entry ? null : 'The change could not be checked.', entry };
    }

    async undo(changeId) {
        return this.handChanges([{ module: 'core', type: 'revert', data: { target: changeId } }]);
    }

    /** Take back an undo (or any hand change) by removing it. */
    async removeHandChange(changeId) {
        const ok = removeHandChange(this.host.getChat(), this.host.getMeta(), changeId);
        if (ok) {
            await this.host.saveChat();
            await this.host.saveMeta();
            await this.inject();
        }
        return ok;
    }

    /**
     * Load a profiles file (pasted, or a file): [story-engine npc] character profiles, [story-engine space]
     * space profiles and [story-engine item] item profiles, with an optional [story-engine profiles]
     * header (REQUIREMENTS.md F-4a to F-4c, F-24). A dice cast never holds characters.
     *
     * One hand change on your latest message: new characters join, and the file's header, spaces and
     * items are kept for this chat. A character already in the chat from this file (matched by profile
     * id, following the header's "renamed from") is not changed: its differences are listed in
     * `diffs`, and you pick "update this chat" (applyProfileUpdate) or "keep" (keepProfile) for each.
     * With a dice cast in this chat, each new character joins with its own copy of the cast's body
     * settings for its values, like a rolled character.
     * @returns {Promise<{ ok, added, unchanged, diffs, spaces, items, problems, notes, file }>}
     */
    async loadProfiles(text) {
        if (this.chatCastFor !== this.host.getChatId()) await this.loadChatCast();
        const file = readProfilesFile(text);
        const setting = this.settingNow();
        const cc = this.chatCast;
        const problems = [...file.problems, ...checkProfilesAgainst(file, setting, cc?.cast ?? null)];
        const notes = [];
        const usable = list => list.filter(e => e.usable && e.id);
        const chars = usable(file.characters);
        const spaces = usable(file.spaces);
        const items = usable(file.items);
        const fileInfo = { id: file.header?.id ?? null, name: file.header?.name ?? '', edition: file.header?.edition ?? '' };
        if (!chars.length && !spaces.length && !items.length) {
            return { ok: false, added: 0, unchanged: 0, diffs: [], spaces: 0, items: 0, problems, notes, file: fileInfo };
        }
        const key = profilesFileKey(file.header);
        const state = this.refresh({ withPending: false }).state;
        const known = Object.values(state.roster.characters);
        const renamedFrom = file.header?.renamedFrom ?? {};   // old id -> new id
        const changes = [];
        const diffs = [];
        const added = [];
        let unchanged = 0;
        const taken = new Set(known.map(c => c.name.toLowerCase()));
        for (const e of chars) {
            const match = known.find(c => c.madeFrom === 'hand-written' && [e.id].includes(renamedFrom[characterProfileId(c)] ?? characterProfileId(c)));
            if (match) {
                if (match.profileFile && match.profileFile !== key && key !== NO_HEADER && match.profileFile !== NO_HEADER) {
                    notes.push({ level: 'warn', text: `${e.data.name} is already in this chat from the profiles file "${match.profileFile}"; skipped.` });
                    continue;
                }
                const rules = this.last.rulesFor?.(match.id) ?? this.last.rules;
                const rows = profileDiff(match, e.data, f => { const r = fieldRule(rules, f); return r.kind === 'changeable' ? 'changeable' : (r.event ? 'event' : 'fixed'); });
                const renamed = characterProfileId(match) !== e.id ? characterProfileId(match) : null;
                if (renamed) rows.unshift({ what: 'profile id', chat: renamed, file: e.id, kept: false, reason: 'renamed in this edition' });
                if (rows.length) diffs.push({ char: match.id, name: match.name, profileId: e.id, fileKey: key, rows, data: e.data });
                else unchanged++;
                continue;
            }
            if (taken.has(e.data.name.toLowerCase())) {
                notes.push({ level: 'warn', text: `${e.data.name} is already in this chat (not from a profiles file); skipped.` });
                continue;
            }
            taken.add(e.data.name.toLowerCase());
            const c = { module: 'roster', type: 'character.create', data: {
                id: makeId('c', this.host.rng),
                name: e.data.name,
                aliases: e.data.aliases,
                madeFrom: 'hand-written',
                origin: { how: 'hand-written' },
                src: 'authored',
                fields: profileFields(e.data),
                profileId: e.id,
                profileFile: key,
                ...(Object.keys(e.data.profile ?? {}).length ? { profile: e.data.profile } : {}),
            } };
            if (cc?.cast && !cc.fromCard) {
                this.ensureSnapshot();
                c.data.castRef = { cast: cc.cast.id, name: cc.cast.name, kind: null, edition: cc.cast.edition || null, hash: cc.hash };
                c.data.basis = basisForValues(cc.cast, null, c.data.fields ?? {});
            }
            changes.push(c);
            added.push(e.data.name);
        }
        changes.unshift({ module: 'files', type: 'profiles.loaded', data: {
            file: { ...fileInfo, renamedFrom, removed: file.header?.removed ?? [] },
            characters: chars.map(e => e.id),
            spaces: spaces.map(e => ({ ...e.data, id: e.id })),
            items: items.map(e => ({ ...e.data, id: e.id })),
        } });
        await this.handChanges(changes);
        this.profileDiffs = { chatId: this.host.getChatId(), items: diffs };
        // Its space profiles go into the setting's library (SP-14c), filled from their space kinds.
        const lib = spaces.length ? await this.addSpacesToLibrary(spaces, file.characters, fileInfo) : { added: [], kept: [], problems: [] };
        for (const p of lib.problems) notes.push({ level: 'warn', text: p });
        if (lib.added.length || lib.kept.length) await this.ensureSpaces();
        this.emit();
        return { ok: true, added: added.length, addedNames: added, unchanged, diffs, spaces: spaces.length, items: items.length, librarySpaces: lib.added.length + lib.kept.length, library: this.library.file, problems, notes, file: fileInfo };
    }

    /** Old name, kept for the test harness: load a characters file. Returns { added, notes }. */
    async loadNpcs(text) {
        const r = await this.loadProfiles(text);
        const notes = [...r.notes, ...r.problems.filter(p => p.level !== 'info').map(p => ({ level: p.level, text: `${p.where}: ${p.text}` }))];
        if (!r.ok && !r.problems.length) notes.push({ level: 'error', text: 'No [story-engine npc] blocks found.' });
        if (r.ok && !r.added && !r.diffs.length && r.unchanged) for (const d of [r.unchanged]) notes.push({ level: 'warn', text: `${d} character${d === 1 ? ' is' : 's are'} already in this chat; skipped.` });
        return { added: r.added, notes, diffs: r.diffs };
    }

    /** Characters waiting for "update this chat" or "keep" after a profiles file was loaded again. */
    pendingProfileDiffs() {
        return this.profileDiffs.chatId === this.host.getChatId() ? this.profileDiffs.items : [];
    }

    /** "Update this chat" (F-24d): the character takes the profile's values, as one hand change. */
    async applyProfileUpdate(charId) {
        const d = this.pendingProfileDiffs().find(x => x.char === charId);
        if (!d) return { ok: false, reason: 'There is no waiting update for that character.' };
        const c = this.last?.state.roster.characters[charId];
        if (!c) return { ok: false, reason: 'That character is no longer in this chat.' };
        const fileFields = profileFields(d.data);
        const set = {};
        for (const [k, f] of Object.entries(fileFields)) if (JSON.stringify(c.fields[k]?.value) !== JSON.stringify(f.value) || c.fields[k]?.src !== 'authored') set[k] = f;
        const remove = Object.keys(c.fields).filter(k => c.fields[k].src === 'authored' && !fileFields[k]);
        // The profile keys are sent only when they differ, so the log names only what changed.
        const profile = d.data.profile ?? {};
        const profileChanged = JSON.stringify(profile) !== JSON.stringify(c.profile ?? {});
        const res = await this.handEdit({ module: 'roster', type: 'character.profileUpdate', data: {
            char: charId, set, remove, name: d.data.name, aliases: d.data.aliases ?? [], ...(profileChanged ? { profile } : {}), profileId: d.profileId, profileFile: d.fileKey,
        } });
        this.profileDiffs.items = this.profileDiffs.items.filter(x => x.char !== charId);
        this.emit();
        return res;
    }

    /** "Keep" (F-24d): the character stays as it is in this chat. Nothing is recorded. */
    keepProfile(charId) {
        const before = this.profileDiffs.items.length;
        this.profileDiffs.items = this.profileDiffs.items.filter(x => x.char !== charId);
        this.emit();
        return before !== this.profileDiffs.items.length;
    }

    async setModuleEnabled(id, on) {
        const h = ensureHeader(this.host.getMeta());
        h.settings.modules[id] = Boolean(on);
        await this.host.saveMeta();
        await this.inject();
    }

    /** This chat's Story Engine settings (modules on/off, field rules), read only. */
    chatSettings() {
        return getHeader(this.host.getMeta()).settings;
    }

    async setFieldRules(rules) {
        const h = ensureHeader(this.host.getMeta());
        h.settings.fieldRules = rules;
        await this.host.saveMeta();
        await this.inject();
    }

    // ---- Setting files (v0.4.0) --------------------------------------------------------------

    /** The setting this chat uses: its setting file, or the built-in default setting (F-9). */
    settingNow() {
        return this.chatSetting?.setting ?? builtInSetting();
    }

    /** Load the current chat's setting file (or its card's default), like loadChatCast. */
    async loadChatSetting({ refresh = true } = {}) {
        this.chatSettingFor = this.host.getChatId();
        if (!this.settingFiles) {
            this.chatSetting = null;
            return null;
        }
        const header = getHeader(this.host.getMeta());
        let ref = header.setting?.none ? null : header.setting;
        let fromCard = false;
        if (!ref && !header.setting?.none) {
            const id = this.host.getCardSetting?.() ?? null;
            if (id && this.settingFiles.get(id)) {
                ref = { id, hash: null };
                fromCard = true;
            }
        }
        if (!ref) {
            this.chatSetting = null;
            if (refresh) this.refresh();
            return null;
        }
        const r = await this.settingFiles.load(ref.id, ref.hash);
        this.chatSetting = r.ok
            ? { id: ref.id, hash: r.hash, setting: r.setting, name: r.setting.name, edition: r.setting.edition, updated: Boolean(r.updated), fromCard, refused: null, problems: r.problems }
            : { id: ref.id, hash: null, setting: null, name: ref.id, edition: '', updated: false, fromCard, refused: r.refused, problems: r.problems ?? [] };
        if (fromCard && r.ok && lastUserIndex(this.host.getChat()) === -1) {
            const h = ensureHeader(this.host.getMeta());
            h.setting = { id: ref.id, hash: r.hash };
            await this.host.saveMeta();
        }
        if (refresh) this.refresh();
        return this.chatSetting;
    }

    /**
     * Install a setting file. Errors refuse it; warnings don't. Installing a new edition of an
     * installed setting file also compares the two editions (F-24e).
     * @returns {Promise<{ ok, id?, name?, hash?, problems, refused?, replaced?, comparison? }>}
     */
    async importSetting(text) {
        if (!this.settingFiles) return { ok: false, refused: 'Setting files can\'t be stored here.', problems: [] };
        let prev = null;
        try {
            const raw = JSON.parse(text);
            if (raw && typeof raw.id === 'string' && this.settingFiles.get(raw.id)) prev = await this.settingFiles.load(raw.id);
        } catch { /* the import reports it */ }
        const r = await this.settingFiles.import(text);
        if (r.ok && prev?.ok && r.replaced) {
            const now = await this.settingFiles.load(r.id);
            if (now.ok) r.comparison = compareSettings(prev.setting, now.setting);
        }
        if (r.ok && this.chatSetting?.id === r.id) {
            await this.loadChatSetting();
            await this.ensureSpaces();
        } else this.emit();
        return r;
    }

    async removeSetting(id) {
        const ok = await this.settingFiles?.remove(id);
        if (this.chatSetting?.id === id) {
            await this.loadChatSetting();
            await this.loadLibrary();
            this.refresh();
            await this.ensureSpaces();
        } else this.emit();
        return ok;
    }

    /**
     * Use a setting file in this chat (null: no setting file, the built-in default setting), and make
     * it the card's default for new chats.
     */
    async chooseSetting(id) {
        const h = ensureHeader(this.host.getMeta());
        if (!id) {
            h.setting = { none: true };
            this.chatSetting = null;
            this.chatSettingFor = this.host.getChatId();
            await this.host.setCardSetting?.(null);
            await this.host.saveMeta();
            await this.loadLibrary();
            await this.inject();
            await this.ensureSpaces();
            return { ok: true };
        }
        const r = await this.settingFiles?.load(id, null);
        if (!r?.ok) return { ok: false, refused: r?.refused ?? 'No setting file store.' };
        this.chatSetting = { id, hash: r.hash, setting: r.setting, name: r.setting.name, edition: r.setting.edition, updated: false, fromCard: false, refused: null, problems: r.problems };
        this.chatSettingFor = this.host.getChatId();
        h.setting = { id, hash: r.hash };
        await this.host.setCardSetting?.(id);
        await this.host.saveMeta();
        await this.loadLibrary();
        await this.inject();
        await this.ensureSpaces();
        return { ok: true };
    }

    /** Which files this chat has loaded, and which features work with them (F-9). */
    features() {
        const state = this.last?.state ?? this.refresh().state;
        const cast = this.chatCast?.cast ?? null;
        const setting = this.chatSetting?.setting ?? null;
        const profiles = Object.keys(state.files?.profiles ?? {}).length > 0
            || Object.values(state.roster.characters).some(c => c.madeFrom === 'hand-written');
        const bodyPlans = Object.keys(cast?.bodyPlans ?? {}).length + Object.keys(setting?.bodyPlans ?? {}).length > 0;
        return { files: { cast: Boolean(cast), setting: Boolean(setting), profiles }, features: featureStatus({ cast: Boolean(cast), setting: Boolean(setting), profiles, bodyPlans }) };
    }

    // ---- Casts (Phase 2) ---------------------------------------------------------------------

    /** What modules get about the chat's cast. */
    castCtx() {
        const header = getHeader(this.host.getMeta());
        return { cast: this.chatCast?.cast ?? null, castHash: this.chatCast?.hash ?? null, snapshots: header.snapshots, setting: this.chatSetting?.setting ?? null };
    }

    /** Keep this cast version's rules and body plans in the chat (once per version). */
    ensureSnapshot() {
        const cc = this.chatCast;
        if (!cc?.cast || !cc.hash) return false;
        const h = ensureHeader(this.host.getMeta());
        if (!h.snapshots[cc.hash]) h.snapshots[cc.hash] = castSnapshot(cc.cast, cc.hash);
        if (!h.cast || h.cast.id !== cc.id || h.cast.hash !== cc.hash) h.cast = { id: cc.id, hash: cc.hash };
        return true;
    }

    /** The panel's queued requests for this chat. */
    queued() {
        return getQueue(this.host.getMeta(), this.host.getChatId());
    }

    /** Install a cast file. Returns the import result (problems in plain English). */
    async importCast(text) {
        if (!this.casts) return { ok: false, refused: 'Casts can\'t be stored here.', problems: [] };
        const r = await this.casts.import(text);
        if (r.ok && this.chatCast?.id === r.id) await this.loadChatCast();
        else this.emit();
        return r;
    }

    async removeCast(id) {
        const ok = await this.casts?.remove(id);
        if (this.chatCast?.id === id) await this.loadChatCast();
        else this.emit();
        return ok;
    }

    /**
     * Use a cast in this chat, and make it the card's default for new chats. A cast is a generator:
     * choosing one adds no characters (hand-written characters come from a characters file).
     */
    async chooseCast(id, { quiet = false } = {}) {
        const r = await this.casts?.load(id, null);
        if (!r?.ok) return { ok: false, refused: r?.refused ?? 'No cast store.' };
        this.chatCast = { id, hash: r.hash, cast: r.cast, name: r.cast.name, edition: r.cast.edition, updated: false, fromCard: false, refused: null, problems: r.problems };
        this.chatCastFor = this.host.getChatId();
        this.ensureSnapshot();
        await this.host.setCardCast?.(id);
        await this.host.saveMeta();
        await this.loadLibrary();
        await this.inject();
        await this.ensureSpaces();
        void quiet;
        return { ok: true };
    }

    /**
     * Queue a request for characters (or a promotion); the next send brings them in.
     * @param {object} req  { kind, count, group, specifics, bounds, words } or { promote: charId, specifics, bounds }
     */
    async queueRequest(req) {
        const checker = this.registry.get('dice')?.checkRequest;
        if (!checker) return { ok: false, problems: ['The dice module isn\'t installed.'] };
        const cast = this.chatCast?.cast;
        if (!cast) return { ok: false, problems: [this.chatCast?.refused ?? 'Choose a cast for this chat first.'] };
        const promoteChar = req.promote ? this.last?.state.roster.characters[req.promote] : null;
        if (req.promote && !promoteChar) return { ok: false, problems: ['That character is no longer in this chat.'] };
        const kindGuess = req.kind ?? promoteChar?.castRef?.kind ?? null;
        const chk = checker(cast, { ...req, kind: kindGuess, count: req.promote ? 1 : req.count });
        if (!chk.ok) return { ok: false, problems: chk.problems };
        const item = req.promote
            ? { id: makeId('q', this.host.rng), module: 'dice', what: 'promote', char: req.promote, name: promoteChar.name, kind: chk.request.kind, specifics: chk.request.specifics, bounds: chk.request.bounds }
            : { id: makeId('q', this.host.rng), module: 'dice', what: 'new', ...chk.request };
        const h = ensureHeader(this.host.getMeta());
        const chatId = this.host.getChatId();
        const items = h.queue.chatId === chatId ? h.queue.items : [];
        h.queue = { chatId, items: [...items, item] };
        await this.host.saveMeta();
        this.emit();
        return { ok: true, item };
    }

    async removeQueued(itemId) {
        const h = ensureHeader(this.host.getMeta());
        h.queue = { chatId: this.host.getChatId(), items: this.queued().filter(q => q.id !== itemId) };
        await this.host.saveMeta();
        this.emit();
    }

    /**
     * Re-roll a character now from the current cast, keeping what you and the story set. Recorded
     * as one hand change on your latest message (undo removes it).
     */
    async reroll(charId) {
        const rollFor = this.registry.get('dice')?.rollFor;
        if (!rollFor) return { ok: false, reason: 'The dice module isn\'t installed.' };
        const cast = this.chatCast?.cast;
        const c = this.last?.state.roster.characters[charId];
        if (!cast || !c) return { ok: false, reason: cast ? 'That character is no longer in this chat.' : 'Choose a cast for this chat first.' };
        const kind = c.castRef?.kind && cast.kinds[c.castRef.kind] ? c.castRef.kind : null;
        if (!kind) return { ok: false, reason: `${c.name} wasn't rolled from a kind in ${cast.name}, so there is nothing to re-roll.` };
        this.ensureSnapshot();
        const res = rollFor({ state: this.last.state, rng: this.host.rng, registry: this.registry, ...this.castCtx() }, c, kind, {});
        const keep = new Set(res.changes.filter(x => x.type === 'field.set' || x.type === 'field.add').map(x => x.data.field));
        const steps = [];
        for (const [k, f] of Object.entries(c.fields)) {
            if (keep.has(k)) continue;
            if (f.src === 'roll' || f.parts?.some(p => p.src === 'roll')) steps.push({ type: 'field.clear', data: { char: charId, field: k } });
        }
        steps.push(...res.changes.filter(x => x.module === 'roster').map(x => ({ type: x.type, data: x.data })));
        // One change, so one undo in the log brings the old roll back.
        await this.handChanges([{ module: 'roster', type: 'character.reroll', data: { char: charId, steps } }]);
        return { ok: true, count: steps.length };
    }

    /** Move a character to the chat's current cast version (rules and body settings); values stay. */
    async updateToCurrentCast(charId) {
        const cc = this.chatCast;
        const c = this.last?.state.roster.characters[charId];
        if (!cc?.cast || !c) return { ok: false, reason: cc?.cast ? 'That character is no longer in this chat.' : 'Choose a cast for this chat first.' };
        this.ensureSnapshot();
        const basis = basisForValues(cc.cast, c.castRef?.kind ?? null, c.fields);
        const castRef = { cast: cc.cast.id, name: cc.cast.name, kind: c.castRef?.kind ?? null, edition: cc.cast.edition || null, hash: cc.hash };
        await this.handChanges([{ module: 'roster', type: 'character.rebase', data: { char: charId, castRef, basis, update: true } }]);
        return { ok: true };
    }

    /** One character's own rule for a trait (null: follow the cast again). The chat's rule still wins. */
    async setCharacterRule(charId, field, rule) {
        return this.handEdit({ module: 'roster', type: 'character.rules', data: { char: charId, field, rule } });
    }

    /**
     * "Try a roll": roll a request a few times with throwaway dice and save nothing.
     * @returns {{ ok: boolean, problems?: string[], results?: Array<{ name, basics, details, notes }> }}
     */
    tryRoll(req, n = 5) {
        const cast = this.chatCast?.cast;
        const dice = this.registry.get('dice');
        if (!cast || !dice) return { ok: false, problems: [this.chatCast?.refused ?? 'Choose a cast for this chat first.'] };
        const chk = dice.checkRequest(cast, { ...req, count: 1 });
        if (!chk.ok) return { ok: false, problems: chk.problems };
        const results = [];
        const measure = (plan, fields) => this.registry.measure(plan, fields);
        for (let i = 0; i < n; i++) {
            const fixed = {};
            for (const [k, v] of Object.entries(chk.request.specifics)) fixed[k] = { value: v, src: 'you' };
            const r = rollCharacter(cast, chk.request.kind, { rng: Math.random, fixed, bounds: chk.request.bounds, derive: measure });
            const fields = {};
            for (const [k, v] of Object.entries(fixed)) fields[k] = { ...v };
            for (const [k, v] of Object.entries(r.values)) fields[k] = { ...v, src: 'roll' };
            for (const [k, v] of Object.entries(r.appended)) fields[k] = { value: [].concat(fields[k]?.value ?? [], v.value), src: 'you' };
            const name = String(fields.name?.value ?? 'Unnamed');
            delete fields.name;
            const ch = { id: 'preview', name, castRef: { kind: chk.request.kind }, basis: r.basis, fields };
            const bp = cast.bodyPlans[String(fields.body_plan?.value ?? '')];
            const body = bp ? measure(effectivePlan(plainPlan(bp), r.basis), fields) : null;
            const lines = dice.arrivalLines(dice.arrivalSheet(cast, ch, body)).map(l => renderCleaned(l));
            results.push({ name, basics: lines[0] ?? null, details: lines[1] ?? null, body, notes: r.notes });
        }
        return { ok: true, results };
    }

    /** Body measurements and other worked-out values for one character (never stored). */
    deriveFor(charId) {
        const c = this.last?.state.roster.characters[charId];
        if (!c) return {};
        const { cast, snapshots, setting } = this.castCtx();
        return this.registry.derive(c, { cast, snapshots, setting });
    }

    // ---- Spaces and the library (v0.4.1) ---------------------------------------------------

    /** The setting id the library belongs to (SP-14a). */
    currentLibraryId() {
        return librarySettingId({ settingId: this.chatSetting?.setting?.id ?? null, castId: this.chatCast?.cast?.id ?? null, chatId: this.host.getChatId() });
    }

    /** Library spaces for rebuild: only once the right setting's library is loaded. */
    libraryNow() {
        return this.library.loaded && this.library.settingId === this.currentLibraryId() ? this.library.spaces : {};
    }

    /** Read the setting's library file (SP-14b). A missing file is an empty library. */
    async loadLibrary() {
        const settingId = this.currentLibraryId();
        const file = libraryFileName(settingId);
        let text = null;
        let problems = [];
        try {
            text = await this.libraryIO.read(file);
        } catch (e) {
            problems = [`The library file ${file} couldn't be read (${e.message ?? e}); this chat sees no library spaces until it can.`];
        }
        const r = parseLibrary(text, settingId);
        this.library = { settingId, file, spaces: r.spaces, problems: [...problems, ...r.problems], loaded: true, readOnly: !r.ok || problems.length > 0 };
        return this.library;
    }

    async writeLibrary() {
        if (this.library.readOnly) throw new Error(this.library.problems.join(' ') || 'The library file can\'t be written.');
        await this.libraryIO.write(this.library.file, serializeLibrary(this.library.settingId, this.library.spaces));
    }

    /**
     * Add a profiles file's space profiles to the library (SP-14c), replacing spaces with the same id.
     * A space whose profile is unchanged since it was last added keeps its numbers.
     */
    async addSpacesToLibrary(entries, fileCharacters = [], fileInfo = {}) {
        if (!this.library.loaded || this.library.settingId !== this.currentLibraryId()) await this.loadLibrary();
        const setting = this.settingNow();
        const state = this.last?.state ?? this.refresh().state;
        const chars = Object.values(state.roster.characters);
        const ownerWeightOf = (owner) => {
            if (!owner) return null;
            const key = String(owner).toLowerCase();
            const fromFile = fileCharacters.find(e => e.usable && (e.id === owner || e.data?.name?.toLowerCase() === key));
            const c = fromFile
                ? { fields: profileFields(fromFile.data), profile: fromFile.data.profile }
                : chars.find(x => x.id === owner || characterProfileId(x) === owner || x.name.toLowerCase() === key);
            return c ? characterCoreInputs(c, { setting }).inputs.weight?.value ?? null : null;
        };
        const added = [];
        const kept = [];
        const problems = [];
        for (const e of entries) {
            const source = { file: fileInfo.id ?? null, edition: fileInfo.edition ?? '', print: fingerprint(JSON.stringify(e.data)) };
            const old = this.library.spaces[e.id];
            if (old?.source?.print === source.print && old?.source?.setting === setting.id) { kept.push(e.id); continue; }
            const r = fillSpaceProfile({ ...e.data, id: e.id }, setting, this.host.rng, ownerWeightOf);
            if (!r.ok) { problems.push(`Space ${e.data.name ?? e.id} not added to the library: ${r.reason}`); continue; }
            this.library.spaces[e.id] = { ...r.space, source: { ...source, setting: setting.id } };
            added.push(e.id);
        }
        if (added.length) {
            try {
                await this.writeLibrary();
            } catch (err) {
                problems.push(`The library file ${this.library.file} couldn't be saved: ${err.message ?? err}`);
            }
        }
        this.refresh();
        return { added, kept, problems };
    }

    /**
     * Roll and store the numbers of improvised spaces that need them (SP-3, SP-6): per swipe, on the
     * reply that first went there. Doesn't save. Returns whether anything was built.
     */
    buildMissingSpaces({ skipIndex = null } = {}) {
        const r = this.refresh({ withPending: false });
        const need = (r.state.setting?.needsBuild ?? []).filter(n => n.at !== skipIndex);
        if (!need.length) return false;
        const chat = this.host.getChat();
        const setting = this.settingNow();
        let built = 0;
        for (const n of need) {
            const msg = chat[n.at];
            const kind = setting.spaceKinds[n.spaceKind];
            if (!msg || !isReply(msg) || !kind) continue;
            const b = buildFromKind({ kind, setting, builtFor: n.builtFor, ownerWeight: n.ownerWeight, rng: this.host.rng });
            if (!b.ok) continue;
            setSpaceBuild(msg, { v: SPACE_RECORD_VERSION, key: n.key, swipe: Number(msg.swipe_id ?? 0), spaceKind: n.spaceKind, builtFor: n.builtFor, ownerId: n.ownerId ?? null, pick: n.pick ?? null, space: b.space });
            built++;
        }
        if (built) this.refresh();
        return built > 0;
    }

    /** buildMissingSpaces, then save the chat. */
    async ensureSpaces({ skipIndex = null } = {}) {
        if (!this.buildMissingSpaces({ skipIndex })) return false;
        await this.host.saveChat();
        this.refresh();
        return true;
    }

    /** What the panel shows about one space: core inputs, core outputs, accommodations, open fields. */
    describeSpace(space) {
        if (!space) return null;
        const setting = this.settingNow();
        const c = space.core ?? {};
        const n = x => (x === null || x === undefined ? null : Number(x).toLocaleString('en-US', { maximumFractionDigits: 1 }));
        const box = list => list.map(o => `${o.name} ${[o.length, o.width, o.height].filter(v => v !== undefined).map(v => `${n(v)} ft`).join(' x ')}`).join('; ');
        const how = k => space.how?.[k] ?? 'given';
        const lines = [];
        const put = (label, value, k = label) => lines.push({ label, value, how: how(k) });
        if (space.outdoor) put('walls and ceiling', 'none: outdoors', 'ceiling height');
        if (c.floorLength) put('floor length', `${n(c.floorLength)} ft`);
        if (c.floorWidth) put('floor width', `${n(c.floorWidth)} ft`);
        if (c.ceilingHeight) put('ceiling height', `${n(c.ceilingHeight)} ft`);
        put('openings', c.openings?.length ? box(c.openings) : 'none');
        put('surfaces', (c.surfaces ?? []).map(x => `${x.name} holds ${n(x.loadLimit)} lb, ${x.absorbent ? 'absorbent' : 'non-absorbent'}`).join('; ') || 'none');
        put('ventilation', c.ventilation ?? 'normal');
        put('light', c.light ?? 'normal');
        put('sightline blockers', c.sightlineBlockers?.length ? box(c.sightlineBlockers) : 'none');
        put('fixed objects', c.fixedObjects?.length ? box(c.fixedObjects) : 'none');
        put('accommodations', c.accommodations?.length ? c.accommodations.map(id => setting.rules.accommodations[id]?.name ?? id).join(', ') : 'none');
        put('status', c.status ?? 'intact');
        const sizeName = space.builtFor === 'owner' ? `its owner (${n(space.builtForWeight)} lb)` : `${setting.rules.sizeClasses[space.builtFor]?.name ?? space.builtFor} (${n(space.builtForWeight)} lb)`;
        lines.push({ label: 'built for', value: sizeName, how: space.scale ? 'given' : how('built-for size class') });
        lines.push({ label: 'region', value: setting.regions[space.region]?.name ?? space.region ?? 'none', how: 'given' });
        const out = spaceOutputs(space);
        const eff = effectiveSpace(space, setting);
        return {
            id: space.id,
            name: space.name,
            made: space.made,
            spaceKind: space.spaceKind ? { id: space.spaceKind, name: setting.spaceKinds[space.spaceKind]?.name ?? space.spaceKind } : null,
            outdoor: Boolean(space.outdoor),
            inputs: lines,
            outputs: { floorArea: out.floorArea, volume: out.volume, text: space.outdoor ? 'outdoors: no floor area or volume' : `floor area ${n(out.floorArea)} sq ft${out.volume ? `, volume ${n(out.volume)} cu ft` : ''}` },
            accommodations: eff.applied.map(a => a.text),
            accommodationNotes: eff.notes,
            scale: space.scale && Math.abs(space.scale.ratio - 1) > 1e-9
                ? `built at ${n(space.scale.ratio)} times the space kind's reference weight (${n(space.scale.reference)} lb): lengths x${space.scale.lengths.toFixed(2)}, load limits x${n(space.scale.loads)}`
                : null,
            derived: space.derived ?? [],
            open: Object.entries(space.open ?? {}).map(([k, v]) => ({ field: k.replace(/_/g, ' '), value: v, how: space.openHow?.[k] ?? 'given' })),
            // SP-15a: this chat's changes to the space, oldest first.
            changed: (space.changed ?? []).map(c => ({ ...c, text: `${c.field}: ${c.value}${c.byHand ? ' (yours)' : ''}, message #${c.at}${c.cause ? `: ${c.cause}` : ''}` })),
        };
    }

    /** The scene's space now (SP-3 to SP-5, SP-9): for the panel or any front end. */
    spaceNow() {
        const r = this.last ?? this.refresh();
        const cur = r.state.setting?.current ?? { status: 'none' };
        const setting = this.settingNow();
        const imp = cur.ref?.type === 'improvised' ? r.state.setting.improvised[cur.ref.key] : null;
        return {
            status: cur.status,
            at: cur.at,
            carried: Boolean(cur.carried),
            location: cur.location,
            how: cur.how,
            ref: cur.ref,
            key: cur.ref?.type === 'improvised' ? cur.ref.key : cur.key ?? null,
            name: cur.space?.name ?? cur.name ?? imp?.name ?? null,
            region: cur.region ? { id: cur.region, name: setting.regions[cur.region]?.name ?? cur.region, how: cur.regionHow } : null,
            space: this.describeSpace(cur.space),
            canPick: cur.status === 'waiting' || cur.ref?.type === 'improvised',
            canSave: cur.ref?.type === 'improvised' && Boolean(cur.space),
            // SP-15e: a library space this chat changed can replace its library copy, only when you click.
            canSaveChanges: cur.ref?.type === 'library' && Boolean(cur.space?.changed?.length),
            pick: imp?.pick ? { spaceKind: imp.spaceKind, builtFor: imp.builtFor, ownerId: imp.ownerId } : null,
        };
    }

    /** Space kinds of this chat's setting, for a pick. */
    spaceKindList() {
        return Object.values(this.settingNow().spaceKinds).map(k => ({ id: k.id, name: k.name, defaultSizeClass: k.defaultSizeClass, outdoor: Boolean(k.outdoor), matchWords: [...k.matchWords] }));
    }

    /** Size classes of this chat's setting. */
    sizeClassList() {
        return Object.values(this.settingNow().rules.sizeClasses).map(c => ({ id: c.id, name: c.name, reference: c.reference }));
    }

    /** Characters a space can be built for (those with a known weight). */
    ownerChoices() {
        const r = this.last ?? this.refresh();
        const setting = this.settingNow();
        return Object.values(r.state.roster.characters)
            .map(c => ({ id: c.id, name: c.name, weight: characterCoreInputs(c, { setting }).inputs.weight?.value ?? null }))
            .filter(c => c.weight > 0);
    }

    /**
     * Pick a space kind for a place (SP-4, SP-13): the current scene's place unless `key` names
     * another. One hand change on your latest message; undo takes it back.
     * @param {{ spaceKind: string, builtFor?: string, ownerId?: string, key?: string }} pick
     */
    async pickSpaceKind({ spaceKind, builtFor, ownerId = null, key = null }) {
        const now = this.spaceNow();
        const k = key ?? now.key;
        if (!k) return { ok: false, reason: now.status === 'none' ? 'There is no scene yet: a space kind is picked for the place the HUD Location names.' : 'The current space is a library space; only improvised places take a space kind pick.' };
        const location = key ? (this.last.state.setting.improvised[key]?.name ?? key) : (now.location ?? k);
        const res = await this.handEdit({ module: 'spaces', type: 'kind.picked', data: { key: k, location, spaceKind, builtFor, ownerId } });
        if (res.ok) await this.ensureSpaces();
        return res;
    }

    /**
     * Every known character, space, region and faction name, aliases too: the names an injection line
     * may use (I-7's machine checks, AT-E-2).
     */
    knownNames() {
        const r = this.last ?? this.refresh();
        const setting = this.settingNow();
        const out = new Set();
        const add = (x) => {
            if (!x) return;
            if (x.name) out.add(String(x.name));
            for (const a of [].concat(x.aliases ?? [])) if (typeof a === 'string' && a.trim()) out.add(a.trim());
        };
        for (const c of Object.values(r.state.roster.characters)) add(c);
        for (const sp of Object.values(this.libraryNow())) add(sp);
        for (const i of Object.values(r.state.setting?.improvised ?? {})) add(i);
        for (const g of Object.values(setting.regions ?? {})) add(g);
        for (const f of Object.values(setting.factions ?? {})) add(f);
        // The place [Present] names when no space is built, or on a move turn (LF-2 notes).
        const place = presentPlace(r.state, { library: this.libraryNow(), userIdx: lastUserIndex(this.host.getChat()) });
        if (place) out.add(place);
        return [...out];
    }

    /** The chat's improvised spaces (ST-9). */
    improvisedSpaces() {
        const r = this.last ?? this.refresh();
        const setting = this.settingNow();
        return Object.values(r.state.setting?.improvised ?? {}).map(i => ({
            key: i.key, name: i.name, firstAt: i.firstAt, status: i.status, found: i.found,
            spaceKind: { id: i.spaceKind, name: setting.spaceKinds[i.spaceKind]?.name ?? i.spaceKind },
            region: setting.regions[i.region]?.name ?? i.region,
            space: this.describeSpace(i.space),
        }));
    }

    /** The setting's library (ST-10). */
    librarySpaces() {
        const lib = this.library;
        return {
            settingId: lib.settingId ?? this.currentLibraryId(),
            file: lib.file ?? libraryFileName(this.currentLibraryId()),
            problems: [...lib.problems],
            spaces: Object.values(this.libraryNow()).map(sp => ({ id: sp.id, name: sp.name, space: this.describeSpace(sp) })),
        };
    }

    /** "Save to setting" (SP-8): an improvised space becomes a library space; every chat of the setting finds it. */
    async saveSpaceToLibrary(key) {
        const r = this.last ?? this.refresh();
        const imp = r.state.setting?.improvised?.[key];
        if (!imp?.space) return { ok: false, reason: imp ? `${imp.name} isn't built yet.` : 'There is no such improvised space in this chat.' };
        if (!this.library.loaded || this.library.settingId !== this.currentLibraryId()) await this.loadLibrary();
        if (this.library.readOnly) return { ok: false, reason: this.library.problems.join(' ') };
        const setting = this.settingNow();
        const region = setting.regions[imp.region];
        const regionOnly = key.startsWith('region:');
        const name = regionOnly ? (region?.name ?? imp.name) : imp.name;
        const taken = new Set(Object.values(this.library.spaces).flatMap(sp => [sp.name, ...(sp.aliases ?? [])].map(placeKey)));
        if (taken.has(placeKey(name))) return { ok: false, reason: `The library already has a space called ${name}.` };
        const id = uniqueSpaceId(name, Object.keys(this.library.spaces));
        const { firstAt, ...space } = structuredClone(imp.space);
        this.library.spaces[id] = {
            ...space,
            id,
            name,
            aliases: regionOnly ? [...(region?.aliases ?? [])].filter(a => !taken.has(placeKey(a))) : [],
            region: imp.region,
            made: 'library',
            savedFrom: { chat: this.host.getChatId(), location: imp.name, at: firstAt ?? imp.firstAt },
        };
        try {
            await this.writeLibrary();
        } catch (e) {
            delete this.library.spaces[id];
            return { ok: false, reason: `The library file couldn't be saved: ${e.message ?? e}` };
        }
        await this.inject();
        return { ok: true, id, name, file: this.library.file };
    }

    /**
     * "Save to setting" on a library space this chat changed (SP-15e): its library copy becomes the
     * changed space. Only when you ask; a change in the story never reaches the library by itself.
     */
    async saveSpaceChangesToLibrary(libraryId) {
        const r = this.last ?? this.refresh();
        if (!this.library.loaded || this.library.settingId !== this.currentLibraryId()) await this.loadLibrary();
        const was = this.library.spaces[libraryId];
        if (!was) return { ok: false, reason: `"${libraryId}" isn't a library space of this setting.` };
        if (this.library.readOnly) return { ok: false, reason: this.library.problems.join(' ') };
        // The chat's view of the space: the library copy with this chat's changes laid over it.
        const list = changesBySpace(r.state.setting?.spaceChanges).get(`library:${libraryId}`);
        const changed = list?.length ? withChanges(resolveSpaceData(was, this.settingNow()).data, list) : null;
        if (!changed?.changed?.length) return { ok: false, reason: `This chat hasn't changed ${was.name}, so there is nothing to save.` };
        const { changed: _list, ...space } = structuredClone(changed);
        this.library.spaces[libraryId] = { ...space, id: libraryId, made: 'library', how: Object.fromEntries(Object.entries(space.how ?? {}).map(([k, v]) => [k, v === 'changed' ? 'given' : v])), openHow: Object.fromEntries(Object.entries(space.openHow ?? {}).map(([k, v]) => [k, v === 'changed' ? 'given' : v])) };
        try {
            await this.writeLibrary();
        } catch (e) {
            this.library.spaces[libraryId] = was;
            return { ok: false, reason: `The library file couldn't be saved: ${e.message ?? e}` };
        }
        await this.inject();
        return { ok: true, id: libraryId, name: was.name, file: this.library.file };
    }

    /**
     * Change one field of a space by hand (SP-15a to SP-15d): any core input, status included, or an open
     * field, written the way a [story-engine space] block writes it ("floor length: 24 ft", "status:
     * damaged"). One hand change on your latest message; undo takes it back. `spaceId` is a library space
     * id or name, or the name of a place this chat improvised; with none, the current space.
     * @param {{ spaceId?: string, field: string, value: string, cause?: string }} change
     */
    async changeSpace({ spaceId = null, field, value, cause = null }) {
        const r = this.last ?? this.refresh();
        const cur = r.state.setting?.current;
        let id = spaceId;
        if (!id) {
            if (cur?.ref?.type === 'library') id = cur.ref.id;
            else if (cur?.ref?.type === 'improvised') id = `improvised:${cur.ref.key}`;
            else return { ok: false, reason: 'There is no current space to change.' };
        }
        const ctx = { state: r.state, setting: this.settingNow(), library: this.libraryNow() };
        const c = checkSpaceChange({ spaceId: id, field, value, cause }, ctx, { byHand: true });
        if (!c.ok) return { ok: false, reason: c.reason };
        if (c.causeNote) return { ok: false, reason: `The ${c.causeNote.replace(/^the cause was left out: /, 'cause was refused: ')}.` };
        return this.handEdit({ module: 'spaces', type: 'space.changed', data: c.data });
    }

    /** The fields a space change can name, besides a space's own open fields (SP-15a). */
    spaceChangeFields() {
        return [...SPACE_CHANGE_FIELDS];
    }

    /** The library as a profiles file (SP-14d). */
    exportLibraryText() {
        const lib = this.libraryNow();
        const setting = this.chatSetting?.setting;
        return { fileName: `${this.currentLibraryId()}-library-profiles.txt`, text: exportLibrary(this.currentLibraryId(), lib, setting?.name ?? this.chatCast?.cast?.name ?? '') };
    }

    // ---- The in-world clock (v0.4.1) -----------------------------------------------------------

    /**
     * The in-world clock (ST-7, P-7a, P-7c, P-9): now, elapsed in-world time per reply (later phases
     * drive conditions, clocks, time gates and schedules with it), and time problems.
     */
    clock() {
        const r = this.last ?? this.refresh();
        const c = r.state.clock ?? { now: null, byReply: {}, problems: [] };
        const now = c.now;
        return {
            now: now ? {
                text: now.text,
                at: now.fromMessage,
                carried: Boolean(now.carried),
                season: now.season,
                timeOfDay: now.timeOfDay,
                elapsedMinutes: now.elapsed,
                elapsedText: now.elapsed === null ? null : formatDuration(now.elapsed),
            } : null,
            elapsedByReply: Object.fromEntries(Object.entries(c.byReply).map(([i, e]) => [i, e.elapsed])),
            problems: c.problems.map(p => ({ at: p.at, text: p.text })),
            // Time skips the utility call or the API reported (US-16): the player's message each is stored
            // on, its minutes, and the reply whose HUD jump it covers (null until that reply is written).
            skips: (c.skips ?? []).map(s => ({ at: s.at, minutes: s.minutes, text: formatDuration(s.minutes), reply: s.reply, changeId: s.changeId })),
        };
    }

    // ---- Views for the panel (M-2: the panel calls only the engine) -----------------------------

    /** The last rebuilt state and log. */
    stateNow() {
        const r = this.last ?? this.refresh();
        return { state: r.state, log: r.log };
    }

    /** One reply's HUD reading as stored (the in-chat display draws the HUD bar from it). */
    hudReadingOf(index) {
        return this.last?.hudReadings?.get(index) ?? null;
    }

    /** What the last injection held (text, tokens, kept, dropped and refused lines, tokens per module). */
    injectionNow() {
        return this.lastInjection;
    }

    /** The injection a reply was written with, for its current swipe (C-R11, ST-11), or null. */
    injectionOf(mesId) {
        return getInjectionRecord(this.host.getChat()[mesId]);
    }

    /** Every narrator reply with the injection its current swipe was written with: [{ mesId, swipe, record }]. */
    injectionRecords() {
        const out = [];
        this.host.getChat().forEach((msg, i) => {
            if (!isReply(msg)) return;
            const record = getInjectionRecord(msg);
            if (record) out.push({ mesId: i, swipe: Number(msg.swipe_id ?? 0), record });
        });
        return out;
    }

    /** This chat's dice cast, for display. */
    castInfo() {
        const cc = this.chatCast;
        if (!cc) return null;
        return { id: cc.id, name: cc.name, edition: cc.edition, hash: cc.hash, refused: cc.refused, fromCard: cc.fromCard, updated: cc.updated, loaded: Boolean(cc.cast),
            kinds: Object.fromEntries(Object.entries(cc.cast?.kinds ?? {}).map(([id, k]) => [id, k.name ?? id])) };
    }

    /** Installed dice casts. */
    castFileList() {
        return this.casts?.list() ?? [];
    }

    /** This chat's setting file, for display. */
    settingInfo() {
        const cs = this.chatSetting;
        if (!cs) return null;
        return { id: cs.id, name: cs.name, edition: cs.edition, hash: cs.hash, refused: cs.refused, fromCard: cs.fromCard, updated: cs.updated };
    }

    /** Installed setting files. */
    settingFileList() {
        return this.settingFiles?.list() ?? [];
    }

    /** What can be asked for with this chat's dice cast (the Ask form). */
    requestMenu() {
        const dice = this.registry.get('dice');
        const cc = this.chatCast;
        if (!dice) return { ok: false, key: 'no-dice', reason: 'The dice module isn\'t installed, so there is nothing to ask for.' };
        if (!cc?.cast) {
            return { ok: false, key: `none:${cc?.id ?? ''}:${cc?.refused ?? ''}`, reason: cc?.refused
                ? `This chat's cast can't be used, so there is nothing to ask for yet: ${cc.refused}`
                : 'This chat has no cast yet, so there is nothing to ask for. Under Cast file, choose a cast and click "Use in this chat".' };
        }
        try {
            return { ok: true, key: `cast:${cc.hash}`, castName: cc.name, menu: dice.requestMenu(cc.cast) };
        } catch (e) {
            return { ok: false, key: `error:${cc.hash}`, error: true, reason: `The Ask form couldn't be built from ${cc.name}: ${e?.message ?? e}. Please report this with Copy state + log.` };
        }
    }

    /**
     * What the presence lines need (LF-2, LF-3, P-2): the setting and library, the names a line may use, and
     * the player's latest message (its text and index), whose names pick the [Absent] lines.
     */
    presenceCtx(state) {
        const chat = this.host.getChat();
        const u = lastUserIndex(chat);
        return {
            setting: this.settingNow(),
            library: this.libraryNow(),
            userIdx: u === -1 ? null : u,
            userText: u === -1 ? '' : String(chat[u]?.mes ?? ''),
            knownNames: this.knownNames(),
            group: state?.group ?? null,
        };
    }

    // ---- Who is where (P-1b, P-1d, P-3, P-5, U-19): hand changes in the panel -----------------------

    /**
     * Mark a character present or not present (P-1d). Before your first message it is the chat-start roster
     * (P-1b). A hand change, tied to your latest message, with undo.
     */
    async setPresent(charId, present = true) {
        const r = this.last ?? this.refresh();
        const c = r.state.roster.characters[charId];
        if (!c) return { ok: false, reason: 'There is no such character.' };
        if (c.madeFrom === 'persona') return { ok: false, reason: `${c.name} is the player's character, who is always present.` };
        return this.handEdit({ module: 'scene', type: present ? 'present.join' : 'present.leave', data: { ids: [charId] } });
    }

    /** Set who is present besides the player's character, all at once (P-1b, P-1d). */
    async setRoster(ids) {
        return this.handEdit({ module: 'scene', type: 'present.set', data: { present: Array.isArray(ids) ? ids : [] } });
    }

    /**
     * The contradiction flags (P-10a, P-10b): open ones first, then the ones you answered. Each has its text,
     * the message whose patch raised it, and the choices it offers ("update", "keep"; a dead character's flag
     * offers only "keep", with a note that revival is a hand change).
     */
    flagsNow() {
        const r = this.last ?? this.refresh();
        const choices = r.state.core?.flagChoices ?? {};
        const all = (r.state.core?.flags ?? []).map(f => ({
            id: f.id, kind: f.kind, at: f.at, reply: f.reply, charId: f.charId, name: r.state.roster.characters[f.charId]?.name ?? f.charId,
            text: f.text, note: f.note ?? null, choices: [...f.choices], chosen: choices[f.id]?.choice ?? null,
        }));
        return [...all.filter(f => !f.chosen), ...all.filter(f => f.chosen)];
    }

    /**
     * Answer a contradiction flag (P-10b): "update" changes the state to what the text showed (someone who
     * acted or arrived becomes present, someone in two places is here, a stated size becomes the size, with
     * source "you"); "keep" changes nothing. Both are hand changes on your latest message; undo takes them back.
     */
    async resolveFlag(flagId, choice) {
        const r = this.last ?? this.refresh();
        const f = (r.state.core?.flags ?? []).find(x => x.id === flagId);
        if (!f) return { ok: false, reason: 'There is no such flag in this chat.' };
        if ((r.state.core?.flagChoices ?? {})[flagId]) return { ok: false, reason: 'You already answered this flag.' };
        if (!f.choices.includes(choice)) return { ok: false, reason: f.note ?? `"${choice}" isn't offered for this flag: ${f.choices.join(' or ')}.` };
        const changes = [{ module: 'core', type: 'flag.resolved', data: { flagId, choice } }];
        if (choice === 'update') {
            const c = r.state.roster.characters[f.charId];
            const setting = this.settingNow();
            if (f.kind === 'size') {
                const m = parseMeasurement(f.stated.value);
                changes.push({ module: 'roster', type: 'field.set', data: { char: f.charId, field: f.stated.trait, value: m ? m.value : f.stated.value, ...(m ? { unit: m.unit, metric: m.metric, metricUnit: m.metricUnit } : {}) } });
            } else {
                if (c && statusOf(r.state, c, setting).core !== 'active') changes.push({ module: 'scene', type: 'status.set', data: { char: f.charId, status: 'active', cause: null } });
                if (!(r.state.scene.present ?? []).includes(f.charId)) changes.push({ module: 'scene', type: 'present.join', data: { ids: [f.charId] } });
                if (f.kind === 'two-places' && r.state.scene.whereabouts?.[f.charId]) changes.push({ module: 'scene', type: 'whereabouts.set', data: { char: f.charId, place: null } });
            }
        }
        const res = await this.handChanges(changes);
        const ids = res?.ids ?? [];
        const log = this.last?.log ?? [];
        const bad = ids.map(id => log.find(e => e.kind === 'change' && e.changeId === id)).filter(e => e?.status === 'rejected');
        if (bad.length) {
            for (const id of ids) await this.removeHandChange(id);
            return { ok: false, reason: bad.map(e => e.reason).join(' ') };
        }
        return { ok: true, ids };
    }

    /**
     * The lorebook gate for remembered facts (P-6d, P-6e): called with SillyTavern's WORLDINFO_ENTRIES_LOADED
     * payload, before the scan. Takes out, in place, each tagged entry whose characters are neither present nor
     * named and whose place isn't the current space; leaves every other entry alone. Never makes one fire.
     * When anything goes wrong it fails closed: every entry it would have looked at is taken out.
     * @param {{ globalLore?: object[], characterLore?: object[], chatLore?: object[], personaLore?: object[] }} lists
     */
    gateLore(lists) {
        let chatId = null;
        try {
            chatId = this.host.getChatId?.() ?? null;
            const r = this.refresh();
            const res = gateLoreEntries(lists, { state: r.state, chat: this.host.getChat(), chatId, setting: this.settingNow(), library: this.libraryNow() });
            this.lastGate = { passed: res.passed, removed: res.removed, notes: res.notes, failed: null };
        } catch (e) {
            const removed = removeTaggedEntries(lists, chatId);
            this.lastGate = { passed: [], removed, notes: [], failed: `The lorebook gate failed (${e.message ?? e}), so every tagged entry was taken out.` };
        }
        return this.lastGate;
    }

    /** What the lorebook gate did at the last World Info load, or null before the first one. */
    loreGateNow() {
        return this.lastGate ?? null;
    }

    /** Set a character's status by hand (P-5: the only way to bring a dead character back). */
    async setStatus(charId, status, cause = '') {
        const text = String(cause ?? '').trim();
        if (text) {
            const problems = freeTextProblems(text);
            if (problems.length) return { ok: false, reason: `The cause ${problems.join('; ')}.` };
        }
        return this.handEdit({ module: 'scene', type: 'status.set', data: { char: charId, status: String(status ?? '').trim().toLowerCase(), cause: text || null } });
    }

    /** Set where an absent character is (P-3); an empty place clears it, so the schedule or profile decides again. */
    async setWhereabouts(charId, place) {
        const text = String(place ?? '').trim();
        if (!text) return this.handEdit({ module: 'scene', type: 'whereabouts.set', data: { char: charId, place: null } });
        const p = placeRef(text, { library: this.libraryNow(), setting: this.settingNow() });
        if (!p.ok) return { ok: false, reason: `The place ${p.why}.` };
        return this.handEdit({ module: 'scene', type: 'whereabouts.set', data: { char: charId, place: p.place, ref: p.ref } });
    }

    /**
     * Who was present for one reply besides the player's character, for the character strip: ids, or null
     * when the roster isn't in use (the strip then matches names in the reply, as before v0.5.5).
     */
    rosterAt(mesId) {
        const r = this.last ?? this.refresh();
        if (!rosterInUse(r.state)) return null;
        return rosterAt(r.state, mesId, this.settingNow()) ?? [];
    }

    /** Who is where now: the roster, and each other character's status and whereabouts (panel). */
    presenceNow() {
        const r = this.last ?? this.refresh();
        const setting = this.settingNow();
        const library = this.libraryNow();
        const roster = rosterIds(r.state, setting);
        const inUse = rosterInUse(r.state);
        const place = presentPlace(r.state, { library, userIdx: lastUserIndex(this.host.getChat()) });
        const others = Object.values(r.state.roster.characters).filter(c => c.madeFrom !== 'persona').map(c => {
            const st = statusOf(r.state, c, setting);
            const w = whereaboutsOf(r.state, c, { setting, library });
            return { id: c.id, name: c.name, present: roster.includes(c.id), status: st.word, statusSrc: st.src, cause: st.cause, whereabouts: w.place, whereaboutsHow: w.how, intensity: r.state.scene.intensity?.[c.id] ?? (inUse && roster.includes(c.id) ? 'calm' : null), tier: tierOf(c), member: Boolean(r.state.group?.members?.some(m => m.id === c.id)) };
        });
        return { inUse, place, roster, statuses: statusWords(setting), others };
    }

    /** One character as the panel shows it (traits, body sizes, core inputs, what can be done). */
    characterView(charId) {
        const r = this.last ?? this.refresh();
        const c = r.state.roster.characters[charId];
        if (!c) return null;
        const cc = this.chatCast;
        const cast = cc?.cast;
        const body = this.deriveFor(c.id).scale;
        const st = statusOf(r.state, c, this.settingNow());
        const core = characterCoreInputs(c, { setting: this.chatSetting?.setting ?? null, status: st }).inputs;
        return {
            id: c.id,
            name: c.name,
            madeFrom: c.madeFrom,
            label: MADE_FROM_LABEL[c.madeFrom] ?? c.madeFrom,
            present: rosterIds(r.state, this.settingNow()).includes(c.id),
            traits: Object.entries(c.fields).filter(([k]) => k !== 'body_variation')
                .map(([k, f]) => `${k.replace(/_/g, ' ')}: ${formatValue(f)}${f.src === 'roll' ? ' 🎲' : ''}${f.parts ? ' (+🎲)' : ''}`).join(' · '),
            body: body?.ok
                ? `${body.planName}: ${Object.entries(body.dims).map(([k, v]) => `${k.replace(/_/g, ' ')} ${Math.round(v)} cm`).join(', ')}${body.estimated ? ' (from written sizes)' : ''}`
                : null,
            version: c.castRef?.cast ? `${c.castRef.name ?? c.castRef.cast}${c.castRef.edition ? ` ${c.castRef.edition}` : ''}` : null,
            core: c.madeFrom === 'persona' ? `status ${core.status.value}` : `tier ${core.tier.value ?? DEFAULT_TIER[c.madeFrom] ?? ''} · status ${core.status.value}`,
            profileRemoved: c.profileRemoved ?? null,
            ownRules: c.rules?.fields ? Object.entries(c.rules.fields).map(([k, x]) => `${k.replace(/_/g, ' ')} ${x.kind === 'changeable' ? 'changeable' : (x.event ? 'change-event only' : 'fixed')}`).join(', ') : null,
            can: {
                promote: Boolean(cast) && c.madeFrom === 'invented' && c.origin?.how !== 'card',
                reroll: Boolean(cast) && c.madeFrom === 'rolled' && Boolean(c.castRef?.kind),
                updateToCurrentCast: Boolean(cast) && c.castRef?.cast === cast.id && c.castRef.hash !== cc.hash,
            },
            castName: cast?.name ?? null,
        };
    }

    /** Every character, as characterView. */
    characterViews() {
        const r = this.last ?? this.refresh();
        return Object.keys(r.state.roster.characters).map(id => this.characterView(id));
    }

    /**
     * Change one trait from the panel: "set by me" or an in-story change event. The value is read
     * like any written value (a measurement keeps its unit).
     */
    async editTrait({ char, field, value, mode = 'you', cause = '' }) {
        const raw = String(value ?? '').trim();
        if (!char || !field || !raw) return { ok: false, reason: 'Pick a character, a trait and a value.' };
        const m = parseMeasurement(raw);
        const data = { char, field, value: m ? m.value : raw };
        if (m) Object.assign(data, { unit: m.unit, metric: m.metric, metricUnit: m.metricUnit });
        if (mode === 'event') data.cause = String(cause ?? '').trim();
        return this.handEdit({ module: 'roster', type: mode === 'event' ? 'field.changeEvent' : 'field.set', data });
    }

    /** Add a test character (Testing section). */
    async addTestCharacter(name) {
        const n = String(name ?? '').trim();
        if (!n) return { ok: false };
        await this.handChanges([{ module: 'roster', type: 'character.create', data: { id: makeId('c', this.host.rng), name: n, madeFrom: 'invented', origin: { how: 'by-hand' }, src: 'you', fields: {} } }]);
        return { ok: true };
    }

    // ---- Copy state + log ------------------------------------------------------------------

    copyText() {
        const r = this.last ?? this.refresh();
        const v = this.host.versions();
        const chat = this.host.getChat();
        const lines = [];
        lines.push('=== Story Engine: state + log ===');
        lines.push(`Extension ${v.extension} | SillyTavern ${v.sillyTavern} | block format ${BLOCK_FORMAT} | record format ${RECORD_VERSION} | HUD format v${HUD_FORMAT.version}`);
        const cc = this.chatCast;
        lines.push(`Cast: ${cc ? `${cc.name} (${cc.id}${cc.edition ? `, edition ${cc.edition}` : ''}, ${cc.hash ?? 'not loaded'}${cc.refused ? `, REFUSED: ${cc.refused}` : ''})` : '(none)'} | cast format ${CAST_FORMAT}`);
        const cs = this.chatSetting;
        lines.push(`Setting file: ${cs ? `${cs.name} (${cs.id}${cs.edition ? `, edition ${cs.edition}` : ''}, ${cs.hash ?? 'not loaded'}${cs.refused ? `, REFUSED: ${cs.refused}` : ''})` : '(none: built-in default setting)'} | setting file format ${SETTING_FORMAT}`);
        const pf = Object.values(r.state.files?.profiles ?? {});
        lines.push(`Profiles files: ${pf.length ? pf.map(f => `${f.name || f.id || 'no header'}${f.edition ? ` (edition ${f.edition})` : ''}`).join(', ') : '(none)'}`);
        lines.push(`Library: ${this.library.file ?? '(not loaded)'}: ${Object.keys(this.libraryNow()).length} space${Object.keys(this.libraryNow()).length === 1 ? '' : 's'}${this.library.problems.length ? ` (${this.library.problems.join(' ')})` : ''}`);
        const sn = this.spaceNow();
        lines.push(`Current space: ${sn.status === 'space' ? `${sn.name} (${sn.ref?.type})` : sn.status}${sn.region ? ` | region ${sn.region.name} (${sn.region.how})` : ''}${sn.location ? ` | Location "${sn.location}"` : ''}`);
        const ck = this.clock();
        lines.push(`In-world clock: ${ck.now ? `${ck.now.text}${ck.now.carried ? ' (carried)' : ''}, ${ck.now.season ?? 'no season'}, ${ck.now.timeOfDay ?? 'no time of day'}` : '(no HUD yet)'} | time problems: ${ck.problems.length}`);
        const fl = this.flagsNow();
        lines.push(`Contradiction flags: ${fl.filter(f => !f.chosen).length} open, ${fl.filter(f => f.chosen).length} answered`);
        const g = this.loreGateNow();
        lines.push(`Lorebook gate (last World Info load): ${g ? `${g.passed.length} tagged entr${g.passed.length === 1 ? 'y' : 'ies'} passed, ${g.removed.length} taken out${g.failed ? ` (${g.failed})` : ''}` : 'no load yet'}`);
        lines.push(`Chat: ${this.host.getChatId() ?? '(unknown)'} | messages: ${chat.length} | last reply: #${lastReplyIndex(chat)}`);
        lines.push(`Injection: ${this.lastInjection.tokens} tokens (cap ${this.host.getSettings().tokenCap}), ${this.lastInjection.kept.length} lines kept, ${this.lastInjection.dropped.length} left out`);
        lines.push('');
        lines.push('--- State ---');
        const hdr = getHeader(this.host.getMeta());
        lines.push(JSON.stringify({ state: r.state, turns: r.turnInfo, settings: hdr.settings, cast: hdr.cast, setting: hdr.setting, queue: hdr.queue.items, snapshots: Object.keys(hdr.snapshots) }, null, 2));
        lines.push('');
        lines.push('--- Injected text ---');
        lines.push(this.lastInjection.text || '(nothing)');
        lines.push('');
        lines.push('--- Log ---');
        for (const e of r.log) {
            const where = e.at === -1 ? 'setup' : (e.at === null || e.at === undefined ? '-' : `#${e.at}`);
            const status = e.status ? `[${e.status}]` : `[${e.level}]`;
            lines.push(`${where} ${status}${e.highlight ? ' ★' : ''} ${e.text}${e.reason ? ` | ${e.reason}` : ''}${e.changeId ? ` (${e.changeId})` : ''}`);
        }
        return lines.join('\n');
    }
}

/** A profile block's values as authored traits (F-15a). */
function profileFields(data) {
    const fields = {};
    for (const [k, f] of Object.entries(data?.fields ?? {})) fields[k] = { ...f, src: 'authored', turn: null };
    if (data?.bodyPlan) fields.body_plan = { value: data.bodyPlan, src: 'authored', turn: null };
    if (data?.features?.length) fields.features = { value: data.features, src: 'authored', turn: null };
    return fields;
}

/** A library store kept in memory (a host without user files, and the tests' fake hosts). */
export function memoryLibraryIO(files = new Map()) {
    return {
        files,
        read: async (name) => (files.has(name) ? files.get(name) : null),
        write: async (name, text) => { files.set(name, text); },
    };
}
