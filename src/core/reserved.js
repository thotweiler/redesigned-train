// Names reserved for modules that are planned but not built yet, so that nothing built before
// them takes their names and casts written now keep working when they arrive.
// Contact & senses: planned 2026-12-11 (docs/module-contact-senses.md, phase-2-design.md §12).

/** Module ids reserved for planned modules: id -> what it is. */
export const RESERVED_MODULES = Object.freeze({
    contact: 'Contact & senses (planned, after Phase 4b)',
});

/** Per-turn fields (Phase 3 utility-call output) reserved for a planned module: field -> module id. */
export const RESERVED_TURN_FIELDS = Object.freeze({
    contact: 'contact',
    emissions: 'contact',
});

/** Cast keys kept unread until their module arrives: where -> { key: module name }. */
export const RESERVED_CAST_KEYS = Object.freeze({
    top: Object.freeze({ fronts: 'the Timer module', contact: 'the Contact & senses module' }),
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
