// Plugs the in-chat display (src/core/display.js) into SillyTavern's message formatter.
// Verified in ST 1.19.0: getContext().messageFormatter.addHook(fn, { stage, order }) runs
// synchronous string hooks inside messageFormatting, before DOMPurify (script.js:1855, 1948;
// scripts/message-formatter.js). Classes in message HTML get a "custom-" prefix except fa-*
// (scripts/chats.js:1920-1932), so style.css targets .custom-se-*. Notes §15.

import { createDisplayFormatter } from '../core/display.js';
import { getSettings } from './host.js';

const LOG = '[Story Engine]';
const ctx = () => globalThis.SillyTavern.getContext();

export function installDisplay(engine) {
    const otherCharacters = () => {
        const state = engine.last?.state;
        if (!state) return [];
        return Object.values(state.roster.characters).filter(c => c.tier !== 'persona');
    };
    const formatter = createDisplayFormatter({
        getSettings: () => getSettings().display,
        getCharacters: otherCharacters,
    });

    const mf = ctx().messageFormatter;
    if (!mf || typeof mf.addHook !== 'function') {
        console.warn(LOG, 'this SillyTavern has no message formatter hooks; the HUD bar, cast strip and dialogue hover are off');
        return { available: false, rerender: () => {} };
    }
    mf.addHook(function storyEngineBeforeRegex(mes, c) {
        try { return formatter.beforeRegex(mes, c); } catch (e) { console.error(LOG, 'display (before) failed', e); return mes; }
    }, { stage: mf.stage.BEFORE_REGEX, order: mf.order.EARLY });
    mf.addHook(function storyEngineAfterMarkdown(html, c) {
        try { return formatter.afterMarkdown(html, c); } catch (e) { console.error(LOG, 'display (after) failed', e); return html; }
    }, { stage: mf.stage.AFTER_MARKDOWN, order: mf.order.NORMAL });

    const generating = () => {
        const stop = document.querySelector('#mes_stop');
        return Boolean(stop && getComputedStyle(stop).display !== 'none');
    };

    /** Redraw the narrator messages on screen (after a switch changes or the cast changes). */
    function rerender(limit = 60) {
        const c = ctx();
        const chat = c.chat ?? [];
        const start = Math.max(0, chat.length - limit);
        for (let i = start; i < chat.length; i++) {
            const m = chat[i];
            if (!m || m.is_user || m.is_system) continue;
            const el = document.querySelector(`#chat .mes[mesid="${i}"]`);
            if (!el || el.querySelector('#curEditTextarea')) continue;
            if (i === chat.length - 1 && generating()) continue;
            try { c.updateMessageBlock(i, m); } catch (e) { console.error(LOG, `could not redraw message #${i}`, e); }
        }
    }

    // Chips show names and traits, so redraw when those change (not on every state change).
    let signature = '';
    engine.onUpdate(() => {
        const sig = JSON.stringify(otherCharacters().map(ch => [ch.id, ch.name, ch.aliases, ch.tier, ch.fields]));
        if (sig !== signature) {
            const first = signature === '';
            signature = sig;
            if (!first || sig !== '[]') rerender();
        }
    });

    return { available: true, rerender, formatter };
}
