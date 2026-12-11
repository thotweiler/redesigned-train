// The thin layer between the engine and SillyTavern. Everything ST-specific is here.
// Verified against ST 1.19.0/1.19.1: see docs/sillytavern-notes.md.

import { defaultRng } from '../core/util.js';

export const EXTENSION_VERSION = '0.2.0';
export const SETTINGS_KEY = 'story_engine';
export const PROMPT_KEY = 'story_engine';

export const DEFAULT_SETTINGS = Object.freeze({
    tokenCap: 500,
    position: 1,   // extension_prompt_types.IN_CHAT (script.js:484-489)
    depth: 0,
    role: 0,       // extension_prompt_roles.SYSTEM (script.js:494-498)
});

// In-chat display (v0.2.0). Off = the message is drawn exactly as written.
export const DEFAULT_DISPLAY = Object.freeze({ hudBar: true, castStrip: true, dialogueHover: true });

const ctx = () => globalThis.SillyTavern.getContext();

export function getSettings() {
    const all = ctx().extensionSettings;
    if (!all[SETTINGS_KEY] || typeof all[SETTINGS_KEY] !== 'object') all[SETTINGS_KEY] = {};
    const s = all[SETTINGS_KEY];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[k] === undefined) s[k] = v;
    }
    if (!s.display || typeof s.display !== 'object') s.display = {};
    for (const [k, v] of Object.entries(DEFAULT_DISPLAY)) {
        if (typeof s.display[k] !== 'boolean') s.display[k] = v;
    }
    return s;
}

/**
 * @param {{ getPersonaKey: () => string|null, stVersion: () => string }} deps
 */
export function createHost({ getPersonaKey, stVersion }) {
    return {
        // Always read fresh: ST reassigns chat_metadata on every chat switch (notes §4).
        getChat: () => ctx().chat,
        getMeta: () => ctx().chatMetadata,
        getChatId: () => ctx().getCurrentChatId?.() ?? null,
        getPersona: () => {
            const c = ctx();
            return {
                key: getPersonaKey() ?? c.name1 ?? 'default',
                name: c.name1 ?? 'You',
                description: c.powerUserSettings?.persona_description ?? '',
            };
        },
        saveChat: async () => { await ctx().saveChat(); },
        saveMeta: async () => { await ctx().saveMetadata(); },
        setPrompt: (text) => {
            const s = getSettings();
            ctx().setExtensionPrompt(PROMPT_KEY, text, Number(s.position), Number(s.depth), false, Number(s.role));
        },
        countTokens: (text) => ctx().getTokenCountAsync(text),
        getSettings,
        rng: defaultRng(),
        versions: () => ({ extension: EXTENSION_VERSION, sillyTavern: stVersion() }),
    };
}
