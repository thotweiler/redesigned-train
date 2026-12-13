// Module registry. Every module (core or plug-in) registers through the same contract.
//
// registerModule({
//   id: 'relationships',          // unique, stable; the key used in saved changes
//   version: 1,
//   name: 'Relationships',        // shown in the panel
//   core: false,                  // core modules own a top-level slice (roster, scene)
//   slice: 'roster',              // core only: which top-level slice it owns (roster, scene, files, core, setting)
//   reads: ['roster', 'scene'],   // documentation of what it reads (read-only)
//   perChat: { default: true, label: '...' },   // optional per-chat on/off switch
//   initialState: () => ({}),
//   changes: {
//     'feeling.set': {
//       validate(data, ctx) -> { ok: true, data, notes? } | { ok: false, reason },
//       apply(slice, data, ctx) -> slice,        // pure: no dice, no clock, no I/O
//       describe(data, ctx) -> 'plain English line for the log',
//       highlight: false,                        // true: shown highlighted in the log
//     },
//   },
//   inject(state, ctx) -> [{ text, priority }],  // lines for the prompt
//   readMessage(text, ctx) -> { changes: [], requests: [] },  // optional offline reader
//   roll(request, ctx) -> [{ type, data }],      // optional: dice for a request (ctx.rng)
//   derive(character, ctx) -> object|null,       // optional: values worked out from a character
//                                                //   (never stored); read with registry.derive()
//   measure(plan, fields) -> object|null,        // optional: body math for a body plan and values
//                                                //   (the Scale module; used by the dice for bounds)
//   turnFields: {...},                           // Phase 3: JSON-schema fragment
// })

import { reservedProblems } from './reserved.js';

const ID_RE = /^[a-z][a-z0-9-]*$/;
/** Top-level state slices a core module can own. "setting" is the setting's story state (S-11). */
const CORE_SLICES = ['roster', 'scene', 'files', 'core', 'setting'];

export class Registry {
    constructor() {
        /** @type {Map<string, object>} */
        this.modules = new Map();
    }

    register(def) {
        const problems = validateDefinition(def);
        if (problems.length) {
            throw new Error(`Module "${def?.id ?? '?'}" can't be registered: ${problems.join(' ')}`);
        }
        if (this.modules.has(def.id)) {
            throw new Error(`Module "${def.id}" is already registered.`);
        }
        if (def.core) {
            for (const m of this.modules.values()) {
                if (m.core && m.slice === def.slice) throw new Error(`Slice "${def.slice}" is already owned by "${m.id}".`);
            }
        }
        this.modules.set(def.id, Object.freeze({ ...def }));
        return this;
    }

    get(id) {
        return this.modules.get(id) ?? null;
    }

    list() {
        return [...this.modules.values()];
    }

    /** A fresh state with every module's initial slice. */
    initialState() {
        const state = { roster: { characters: {} }, scene: { present: [], location: null }, files: { profiles: {} }, hud: null, modules: {} };
        for (const m of this.modules.values()) {
            const init = typeof m.initialState === 'function' ? m.initialState() : {};
            if (m.core) state[m.slice] = init;
            else state.modules[m.id] = init;
        }
        return state;
    }

    /**
     * Everything the modules work out from one character, by module id ({ scale: {...} }).
     * Computed on demand, never stored, so fixes and change events reach everyone.
     */
    derive(character, ctx = {}) {
        const out = {};
        for (const m of this.modules.values()) {
            if (typeof m.derive !== 'function') continue;
            try {
                const r = m.derive(character, ctx);
                if (r) out[m.id] = r;
            } catch (e) {
                out[m.id] = { error: String(e?.message ?? e) };
            }
        }
        return out;
    }

    /** Body math from the first module that offers it (the Scale module), or null. */
    measure(plan, fields) {
        for (const m of this.modules.values()) {
            if (typeof m.measure === 'function') return m.measure(plan, fields);
        }
        return null;
    }

    getSlice(state, mod) {
        return mod.core ? state[mod.slice] : state.modules[mod.id];
    }

    setSlice(state, mod, value) {
        if (mod.core) state[mod.slice] = value;
        else state.modules[mod.id] = value;
    }
}

export function validateDefinition(def) {
    const p = [];
    if (!def || typeof def !== 'object') return ['The definition must be an object.'];
    if (typeof def.id !== 'string' || !ID_RE.test(def.id)) p.push('id must be lowercase letters, digits and dashes, starting with a letter.');
    if (!Number.isInteger(def.version) || def.version < 1) p.push('version must be a whole number, 1 or more.');
    if (def.core && !CORE_SLICES.includes(def.slice)) p.push(`core modules must name their slice: ${CORE_SLICES.join(', ')}.`);
    if (def.initialState !== undefined && typeof def.initialState !== 'function') p.push('initialState must be a function.');
    if (def.changes !== undefined) {
        if (typeof def.changes !== 'object') p.push('changes must be an object of change types.');
        else {
            for (const [type, c] of Object.entries(def.changes)) {
                if (typeof c?.validate !== 'function' || typeof c?.apply !== 'function') {
                    p.push(`change type "${type}" needs validate() and apply().`);
                }
            }
        }
    }
    for (const fn of ['inject', 'readMessage', 'roll', 'derive', 'measure']) {
        if (def[fn] !== undefined && typeof def[fn] !== 'function') p.push(`${fn} must be a function.`);
    }
    if (def.turnFields !== undefined && (typeof def.turnFields !== 'object' || def.turnFields === null)) p.push('turnFields must be an object.');
    p.push(...reservedProblems(def));
    return p;
}
