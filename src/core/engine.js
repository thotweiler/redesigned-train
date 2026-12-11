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
//   versions(): { extension, sillyTavern }
// }

import { assemble, collectLines } from './inject.js';
import { npcBlocksToChanges } from './persona.js';
import {
    addHandChanges, addTurn, ensureHeader, getHeader, getRollSet, getTurns, isReply, isUserMessage,
    lastReplyIndex, removeHandChange, RECORD_VERSION, setRollSet, storeHudReadings, stripRollSet, targetTurnForReply,
} from './records.js';
import { rebuild } from './rebuild.js';
import { BLOCK_FORMAT } from './blocks.js';
import { fingerprint, makeId } from './util.js';
import { stripTagsForPrompt } from './display.js';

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
        });
        this.emit();
        return this.last;
    }

    /** Rebuild, assemble the injection under the cap, and write it to the prompt slot. */
    async inject() {
        const result = this.refresh();
        const lines = collectLines({ state: result.state, registry: this.registry, enabledIds: this.enabledIds(), log: result.log });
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
            const chat = this.host.getChat();
            let dirty = false;

            if (type === 'swipe') {
                // Don't save here: ST is mid-swipe. The stripped extra is saved with the new reply.
                const lastIdx = chat.length - 1;
                if (lastIdx >= 0 && isReply(chat[lastIdx])) stripRollSet(chat[lastIdx]);
            }

            if ((type === 'normal' || type === undefined) && chat.length && isUserMessage(chat[chat.length - 1])) {
                dirty = this.readNewMessage(chat.length - 1) || dirty;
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

    /** Run every enabled module's offline reader on the player's new message; record a turn. */
    readNewMessage(userIdx) {
        const chat = this.host.getChat();
        const msg = chat[userIdx];
        const already = getTurns(msg).some(t => t.kind === 'turn' && t.read?.minePrint === fingerprint(msg.mes));
        if (already) return false;
        const base = this.refresh({ withPending: false });
        const enabled = this.enabledIds();
        const changes = [];
        const requests = [];
        for (const mod of this.registry.list()) {
            if (typeof mod.readMessage !== 'function' || !enabled.has(mod.id)) continue;
            try {
                const out = mod.readMessage(msg.mes, { state: base.state, rng: this.host.rng, registry: this.registry }) ?? {};
                for (const c of out.changes ?? []) changes.push({ module: c.module ?? mod.id, type: c.type, data: c.data, origin: c.origin ?? 'request' });
                for (const r of out.requests ?? []) requests.push({ module: mod.id, type: r.type, data: r.data });
            } catch (e) {
                console.error(`[Story Engine] ${mod.id} failed to read the message`, e);
            }
        }
        if (!changes.length && !requests.length) return false;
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
                for (const c of mod.roll(req, { state: base.state, rules: base.rules, rng: this.host.rng, registry: this.registry }) ?? []) {
                    changes.push({ id: makeId(`${target.turn.id}.x`, this.host.rng, 5), module: c.module ?? 'roster', type: c.type, data: c.data, origin: 'roll' });
                }
            } catch (e) {
                console.error(`[Story Engine] ${req.module} failed to roll`, e);
            }
        }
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
        this.keepHudReadings();
        this.refresh();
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

    async loadNpcs(text) {
        const names = Object.values(this.last?.state.roster.characters ?? {}).map(c => c.name);
        const { changes, notes } = npcBlocksToChanges(text, this.host.rng, names);
        if (changes.length) await this.handChanges(changes);
        return { added: changes.length, notes };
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

    // ---- Copy state + log ------------------------------------------------------------------

    copyText() {
        const r = this.last ?? this.refresh();
        const v = this.host.versions();
        const chat = this.host.getChat();
        const lines = [];
        lines.push('=== Story Engine: state + log ===');
        lines.push(`Extension ${v.extension} | SillyTavern ${v.sillyTavern} | block format ${BLOCK_FORMAT} | record format ${RECORD_VERSION}`);
        lines.push(`Chat: ${this.host.getChatId() ?? '(unknown)'} | messages: ${chat.length} | last reply: #${lastReplyIndex(chat)}`);
        lines.push(`Injection: ${this.lastInjection.tokens} tokens (cap ${this.host.getSettings().tokenCap}), ${this.lastInjection.kept.length} lines kept, ${this.lastInjection.dropped.length} left out`);
        lines.push('');
        lines.push('--- State ---');
        lines.push(JSON.stringify({ state: r.state, turns: r.turnInfo, settings: getHeader(this.host.getMeta()).settings }, null, 2));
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
