// The thin layer between the engine and SillyTavern. Everything ST-specific is here.
// Verified against ST 1.19.0/1.19.1: see docs/sillytavern-notes.md.

import { defaultRng } from '../core/util.js';

export const EXTENSION_VERSION = '0.5.12';
export const SETTINGS_KEY = 'story_engine';
export const PROMPT_KEY = 'story_engine';

export const DEFAULT_SETTINGS = Object.freeze({
    tokenCap: 500,
    position: 1,   // extension_prompt_types.IN_CHAT (script.js:484-489)
    depth: 0,
    role: 0,       // extension_prompt_roles.SYSTEM (script.js:494-498)
});

// In-chat display (v0.2.0). Off = the message is drawn exactly as written.
// The character strip was called the cast strip until v0.3.2 (a cast is a generator, never a list of
// characters); its old setting is carried over once.
export const DEFAULT_DISPLAY = Object.freeze({ hudBar: true, characterStrip: true, dialogueHover: true });

const ctx = () => globalThis.SillyTavern.getContext();

export function getSettings() {
    const all = ctx().extensionSettings;
    if (!all[SETTINGS_KEY] || typeof all[SETTINGS_KEY] !== 'object') all[SETTINGS_KEY] = {};
    const s = all[SETTINGS_KEY];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[k] === undefined) s[k] = v;
    }
    if (!s.casts || typeof s.casts !== 'object') s.casts = {};          // cast index (files are user files)
    if (!s.cardCasts || typeof s.cardCasts !== 'object') s.cardCasts = {};  // card or group -> default cast id
    if (!s.settingFiles || typeof s.settingFiles !== 'object') s.settingFiles = {};    // setting file index (files are user files)
    if (!s.cardSettings || typeof s.cardSettings !== 'object') s.cardSettings = {};    // card or group -> default setting file id
    if (!s.display || typeof s.display !== 'object') s.display = {};
    if ('castStrip' in s.display) {
        if (typeof s.display.characterStrip !== 'boolean' && typeof s.display.castStrip === 'boolean') s.display.characterStrip = s.display.castStrip;
        delete s.display.castStrip;
    }
    for (const [k, v] of Object.entries(DEFAULT_DISPLAY)) {
        if (typeof s.display[k] !== 'boolean') s.display[k] = v;
    }
    return s;
}

/** Save extension settings (debounced by SillyTavern). */
function saveSettings() {
    ctx().saveSettingsDebounced?.();
}

/** UTF-8 text -> base64, in chunks (a real cast is about 2 MB). */
function toBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
}

/**
 * Cast files live in SillyTavern's user files (docs/sillytavern-notes.md §16): POST
 * /api/files/upload { name, data: base64 } returns { path: 'user/files/<name>' }; the same path
 * is served for reading and is what /api/files/delete takes.
 */
function userFilesIO(indexKey) {
    return {
        readIndex: () => getSettings()[indexKey],
        writeIndex: async (index) => {
            getSettings()[indexKey] = index;
            saveSettings();
        },
        readFile: (name) => castIO.readFile(name),
        writeFile: (name, text) => castIO.writeFile(name, text),
        deleteFile: (name) => castIO.deleteFile(name),
    };
}

export const castIO = {
    readIndex: () => getSettings().casts,
    writeIndex: async (index) => {
        getSettings().casts = index;
        saveSettings();
    },
    readFile: async (name) => {
        const r = await fetch(`/user/files/${encodeURIComponent(name)}`, { cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.text();
    },
    writeFile: async (name, text) => {
        const r = await fetch('/api/files/upload', {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ name, data: toBase64(text) }),
        });
        if (!r.ok) throw new Error(`SillyTavern refused the file (HTTP ${r.status}): ${await r.text()}`);
    },
    deleteFile: async (name) => {
        await fetch('/api/files/delete', {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ path: `user/files/${name}` }),
        });
    },
};

/** Setting files live in user files too (v0.4.0), with their own index. */
export const settingIO = userFilesIO('settingFiles');

/**
 * A setting's library of spaces (v0.4.1, REQUIREMENTS.md SP-14b): one user file per setting,
 * "<setting id>.library.json" (docs/sillytavern-notes.md §16). Uploading overwrites the file
 * (files.js:28-52); a file that isn't there yet is a 404 (users.js:1074-1077) and an empty library.
 * Any other failure is an error, so an unreadable library is never overwritten as if it were empty.
 */
export const libraryIO = {
    read: async (name) => {
        const r = await fetch(`/user/files/${encodeURIComponent(name)}`, { cache: 'no-store' });
        if (r.status === 404) return null;
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.text();
    },
    write: (name, text) => castIO.writeFile(name, text),
};

/** The current card (or group) as a settings key: characterId / groupId (st-context.js:123-124). */
function cardKey() {
    const c = ctx();
    if (c.groupId) return `group:${c.groupId}`;
    const ch = c.characters?.[c.characterId];
    return ch?.avatar ? `card:${ch.avatar}` : null;
}

/**
 * The utility model (Phase 3, REQUIREMENTS.md U-3a to U-3e; docs/sillytavern-notes.md §7). The profile is
 * one Connection Manager profile, picked once for every chat in this extension's settings, with no
 * default. Requests go through ConnectionManagerRequestService.sendRequest, which builds the request
 * from that profile and never touches the active connection (U-3b).
 */
function connectionManagerOff() {
    const c = ctx();
    return Boolean(c.extensionSettings?.disabledExtensions?.includes?.('connection-manager'));
}

function utilityStatus() {
    const id = getSettings().utilityProfile ?? null;
    if (!id) return { on: false, profileId: null, profileName: null, why: 'needs a utility model' };
    // U-3d: a disabled Connection Manager or a deleted profile counts as no profile; the panel says which.
    if (connectionManagerOff()) return { on: false, profileId: id, profileName: null, why: 'the Connection Manager extension is turned off' };
    const profile = (ctx().extensionSettings?.connectionManager?.profiles ?? []).find(p => p.id === id);
    if (!profile) return { on: false, profileId: id, profileName: null, why: 'the utility profile was deleted' };
    return { on: true, profileId: id, profileName: profile.name ?? id, why: null };
}

function utilityProfiles() {
    if (connectionManagerOff()) return [];
    const service = ctx().ConnectionManagerRequestService;
    try {
        const list = typeof service?.getSupportedProfiles === 'function'
            ? service.getSupportedProfiles()
            : (ctx().extensionSettings?.connectionManager?.profiles ?? []);
        return list.map(p => ({ id: p.id, name: p.name ?? p.id }));
    } catch {
        return [];
    }
}

/**
 * One request to the utility model. The call's own max output tokens, temperature and reasoning effort
 * override the profile's preset; the rest of the preset applies (U-3e; sillytavern-notes §7:
 * includePreset is the default and overridePayload is spread into the request). Returns the reply text.
 */
async function callUtility(profileId, messages, { signal, maxTokens, temperature, reasoningEffort }) {
    const service = ctx().ConnectionManagerRequestService;
    if (!service?.sendRequest) throw new Error('Connection Manager is not available');
    const r = await service.sendRequest(profileId, messages, maxTokens, { stream: false, signal, extractData: true, includePreset: true }, { temperature, reasoning_effort: reasoningEffort });
    if (typeof r === 'string') return r;
    return String(r?.content ?? '');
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
        // P-11: the open group chat's member cards and which are muted, or null in a one-card chat. A group
        // lists its members by avatar file and its muted ones in disabled_members (docs/sillytavern-notes.md §20).
        getGroup: () => {
            const c = ctx();
            if (!c.groupId) return null;
            const g = (c.groups ?? []).find(x => String(x.id) === String(c.groupId));
            if (!g) return null;
            const byAvatar = new Map((c.characters ?? []).map(ch => [ch.avatar, ch]));
            return {
                members: (g.members ?? []).map(avatar => ({ avatar, name: byAvatar.get(avatar)?.name ?? avatar })),
                muted: [...(g.disabled_members ?? [])],
            };
        },
        saveChat: async () => { await ctx().saveChat(); },
        saveMeta: async () => { await ctx().saveMetadata(); },
        setPrompt: (text) => {
            const s = getSettings();
            ctx().setExtensionPrompt(PROMPT_KEY, text, Number(s.position), Number(s.depth), false, Number(s.role));
        },
        // I-8, I-13: the tokens of the text itself. For Chat Completion, SillyTavern counts an extension's
        // string as a whole chat message (tokenizers.js:457, counterWrapperOpenAIAsync), and with a
        // tiktoken model the server adds 3 per message plus 3 padding (src/endpoints/tokenizers.js
        // openai/count), so "Monday" counts as 7. That overhead is the same for every string: it is
        // measured on "a" (one token) and taken off (docs/sillytavern-notes.md §19).
        countTokens: async (text) => {
            const c = ctx();
            const n = await c.getTokenCountAsync(text);
            if (!n) return 0;
            const overhead = Math.max(0, (await c.getTokenCountAsync('a')) - 1);
            return Math.max(1, n - overhead);
        },
        getSettings,
        rng: defaultRng(),
        versions: () => ({ extension: EXTENSION_VERSION, sillyTavern: stVersion() }),
        castIO,
        getCardCast: () => {
            const k = cardKey();
            return k ? getSettings().cardCasts[k] ?? null : null;
        },
        setCardCast: async (id) => {
            const k = cardKey();
            if (!k) return;
            getSettings().cardCasts[k] = id;
            saveSettings();
        },
        settingIO,
        libraryIO,
        utilityStatus,
        utilityProfiles,
        setUtilityProfile: async (id) => {
            const s = getSettings();
            if (id) s.utilityProfile = String(id);
            else delete s.utilityProfile;
            saveSettings();
        },
        callUtility,
        getCardSetting: () => {
            const k = cardKey();
            return k ? getSettings().cardSettings[k] ?? null : null;
        },
        setCardSetting: async (id) => {
            const k = cardKey();
            if (!k) return;
            if (id) getSettings().cardSettings[k] = id;
            else delete getSettings().cardSettings[k];
            saveSettings();
        },
    };
}
