// Which features work with which files (REQUIREMENTS.md F-9). Story Engine loads with any of the 8
// combinations of dice cast, setting file and profiles file; each feature either works or the panel
// says "off: needs <the missing file>". Pure.

/**
 * The F-9 table. `needs`: every listed file is required; `needsAny`: one of them is enough;
 * `generic`: works without a setting file, on the generic space kinds. `phase`: when the feature
 * itself is built (the status says so until then).
 */
export const FEATURES = Object.freeze([
    { id: 'rolling', label: 'Rolling', needs: ['cast'], phase: null },
    { id: 'handWritten', label: 'Hand-written characters', needs: ['profiles'], phase: null },
    { id: 'spaces', label: 'Spaces', needs: [], generic: true, phase: '2b (v0.4.1)' },
    { id: 'physics', label: 'Physics', needsAny: ['cast', 'setting'], bodyPlans: true, phase: '4b and 4e' },
    { id: 'world', label: 'Regions, factions, reputation, secrets, conditions, fronts', needs: ['setting'], phase: '3 to 4d' },
    { id: 'encounterGroups', label: 'Encounter groups', needs: ['cast', 'setting'], phase: null },
    { id: 'relationships', label: 'Relationships, open threads, pacing', needs: [], phase: '4c and 4d' },
]);

const FILE_WORDS = { cast: 'a dice cast', setting: 'a setting file', profiles: 'a profiles file' };

/**
 * @param {{ cast: boolean, setting: boolean, profiles: boolean, bodyPlans?: boolean }} files
 *   bodyPlans: whether the loaded dice cast or setting file has at least one body plan (default:
 *   true when either is loaded).
 * @returns {Array<{ id, label, state: 'on'|'generic'|'off', text: string, phase: string|null }>}
 */
export function featureStatus(files) {
    const have = { cast: Boolean(files.cast), setting: Boolean(files.setting), profiles: Boolean(files.profiles) };
    const bodyPlans = files.bodyPlans ?? (have.cast || have.setting);
    return FEATURES.map(f => {
        let state = 'on';
        let missing = [];
        if (f.needs?.length) {
            missing = f.needs.filter(k => !have[k]);
            if (missing.length) state = 'off';
        }
        if (f.needsAny && !f.needsAny.some(k => have[k])) {
            state = 'off';
            missing = [f.needsAny.map(k => FILE_WORDS[k]).join(' or ')];
        } else if (f.needsAny && f.bodyPlans && !bodyPlans) {
            state = 'off';
            missing = ['body plans in the dice cast or the setting file'];
        }
        if (state === 'on' && f.generic && !have.setting) state = 'generic';
        const needsText = missing.map(k => FILE_WORDS[k] ?? k).join(' and ');
        let text = state === 'off' ? `off: needs ${needsText}` : state === 'generic' ? 'works with the generic space kinds' : 'works';
        if (f.phase) text += state === 'off' ? ` (arrives in Phase ${f.phase})` : `${state === 'on' ? ' with these files' : ''} (arrives in Phase ${f.phase})`;
        return { id: f.id, label: f.label, state, text, phase: f.phase };
    });
}
