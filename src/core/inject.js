// Assemble the injected text under a hard token cap. See docs/phase-1-design.md section 7.

import { hudInjectionText } from './hud.js';

export const CORE_PRIORITY = { hud: 1000 };

/**
 * Collect lines from the core (HUD date/time) and every enabled module.
 * @returns {Array<{ text, priority, module, order }>}
 */
export function collectLines({ state, registry, enabledIds, log = [], ctx = {} }) {
    const lines = [];
    let order = 0;
    const hudText = hudInjectionText(state.hud);
    if (hudText) lines.push({ text: hudText, priority: CORE_PRIORITY.hud, module: 'core', order: order++ });
    for (const mod of registry.list()) {
        if (typeof mod.inject !== 'function') continue;
        if (!mod.core && !enabledIds.has(mod.id)) continue;
        let out = [];
        try {
            out = mod.inject(state, { ...ctx, registry }) ?? [];
        } catch (e) {
            log.push({ kind: 'inject', level: 'error', at: null, text: `${mod.name ?? mod.id} failed to produce its prompt lines: ${e.message}` });
            continue;
        }
        for (const l of out) {
            if (!l || typeof l.text !== 'string' || !l.text.trim()) continue;
            const priority = Number.isFinite(l.priority) ? l.priority : 0;
            lines.push({ text: l.text.trim(), priority, module: mod.id, order: order++ });
        }
    }
    return lines;
}

/**
 * Keep whole lines, highest priority first, while the total stays within the cap.
 * Lines that don't fit are dropped whole and reported.
 * @param {Array<{text, priority, module, order}>} lines
 * @param {number} cap                       maximum tokens for the joined text
 * @param {(s: string) => Promise<number>|number} countTokens
 * @returns {Promise<{ text: string, kept: object[], dropped: object[], tokens: number }>}
 */
export async function assemble(lines, cap, countTokens, separator = '\n') {
    const sorted = [...lines].sort((a, b) => (b.priority - a.priority) || (a.order - b.order));
    const kept = [];
    const dropped = [];
    let tokens = 0;
    for (const line of sorted) {
        const candidate = [...kept, line].sort((a, b) => (b.priority - a.priority) || (a.order - b.order)).map(l => l.text).join(separator);
        const n = await countTokens(candidate);
        if (n <= cap) {
            kept.push(line);
            tokens = n;
        } else {
            dropped.push(line);
        }
    }
    kept.sort((a, b) => (b.priority - a.priority) || (a.order - b.order));
    const text = kept.map(l => l.text).join(separator);
    return { text, kept, dropped, tokens: text ? tokens : 0 };
}
