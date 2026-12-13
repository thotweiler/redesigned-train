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
// }

import { assemble, collectLines } from './inject.js';
import {
    addHandChanges, addTurn, ensureHeader, getHeader, getQueue, getRollSet, getTurns, isReply, isUserMessage,
    lastReplyIndex, lastUserIndex, removeHandChange, RECORD_VERSION, setRollSet, storeHudReadings, stripRollSet, targetTurnForReply,
} from './records.js';
import { rebuild } from './rebuild.js';
import { BLOCK_FORMAT } from './blocks.js';
import { fingerprint, makeId } from './util.js';
import { stripTagsForPrompt } from './display.js';
import { CastStore, settingFileName } from './cast/store.js';
import { builtInSetting, loadSetting, SETTING_FORMAT } from './setting/load.js';
import { compareSettings } from './setting/editions.js';
import { checkProfilesAgainst, characterProfileId, profileDiff, readProfilesFile } from './profiles.js';
import { NO_HEADER, profilesFileKey } from './files.js';
import { featureStatus } from './features.js';
import { fieldRule } from './fields.js';
import { CAST_FORMAT } from './cast/load.js';
import { castSnapshot } from './cast/basis.js';
import { basisForValues, rollCharacter } from './cast/roll.js';
import { effectivePlan, plainPlan } from './cast/basis.js';

const SKIP_TYPES = new Set(['quiet', 'impersonate']);
const NEW_REPLY_TYPES = new Set(['normal', 'swipe', 'regenerate', undefined]);

export class Engine {
    constructor(host, registry) {
        this.host = host;
        this.registry = registry;
        this.pending = null;
        this.last = null;
        this.lastInjection = { text: '', kept: [], dropped: [], tokens: 0 };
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

    /** Rebuild state from the chat. Cheap; call after anything changes. */
    refresh({ withPending = true } = {}) {
        this.last = rebuild({
            chat: this.host.getChat(),
            meta: this.host.getMeta(),
            registry: this.registry,
            persona: this.host.getPersona(),
            pendingRollSet: withPending ? this.pending?.rollSet ?? null : null,
            cast: this.chatCast?.cast ?? null,
            setting: this.chatSetting?.setting ?? null,
        });
        this.emit();
        return this.last;
    }

    /** Rebuild, assemble the injection under the cap, and write it to the prompt slot. */
    async inject() {
        const result = this.refresh();
        const lines = collectLines({
            state: result.state,
            registry: this.registry,
            enabledIds: this.enabledIds(),
            log: result.log,
            ctx: { ...this.castCtx(), pendingRollSet: this.pending?.rollSet ?? null },
        });
        const cap = Math.max(0, Number(this.host.getSettings().tokenCap) || 0);
        const out = await assemble(lines, cap, (s) => this.host.countTokens(s));
        for (const d of out.dropped) {
            result.log.push({ kind: 'inject', level: 'warn', at: null, text: `Left out of the prompt to stay under the ${cap}-token cap: "${d.text.slice(0, 80)}${d.text.length > 80 ? '…' : ''}" (${d.module}).` });
        }
        this.lastInjection = out;
        this.host.setPrompt(out.text);
        this.emit();
        return out;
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
                if (lastIdx >= 0 && isReply(chat[lastIdx])) stripRollSet(chat[lastIdx]);
            }

            if ((type === 'normal' || type === undefined) && chat.length && isUserMessage(chat[chat.length - 1])) {
                dirty = this.readNewMessage(chat.length - 1) || dirty;
            } else if ((type === 'normal' || type === undefined) && this.queued().length) {
                // An empty send: the queued requests join your last message.
                const u = lastUserIndex(chat);
                if (u !== -1) dirty = this.readNewMessage(u, { queueOnly: true }) || dirty;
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

            if (dirty) await this.host.saveChat();
            return await this.inject();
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
            const already = getTurns(msg).some(t => t.kind === 'turn' && t.read?.minePrint === fingerprint(msg.mes));
            if (already) return false;
        }
        const base = this.refresh({ withPending: false });
        const enabled = this.enabledIds();
        const changes = [];
        const requests = [];
        const used = new Set();
        for (const mod of this.registry.list()) {
            if (typeof mod.readMessage !== 'function' || !enabled.has(mod.id)) continue;
            const queued = queue.filter(q => q.module === mod.id);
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
        if (used.size) {
            const h = ensureHeader(this.host.getMeta());
            h.queue = { chatId: this.host.getChatId(), items: queue.filter(q => !used.has(q.id)) };
            this.ensureSnapshot();
        }
        if (!changes.length && !requests.length) return used.size > 0;
        addTurn(chat, userIdx, { changes, requests }, this.host.rng);
        return true;
    }

    /** Roll fresh dice for the turn the upcoming reply belongs to (swipes re-roll). */
    prepareRolls(replyIdx, type) {
        const chat = this.host.getChat();
        const target = targetTurnForReply(chat, replyIdx);
        if (!target) return;
        const base = this.refresh({ withPending: false });
        const changes = [];
        for (const req of target.turn.requests) {
            const mod = this.registry.get(req.module);
            if (!mod || typeof mod.roll !== 'function' || !this.enabledIds().has(mod.id)) continue;
            try {
                for (const c of mod.roll(req, { state: base.state, rules: base.rules, rulesFor: base.rulesFor, rng: this.host.rng, registry: this.registry, ...this.castCtx() }) ?? []) {
                    changes.push({ id: makeId(`${target.turn.id}.x`, this.host.rng, 5), module: c.module ?? 'roster', type: c.type, data: c.data, origin: 'roll' });
                }
            } catch (e) {
                console.error(`[Story Engine] ${req.module} failed to roll`, e);
            }
        }
        if (changes.some(c => c.type === 'character.rebase')) this.ensureSnapshot();
        const lastIdx = chat.length - 1;
        this.pending = {
            rollSet: { v: RECORD_VERSION, forTurn: target.turn.id, changes },
            replyIdx,
            type,
            chatLength: chat.length,
            swipeCount: type === 'swipe' && lastIdx >= 0 ? (chat[lastIdx].swipes?.length ?? 0) : null,
        };
    }

    /** A new swipe is starting on this reply: remove its roll set before ST copies it over. */
    onSwipeStarted(mesId) {
        const chat = this.host.getChat();
        const msg = chat[mesId];
        if (!msg || !isReply(msg)) return false;
        const isNewSwipe = Array.isArray(msg.swipes) && Number(msg.swipe_id) >= msg.swipes.length;
        return isNewSwipe ? stripRollSet(msg) : false;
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

    /** A message was edited (SillyTavern saves the chat right after this event). */
    onMessageEdited() {
        this.keepHudReadings();
        this.refresh();
    }

    /** The narrator's reply has arrived: attach the pending roll set to it. */
    async onReplyReceived(mesId, type) {
        const chat = this.host.getChat();
        this.keepHudReadings();
        if (!this.pending) {
            this.refresh();
            return false;
        }
        const msg = chat[mesId];
        if (!msg || !isReply(msg) || mesId !== this.pending.replyIdx || ['continue', 'first_message', 'command'].includes(type)) {
            this.refresh();
            return false;
        }
        setRollSet(msg, this.pending.rollSet);
        this.pending = null;
        await this.host.saveChat();
        this.refresh();
        return true;
    }

    /** Generation finished (or stopped). Attach the roll set if a reply arrived without an event. */
    async onGenerationEnded() {
        const p = this.pending;
        if (!p) return false;
        const chat = this.host.getChat();
        const msg = chat[p.replyIdx];
        const arrived = p.type === 'swipe'
            ? (msg && (msg.swipes?.length ?? 0) > (p.swipeCount ?? Infinity))
            : (chat.length > p.chatLength);
        if (arrived && msg && isReply(msg) && !getRollSet(msg)) {
            setRollSet(msg, p.rollSet);
            this.keepHudReadings();
            this.pending = null;
            await this.host.saveChat();
            this.refresh();
            return true;
        }
        return false;
    }

    onChatChanged() {
        this.pending = null;
        this.chatCast = null;
        this.chatSetting = null;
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
            this.refresh();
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
        this.refresh();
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
        this.emit();
        return { ok: true, added: added.length, addedNames: added, unchanged, diffs, spaces: spaces.length, items: items.length, problems, notes, file: fileInfo };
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
        if (r.ok && this.chatSetting?.id === r.id) await this.loadChatSetting();
        else this.emit();
        return r;
    }

    async removeSetting(id) {
        const ok = await this.settingFiles?.remove(id);
        if (this.chatSetting?.id === id) await this.loadChatSetting();
        else this.emit();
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
            await this.inject();
            return { ok: true };
        }
        const r = await this.settingFiles?.load(id, null);
        if (!r?.ok) return { ok: false, refused: r?.refused ?? 'No setting file store.' };
        this.chatSetting = { id, hash: r.hash, setting: r.setting, name: r.setting.name, edition: r.setting.edition, updated: false, fromCard: false, refused: null, problems: r.problems };
        this.chatSettingFor = this.host.getChatId();
        h.setting = { id, hash: r.hash };
        await this.host.setCardSetting?.(id);
        await this.host.saveMeta();
        await this.inject();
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
        await this.inject();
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
            const sheet = dice.arrivalSheet(cast, ch, body);
            results.push({ name, basics: sheet.basics, details: sheet.details, body, notes: r.notes });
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

    // ---- Copy state + log ------------------------------------------------------------------

    copyText() {
        const r = this.last ?? this.refresh();
        const v = this.host.versions();
        const chat = this.host.getChat();
        const lines = [];
        lines.push('=== Story Engine: state + log ===');
        lines.push(`Extension ${v.extension} | SillyTavern ${v.sillyTavern} | block format ${BLOCK_FORMAT} | record format ${RECORD_VERSION}`);
        const cc = this.chatCast;
        lines.push(`Cast: ${cc ? `${cc.name} (${cc.id}${cc.edition ? `, edition ${cc.edition}` : ''}, ${cc.hash ?? 'not loaded'}${cc.refused ? `, REFUSED: ${cc.refused}` : ''})` : '(none)'} | cast format ${CAST_FORMAT}`);
        const cs = this.chatSetting;
        lines.push(`Setting file: ${cs ? `${cs.name} (${cs.id}${cs.edition ? `, edition ${cs.edition}` : ''}, ${cs.hash ?? 'not loaded'}${cs.refused ? `, REFUSED: ${cs.refused}` : ''})` : '(none: built-in default setting)'} | setting file format ${SETTING_FORMAT}`);
        const pf = Object.values(r.state.files?.profiles ?? {});
        lines.push(`Profiles files: ${pf.length ? pf.map(f => `${f.name || f.id || 'no header'}${f.edition ? ` (edition ${f.edition})` : ''}`).join(', ') : '(none)'}`);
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
