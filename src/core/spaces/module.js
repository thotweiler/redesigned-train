// Core module: Spaces (REQUIREMENTS.md S-11, SP-3 to SP-9, SP-13; Phase 2b, v0.4.1).
//
// Owns the setting's story state (state.setting): the current space and region, the chat's
// improvised spaces, and your space kind picks. Everything but the picks is derived on each rebuild
// from the HUD readings and the builds stored on replies (src/core/spaces/resolve.js), so swipes,
// edits and deletes roll it back. Later phases keep their setting state here too (S-11: region
// controllers, stances, known-by lists, fronts). In-story changes to spaces (`spaceChanges`, US-31,
// v0.5.13) are stored here and laid over each space on rebuild (src/core/spaces/changes.js).
//
// Reports from the utility call (Phase 3, src/core/spaces/report.js): 'space.reported' and
// 'region.reported', stored on the player's message and kept in `reports` by message index.
//
// A hand change tied to your latest message (S-6):
//   'kind.picked' { key, location, spaceKind, builtFor: size class id | 'owner', ownerId? }
//     "use this space kind for the place this Location names" (SP-4, SP-13). Undo takes it back.

import { characterCoreInputs } from '../core-inputs.js';
import { isPlainObject } from '../util.js';
import { readRegion, readSpace, REPORT_CHANGES, SPACE_PROMPTS, spacesLists } from './report.js';
import { readSpaceChanges, SPACE_CHANGE_TYPES, SPACE_CHANGES_PROMPT } from './changes.js';

export function initialSettingState() {
    return {
        picks: {},
        reports: {},
        current: { status: 'none', at: null, carried: false, location: null, ref: null, space: null, region: null, regionHow: null, how: 'No HUD yet, so there is no current space.' },
        region: null,
        improvised: {},
        byReply: {},
        needsBuild: [],
        spaceChanges: [],
    };
}

export const spacesModule = {
    id: 'spaces',
    version: 1,
    name: 'Spaces',
    core: true,
    slice: 'setting',
    initialState: initialSettingState,
    // The utility call's fields this module reads (Phase 3, v0.5.0): the space and region the player's message
    // leads to, compared with the HUD of the reply that answers it (SP-3b).
    turnFields: {
        space: { prompt: SPACE_PROMPTS.space, read: readSpace },
        region: { prompt: SPACE_PROMPTS.region, read: readRegion },
        // SP-15a to SP-15c (v0.5.13): in-story changes to a place, words only (src/core/spaces/changes.js).
        spaceChanges: { prompt: SPACE_CHANGES_PROMPT, read: readSpaceChanges },
    },
    utilityLists: (ctx) => spacesLists(ctx),
    changes: {
        ...REPORT_CHANGES,
        ...SPACE_CHANGE_TYPES,
        'kind.picked': {
            validate(data, ctx) {
                if (!isPlainObject(data) || typeof data.key !== 'string' || !data.key) return { ok: false, reason: 'No place was named.' };
                const setting = ctx.setting;
                const kind = setting?.spaceKinds?.[data.spaceKind];
                if (!kind) return { ok: false, reason: `"${data.spaceKind}" isn't a space kind of this setting (${Object.keys(setting?.spaceKinds ?? {}).join(', ')}).` };
                let builtFor = data.builtFor ?? null;
                let ownerId = null;
                // SP-7c: with no size named, a space kind built for its owner is built for the owner picked, when
                // that owner's weight is known; otherwise the space kind's default size class.
                if (builtFor === null) {
                    const c = kind.builtForOwner ? ctx.state.roster.characters[data.ownerId] : null;
                    let w = null;
                    try { w = c ? characterCoreInputs(c, { setting }).inputs.weight?.value ?? null : null; } catch { w = null; }
                    builtFor = w > 0 ? 'owner' : kind.defaultSizeClass;
                }
                if (builtFor === 'owner') {
                    const c = ctx.state.roster.characters[data.ownerId];
                    if (!c) return { ok: false, reason: 'Built for its owner: pick the owner, a character in this chat.' };
                    const w = characterCoreInputs(c, { setting }).inputs.weight?.value ?? null;
                    if (!(w > 0)) return { ok: false, reason: `${c.name}'s weight is unknown, so a space can't be built to ${c.name}'s size. Give ${c.name} a weight first.` };
                    ownerId = c.id;
                } else if (!setting.rules.sizeClasses[builtFor]) {
                    return { ok: false, reason: `"${builtFor}" isn't a size class of this setting (${Object.keys(setting.rules.sizeClasses).join(', ')}), or "owner".` };
                }
                return { ok: true, data: { key: data.key, location: String(data.location ?? data.key), spaceKind: kind.id, builtFor, ownerId } };
            },
            apply(slice, data, ctx) {
                slice.picks = { ...(slice.picks ?? {}), [data.key]: { spaceKind: data.spaceKind, builtFor: data.builtFor, ownerId: data.ownerId, changeId: ctx.changeId ?? null } };
                return slice;
            },
            describe(data, ctx) {
                const s = ctx.setting;
                const kind = s?.spaceKinds?.[data.spaceKind]?.name ?? data.spaceKind;
                const who = data.builtFor === 'owner'
                    ? `built for its owner, ${ctx.state.roster.characters[data.ownerId]?.name ?? data.ownerId}`
                    : `built for the ${s?.rules?.sizeClasses?.[data.builtFor]?.name ?? data.builtFor} size class`;
                return `Space kind picked for "${data.location ?? data.key}": ${kind}, ${who}.`;
            },
        },
    },
};
