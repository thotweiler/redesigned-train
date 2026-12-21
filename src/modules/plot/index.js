// Plot module, Phase 3 part: the scene mode word (REQUIREMENTS.md US-24, 5.3), stored per turn so the Plot
// module of Phase 4d (pacing, pushes, holding beats) can use it. Nothing is injected from it yet. The rest of
// the module (fronts, clocks, open threads, pacing, pushes) arrives in Phase 4d under this id, so adding it
// rewrites no other module (docs/module-plot.md).
//
// slice: { sceneModes: [{ at, mode, changeId }] }   one per turn that reported one, in chat order

import { isPlainObject } from '../../core/util.js';

/** The scene mode words and their one-line definitions (REQUIREMENTS.md 5.3). */
export const SCENE_MODES = Object.freeze({
    intimate: 'a private, close moment between the player\'s character and one other character.',
    personal: 'a quiet conversation about the characters\' own lives or feelings.',
    social: 'an easy interaction among several characters with no urgent stakes.',
    active: 'action with stakes, such as travel, a fight, a chase or a search.',
    transition: 'moving between places or passing time; the scene is ending or starting.',
});

const DEFINITIONS = Object.entries(SCENE_MODES).map(([w, d]) => `${w}: ${d}`).join(' ');

export const SCENE_MODE_PROMPT = `"sceneMode": "<word>" the one word for the scene as the player's new message leaves it. Report it every time. Words: ${DEFINITIONS}`;

/** Read the call's `sceneMode` (US-24): one word from 5.3. */
export function readSceneMode(value) {
    const w = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!Object.hasOwn(SCENE_MODES, w)) {
        const shown = isPlainObject(value) || Array.isArray(value) ? JSON.stringify(value) : String(value ?? '');
        return { changes: [], notes: [{ level: 'warn', text: `"${shown}" isn't a scene mode (${Object.keys(SCENE_MODES).join(', ')}), so it was left out.` }] };
    }
    return { changes: [{ type: 'sceneMode.set', data: { mode: w } }] };
}

export const plotModule = {
    id: 'plot',
    version: 1,
    name: 'Plot (scene mode)',
    reads: [],
    initialState: () => ({ sceneModes: [] }),
    turnFields: {
        sceneMode: { prompt: SCENE_MODE_PROMPT, read: readSceneMode, order: 90 },
    },
    changes: {
        'sceneMode.set': {
            validate(data) {
                const w = String(data?.mode ?? '').toLowerCase();
                return Object.hasOwn(SCENE_MODES, w) ? { ok: true, data: { mode: w } } : { ok: false, reason: `"${data?.mode}" isn't a scene mode.` };
            },
            apply(slice, data, ctx) {
                // One scene mode per turn: a later report on the same message replaces the earlier one.
                const list = (slice.sceneModes ?? []).filter(s => s.at !== (ctx.at ?? -1));
                list.push({ at: ctx.at ?? -1, mode: data.mode, changeId: ctx.changeId ?? null });
                slice.sceneModes = list;
                return slice;
            },
            describe(data) {
                return `Scene mode: ${data.mode} (${SCENE_MODES[data.mode] ?? ''})`.replace(/ \(\)$/, '').replace(/\.\)$/, ').');
            },
        },
    },
};

/** The scene mode now: the latest turn's, or null. */
export function sceneModeNow(state) {
    const list = state?.modules?.plot?.sceneModes ?? [];
    return list.length ? list[list.length - 1] : null;
}
