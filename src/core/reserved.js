// Names reserved for modules that are planned but not built yet, so that nothing built before
// them takes their names and casts written now keep working when they arrive.
// Contact & senses: planned 2026-12-11 (docs/module-contact-senses.md, phase-2-design.md §12).

/** Module ids reserved for planned modules: id -> what it is. */
export const RESERVED_MODULES = Object.freeze({
    contact: 'Contact & senses (planned, after Phase 4b)',
    // "spaces" was reserved here until the Spaces module was built (v0.4.1); its per-turn field
    // spaceChanges (Phase 3) stays reserved for it below.
});

/** Per-turn fields (Phase 3 utility-call output) reserved for a planned module: field -> module id. */
export const RESERVED_TURN_FIELDS = Object.freeze({
    contact: 'contact',
    emissions: 'contact',
    // In-story changes to spaces (REQUIREMENTS.md US-31, SP-15a to SP-15e; 2026-12-13).
    spaceChanges: 'spaces',
});

/**
 * Dice cast keys kept unread until their module arrives: where -> { key: module name }.
 * The top-level `fronts` and `contact` sections moved to the setting file (REQUIREMENTS.md F-7,
 * 2026-12-13): a dice cast that still has one loads with a warning (src/core/cast/load.js).
 */
export const RESERVED_CAST_KEYS = Object.freeze({
    top: Object.freeze({}),
    bodyPlan: Object.freeze({ contact: 'the Contact & senses module' }),
});

/**
 * Problems with a module definition that claims a reserved per-turn field it doesn't own.
 * (The reserved module ids themselves stay registrable: the planned module will use them.)
 */
export function reservedProblems(def) {
    const p = [];
    const fields = def?.turnFields && typeof def.turnFields === 'object' ? Object.keys(def.turnFields) : [];
    for (const f of fields) {
        const owner = RESERVED_TURN_FIELDS[f];
        if (owner && owner !== def.id) p.push(`the per-turn field "${f}" is reserved for the "${owner}" module.`);
    }
    return p;
}
