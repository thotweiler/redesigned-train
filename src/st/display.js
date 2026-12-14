// Plugs the in-chat display (src/core/display.js) into SillyTavern's message formatter.
// Verified in ST 1.19.0: getContext().messageFormatter.addHook(fn, { stage, order }) runs
// synchronous string hooks inside messageFormatting, before DOMPurify (script.js:1855, 1948;
// scripts/message-formatter.js). Classes in message HTML get a "custom-" prefix except fa-*
// (scripts/chats.js:1920-1932), so style.css targets .custom-se-*. Notes §15.

import { createDisplayFormatter, placeCard } from '../core/display.js';
import { getSettings } from './host.js';

const LOG = '[Story Engine]';
const ctx = () => globalThis.SillyTavern.getContext();

export function installDisplay(engine) {
    const otherCharacters = () => {
        const state = engine.stateNow()?.state;
        if (!state) return [];
        return Object.values(state.roster.characters).filter(c => c.madeFrom !== 'persona');
    };
    const formatter = createDisplayFormatter({
        getSettings: () => getSettings().display,
        getCharacters: otherCharacters,
        getReading: (id) => engine.hudReadingOf(id),
        // From Phase 3 the strip follows the roster (C-R12); with the roster not in use, it shows who the reply names.
        getRoster: (id) => {
            const ids = engine.rosterAt(id);
            if (!Array.isArray(ids)) return null;
            const chars = engine.stateNow()?.state?.roster?.characters ?? {};
            return ids.map(x => chars[x]).filter(c => c && c.madeFrom !== 'persona');
        },
    });

    const mf = ctx().messageFormatter;
    if (!mf || typeof mf.addHook !== 'function') {
        console.warn(LOG, 'this SillyTavern has no message formatter hooks; the HUD bar, character strip and dialogue hover are off');
        return { available: false, rerender: () => {} };
    }
    mf.addHook(function storyEngineBeforeRegex(mes, c) {
        try { return formatter.beforeRegex(mes, c); } catch (e) { console.error(LOG, 'display (before) failed', e); return mes; }
    }, { stage: mf.stage.BEFORE_REGEX, order: mf.order.EARLY });
    mf.addHook(function storyEngineAfterMarkdown(html, c) {
        try { return formatter.afterMarkdown(html, c); } catch (e) { console.error(LOG, 'display (after) failed', e); return html; }
    }, { stage: mf.stage.AFTER_MARKDOWN, order: mf.order.NORMAL });

    const cards = installFloatingCards();

    const generating = () => {
        const stop = document.querySelector('#mes_stop');
        return Boolean(stop && getComputedStyle(stop).display !== 'none');
    };

    /** Redraw the narrator messages on screen (after a switch changes or the cast changes). */
    function rerender(limit = 60) {
        cards.hide();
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
        const sig = JSON.stringify(otherCharacters().map(ch => [ch.id, ch.name, ch.aliases, ch.madeFrom, ch.fields]));
        if (sig !== signature) {
            const first = signature === '';
            signature = sig;
            if (!first || sig !== '[]') rerender();
        }
    });

    return { available: true, rerender, formatter, cards };
}

const TRIGGER = '.custom-se-dlg, .custom-se-chip';
export const FLOAT_ID = 'story_engine_card';

/**
 * Hover and tap cards. A message's own card (.custom-se-card) stays hidden: SillyTavern clips
 * anything that sticks out below a message (.mes_block { overflow-y: clip }, style.css:1510-1516),
 * so the card would be cut off under the last lines of a reply. Instead one floating card lives
 * on <body>, gets a copy of the hovered card, and is placed fully on screen (placeCard).
 * Mouse: shows on hover. Touch and keyboard: shows on tap or focus, hides on a tap elsewhere,
 * Escape, or scrolling.
 */
function installFloatingCards() {
    let float = null;
    let current = null;
    let pinned = false;

    const ensure = () => {
        if (float && float.isConnected) return float;
        float = document.createElement('div');
        float.id = FLOAT_ID;
        float.className = 'se-float-card';
        float.setAttribute('role', 'tooltip');
        float.hidden = true;
        document.body.append(float);
        return float;
    };
    const triggerOf = (node) => {
        const t = node instanceof Element ? node.closest(TRIGGER) : null;
        return t && t.closest('#chat') ? t : null;
    };
    // An inline line can wrap: anchor to the piece of it nearest the pointer (or its last piece).
    const anchorRect = (t, y) => {
        const rects = [...t.getClientRects()].filter(r => r.width || r.height);
        if (!rects.length) return t.getBoundingClientRect();
        if (Number.isFinite(y)) {
            const hit = rects.find(r => y >= r.top - 2 && y <= r.bottom + 2);
            if (hit) return hit;
        }
        return rects[rects.length - 1];
    };

    function show(t, y) {
        const src = t.querySelector(':scope > .custom-se-card');
        if (!src) return;
        const f = ensure();
        f.replaceChildren(...[...src.childNodes].map(n => n.cloneNode(true)));
        f.hidden = false;
        f.style.left = '0px';
        f.style.top = '0px';
        const pos = placeCard(anchorRect(t, y), { width: f.offsetWidth, height: f.offsetHeight },
            { width: document.documentElement.clientWidth || window.innerWidth, height: window.innerHeight });
        f.style.left = `${Math.round(pos.left)}px`;
        f.style.top = `${Math.round(pos.top)}px`;
        f.dataset.side = pos.side;
        current = t;
    }
    function hide() {
        if (float) float.hidden = true;
        current = null;
        pinned = false;
    }

    document.addEventListener('mouseover', (e) => {
        const t = triggerOf(e.target);
        if (t && t !== current) { pinned = false; show(t, e.clientY); }
    });
    document.addEventListener('mouseout', (e) => {
        if (!current || pinned) return;
        if (e.relatedTarget instanceof Node && current.contains(e.relatedTarget)) return;
        if (triggerOf(e.target) === current) hide();
    });
    document.addEventListener('focusin', (e) => {
        const t = triggerOf(e.target);
        if (t) { show(t); pinned = true; }
    });
    document.addEventListener('focusout', (e) => {
        if (current && triggerOf(e.target) === current) hide();
    });
    document.addEventListener('click', (e) => {
        const t = triggerOf(e.target);
        if (t) { if (t !== current) show(t, e.clientY); pinned = true; return; }
        if (current) hide();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && current) hide(); });
    document.addEventListener('scroll', () => { if (current) hide(); }, true);
    window.addEventListener('resize', () => { if (current) hide(); });

    return { hide, element: () => float };
}
