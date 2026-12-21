// Story Engine: SillyTavern entry point.
// Loads the engine, wires ST events, registers the generation interceptor, builds the panel.

import { Engine } from './src/core/engine.js';
import { createRegistry } from './src/registry-setup.js';
import { createHost, getSettings } from './src/st/host.js';
import { createPanel } from './src/st/panel.js';
import { installDisplay } from './src/st/display.js';

const LOG = '[Story Engine]';
let personaModule = null;
let stVersion = 'unknown';

const host = createHost({
    // user_avatar is exported by personas.js but not on getContext() (notes §11).
    getPersonaKey: () => personaModule?.user_avatar ?? null,
    stVersion: () => stVersion,
});
const registry = createRegistry();
const engine = new Engine(host, registry);

// Handle for debugging in the browser console and for the end-to-end test.
globalThis.StoryEngine = { engine, registry };

// generate_interceptor (manifest) -> awaited by ST before the prompt is built (notes §1).
// Its first argument is ST's per-generation copy of the chat (script.js:4501-4527): changing a
// message there changes only the prompt, never the saved chat.
// Its third argument aborts the generation (extensions.js:2024-2049): Stop during the utility call
// cancels the call and SillyTavern writes no reply (REQUIREMENTS.md U-1g).
globalThis.storyEngineInterceptor = async function (coreChat, _contextSize, abort, type) {
    const r = await engine.onGenerate(type, coreChat);
    if (r?.stopped && typeof abort === 'function') abort(true);
};

let refreshTimer = null;
function scheduleInject() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        engine.inject().catch(e => console.error(LOG, 'refresh failed', e));
    }, 150);
}

async function init() {
    const { eventSource, eventTypes } = SillyTavern.getContext();
    try {
        personaModule = await import('../../../personas.js');
    } catch (e) {
        console.warn(LOG, 'could not read the active persona id; using the persona name instead', e);
    }
    try {
        const r = await fetch('/version');
        if (r.ok) {
            const v = await r.json();
            stVersion = `${v.pkgVersion}${v.gitBranch ? ` '${v.gitBranch}'` : ''}${v.gitRevision ? ` (${v.gitRevision})` : ''}`;
        }
    } catch { /* version is only for the copy block */ }

    getSettings();
    const display = installDisplay(engine);
    globalThis.StoryEngine.display = display;
    createPanel(engine, display);

    eventSource.on(eventTypes.CHAT_CHANGED, async () => {
        engine.onChatChanged();
        try { await engine.loadChatCast(); } catch (e) { console.error(LOG, 'could not load the chat\'s cast', e); }
        scheduleInject();
    });
    // A new swipe is starting: strip our roll set and space build before ST copies them into the new
    // swipe (notes §3). Swiping back to an existing swipe brings its own back.
    eventSource.on(eventTypes.MESSAGE_SWIPED, async (mesId) => { engine.onSwipeStarted(Number(mesId)); await engine.onSwiped(Number(mesId)); });
    // A deleted reply may leave a later reply as the first to go somewhere: its space is built (SP-6).
    eventSource.on(eventTypes.MESSAGE_DELETED, () => engine.onMessageDeleted());
    eventSource.on(eventTypes.MESSAGE_RECEIVED, (mesId, type) => engine.onReplyReceived(Number(mesId), type));
    // Editing a message from you that holds a utility patch runs the call again for it (S-4b).
    eventSource.on(eventTypes.MESSAGE_EDITED, (mesId) => engine.onMessageEdited(Number(mesId)));
    eventSource.on(eventTypes.GENERATION_ENDED, () => engine.onGenerationEnded());
    // Remembered facts (P-6d): before each World Info scan, take out the tagged entries about characters who
    // are neither present nor named, and places that aren't the current space (docs/sillytavern-notes.md §18, §21).
    if (eventTypes.WORLDINFO_ENTRIES_LOADED) eventSource.on(eventTypes.WORLDINFO_ENTRIES_LOADED, (lists) => { engine.gateLore(lists); });
    // Stop: cancel the utility call if it is running (U-1g), then tidy up like any ended generation.
    eventSource.on(eventTypes.GENERATION_STOPPED, () => { engine.stopUtility(); engine.onGenerationEnded(); });
    // Everything else is just "something changed": rebuild from the chat (notes §5).
    for (const ev of ['MESSAGE_DELETED', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_SWIPE_DELETED', 'MESSAGE_SENT', 'PERSONA_CHANGED', 'PERSONA_UPDATED']) {
        if (eventTypes[ev]) eventSource.on(eventTypes[ev], scheduleInject);
    }
    try { await engine.loadChatCast(); } catch (e) { console.error(LOG, 'could not load the chat\'s cast', e); }
    scheduleInject();
    console.log(LOG, 'loaded');
}

const { eventSource, eventTypes } = SillyTavern.getContext();
eventSource.on(eventTypes.APP_READY, init);
