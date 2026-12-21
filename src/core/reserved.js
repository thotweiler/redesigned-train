// Names reserved for modules that are planned but not built yet, so that nothing built before
// them takes their names and casts written now keep working when they arrive.
// Contact & senses: planned 2026-12-11 (docs/module-contact-senses.md, phase-2-design.md §12).

/** Module ids reserved for planned modules: id -> what it is. */
export const RESERVED_MODULES = Object.freeze({
    contact: 'Contact & senses (planned, after Phase 4b)',
    // Owners of utility-call patch fields not built yet (REQUIREMENTS.md U-13, 5.2).
    // The continuity ledger was retired before it was built (P-6a, 2026-12-21); the name stays reserved.
    continuity: 'Continuity ledger (retired, never built)',
    items: 'Items (Phase 4a)',
    knowledge: 'Knowledge and secrets (Phase 4a)',
    relationships: 'Relationships (Phase 4c)',
    // "spaces" was reserved here until the Spaces module was built (v0.4.1); its per-turn field
    // spaceChanges (Phase 3) stays reserved for it below. "plot" was reserved here until v0.5.13
    // built its scene mode word (US-24); its other fields (Phase 4d) stay reserved for it below.
});

/**
 * Every patch field of the utility call (REQUIREMENTS.md 5.2, U-13): field -> { us, owner, built }.
 * `owner` is the module id that reads it; `built` the release that built it, or null. The utility prompt
 * describes only built fields (U-15); a patch item in any other field is dropped and logged (U-5b).
 * Sub-fields are written "observed.secretsUsed".
 */
export const PATCH_FIELDS = Object.freeze({
    requests: Object.freeze({ us: 'US-1', owner: 'dice', built: '0.5.0' }),
    promotions: Object.freeze({ us: 'US-2', owner: 'dice', built: '0.5.0' }),
    extras: Object.freeze({ us: 'US-3', owner: 'scene', built: '0.5.0' }),
    space: Object.freeze({ us: 'US-4', owner: 'spaces', built: '0.5.0' }),
    region: Object.freeze({ us: 'US-5', owner: 'spaces', built: '0.5.0' }),
    present: Object.freeze({ us: 'US-6', owner: 'scene', built: '0.5.5' }),
    // Built in v0.5.5, taken out of the utility call in v0.5.8 until Phase 4e (decided 2026-12-19).
    positions: Object.freeze({ us: 'US-7', owner: 'scene', built: null }),
    intensity: Object.freeze({ us: 'US-8', owner: 'scene', built: '0.5.5' }),
    status: Object.freeze({ us: 'US-9', owner: 'scene', built: '0.5.5' }),
    whereabouts: Object.freeze({ us: 'US-10', owner: 'scene', built: '0.5.5' }),
    updates: Object.freeze({ us: 'US-11', owner: 'roster', built: '0.5.5' }),
    changeEvents: Object.freeze({ us: 'US-12', owner: 'roster', built: '0.5.5' }),
    movementMode: Object.freeze({ us: 'US-13', owner: 'roster', built: '0.5.5' }),
    continuityFacts: Object.freeze({ us: 'US-14', owner: 'continuity', built: null }),
    observed: Object.freeze({ us: 'US-15', owner: 'core', built: '0.5.13' }),
    timeSkip: Object.freeze({ us: 'US-16', owner: 'core', built: '0.5.13' }),
    items: Object.freeze({ us: 'US-17, US-18', owner: 'items', built: null }),
    conditions: Object.freeze({ us: 'US-19', owner: 'roster', built: null }),
    reveals: Object.freeze({ us: 'US-20', owner: 'knowledge', built: null }),
    interacting: Object.freeze({ us: 'US-21', owner: 'relationships', built: null }),
    relationships: Object.freeze({ us: 'US-22', owner: 'relationships', built: null }),
    links: Object.freeze({ us: 'US-23', owner: 'relationships', built: null }),
    sceneMode: Object.freeze({ us: 'US-24', owner: 'plot', built: '0.5.13' }),
    threads: Object.freeze({ us: 'US-25', owner: 'plot', built: null }),
    pushReport: Object.freeze({ us: 'US-26', owner: 'plot', built: null }),
    proposedClocks: Object.freeze({ us: 'US-27', owner: 'plot', built: null }),
    stances: Object.freeze({ us: 'US-28', owner: 'plot', built: null }),
    circumstance: Object.freeze({ us: 'US-29', owner: 'plot', built: null }),
    contact: Object.freeze({ us: 'US-30', owner: 'contact', built: null }),
    emissions: Object.freeze({ us: 'US-30', owner: 'contact', built: null }),
    spaceChanges: Object.freeze({ us: 'US-31', owner: 'spaces', built: '0.5.13' }),
    searches: Object.freeze({ us: 'US-32', owner: 'items', built: null }),
    'observed.secretsUsed': Object.freeze({ us: 'US-33', owner: 'knowledge', built: null }),
    names: Object.freeze({ us: 'US-34', owner: 'scene', built: '0.5.5' }),
});

/** Per-turn fields not built yet, reserved for their planned module: field -> module id. */
export const RESERVED_TURN_FIELDS = Object.freeze(Object.fromEntries(
    Object.entries(PATCH_FIELDS).filter(([, f]) => !f.built).map(([k, f]) => [k, f.owner]),
));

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
        const owner = PATCH_FIELDS[f]?.owner;
        if (owner && owner !== def.id) p.push(`the per-turn field "${f}" is reserved for the "${owner}" module.`);
        else if (!owner) p.push(`"${f}" isn't a patch field of REQUIREMENTS.md 5.2; reserve it in src/core/reserved.js first (U-13).`);
    }
    return p;
}
