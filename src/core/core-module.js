// Core module: the utility call's fields that belong to no plug-in module (REQUIREMENTS.md 5.2, owner
// "Core"): `timeSkip` (US-16, P-8; src/core/time-skip.js) and `observed` (US-15) for the contradiction flags
// (P-10a, P-10b; src/core/flags.js). Its state is the chat's `core` slice, message-keyed like every change.
//
// core slice: { timeSkips: [{ at, turn, minutes, changeId }], flags: [...], flagChoices: { <flag id>: {...} } }

import { readTimeSkip, TIME_SKIP_CHANGES, TIME_SKIP_PROMPT } from './time-skip.js';
import { FLAG_CHANGES, OBSERVED_PROMPT, readObserved } from './flags.js';

export const coreModule = {
    id: 'core',
    version: 1,
    name: 'Time skips and contradiction flags',
    core: true,
    slice: 'core',
    initialState: () => ({ timeSkips: [], flags: [], flagChoices: {} }),
    turnFields: {
        // Read first, so its flags are worked out against the state before the rest of the patch (P-10b).
        observed: { prompt: OBSERVED_PROMPT, read: readObserved, order: 1 },
        timeSkip: { prompt: TIME_SKIP_PROMPT, read: readTimeSkip, order: 80 },
    },
    changes: { ...TIME_SKIP_CHANGES, ...FLAG_CHANGES },
};
