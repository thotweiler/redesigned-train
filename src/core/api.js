// The engine's internal API (REQUIREMENTS.md M-2): every mechanic sits behind these Engine methods.
// The test UI (src/st/panel.js, src/st/display.js) calls only these, so a new front end can replace
// it without touching the engine. test/api.test.js checks that the UI calls nothing else and imports
// nothing from src/core but the in-chat display's drawing helpers.
//
// It grows with the phases (Phase 2b plan, choice 2): relationships, the scene sheet, outfits and gear
// and clocks join in their own phases.

export const ENGINE_API = Object.freeze({
    'state and log': ['stateNow', 'injectionNow', 'injectionOf', 'injectionRecords', 'knownNames', 'copyText', 'inject', 'onUpdate', 'chatSettings', 'enabledIds', 'setModuleEnabled', 'setFieldRules', 'features', 'hudReadingOf'],
    'changes and undo': ['handChanges', 'handEdit', 'undo', 'removeHandChange'],
    'rolling': ['requestMenu', 'queueRequest', 'removeQueued', 'queued', 'tryRoll', 'reroll', 'updateToCurrentCast'],
    'characters and profiles': ['characterViews', 'characterView', 'editTrait', 'setCharacterRule', 'deriveFor', 'loadProfiles', 'pendingProfileDiffs', 'applyProfileUpdate', 'keepProfile', 'addTestCharacter'],
    'files': ['castInfo', 'castFileList', 'importCast', 'removeCast', 'chooseCast', 'settingInfo', 'settingFileList', 'importSetting', 'removeSetting', 'chooseSetting'],
    'spaces and the library': ['spaceNow', 'describeSpace', 'spaceKindList', 'sizeClassList', 'ownerChoices', 'pickSpaceKind', 'improvisedSpaces', 'librarySpaces', 'saveSpaceToLibrary', 'exportLibraryText', 'changeSpace', 'spaceChangeFields', 'saveSpaceChangesToLibrary'],
    'in-world clock': ['clock'],
    // Phase 3 (v0.5.0): the utility call. queuePatch makes every change the call can make from
    // plain values, with no utility model (U-19).
    'utility call': ['utilityStatus', 'utilityProfiles', 'setUtilityProfile', 'utilitySettings', 'setUtilitySettings', 'stopUtility', 'queuePatch', 'evalList', 'runEvals'],
    // Phase 3 (v0.5.5): who is where. Roster corrections, status and whereabouts by hand (P-1b, P-1d,
    // P-3, P-5, U-19), and the roster per reply for the character strip.
    'who is where': ['presenceNow', 'setPresent', 'setRoster', 'setStatus', 'setWhereabouts', 'rosterAt'],
    // Phase 3 (v0.5.13): contradiction flags and your choice on each (P-10b, U-19).
    'contradiction flags': ['flagsNow', 'resolveFlag'],
    // Phase 3 (v0.5.13): the lorebook gate for remembered facts (P-6d). It takes entries out of what World
    // Info loaded for one scan; it never writes to a lorebook.
    'lorebook gate': ['gateLore', 'loreGateNow'],
});

/** Every API method name. */
export const ENGINE_API_METHODS = Object.freeze(Object.values(ENGINE_API).flat());

/**
 * What each API method changes in the files authors write: dice casts, setting files and profiles
 * files (HARD RULE 11; REQUIREMENTS.md M-4, M-4a). A setting's library counts as profiles-file
 * content: it is a set of space profiles, exported as a profiles file (SP-14d).
 *
 * Every method that creates, edits or deletes something there has a test in test/rule11.test.js that
 * runs it with no utility model and no other AI service, and checks the resulting file with the
 * validator. That file also fails when an API method is in neither list below, or when a method here
 * has no test. A new method goes in one list; an action not built yet gets its test in its phase.
 * An action that creates, edits or deletes an entry inside one of those files (for example making a
 * character from trait values, PR-11) goes here, never in NON_FILE_ACTIONS: a test calls every
 * NON_FILE_ACTIONS method and fails if any loaded file changed (M-4b). Creating or changing a character
 * inside a chat (hand changes, rolling, Testing > Add) is chat state, not a file entry (M-4b), so
 * those methods stay in NON_FILE_ACTIONS; PR-10a and PR-11 go here when Phase 4a builds them.
 */
export const FILE_CHANGING_ACTIONS = Object.freeze({
    importCast: Object.freeze({ changes: ['create', 'edit'], file: 'dice cast', what: 'installs a dice cast, or a new edition of one' }),
    removeCast: Object.freeze({ changes: ['delete'], file: 'dice cast', what: 'deletes an installed dice cast' }),
    importSetting: Object.freeze({ changes: ['create', 'edit'], file: 'setting file', what: 'installs a setting file, or a new edition of one' }),
    removeSetting: Object.freeze({ changes: ['delete'], file: 'setting file', what: 'deletes an installed setting file' }),
    loadProfiles: Object.freeze({ changes: ['create', 'edit'], file: 'profiles file (the setting\'s library)', what: 'adds a profiles file\'s space profiles to the setting\'s library' }),
    saveSpaceToLibrary: Object.freeze({ changes: ['create'], file: 'profiles file (the setting\'s library)', what: 'saves an improvised space to the setting\'s library as a space profile' }),
    exportLibraryText: Object.freeze({ changes: ['create'], file: 'profiles file', what: 'writes the setting\'s library as a profiles file' }),
    saveSpaceChangesToLibrary: Object.freeze({ changes: ['edit'], file: 'profiles file (the setting\'s library)', what: 'replaces a library space with the copy this chat changed' }),
});

/** API methods that change no dice cast, setting file or profiles file: they read them, or change only the chat. */
export const NON_FILE_ACTIONS = Object.freeze([
    'stateNow', 'injectionNow', 'injectionOf', 'injectionRecords', 'knownNames', 'copyText', 'inject', 'onUpdate', 'chatSettings', 'enabledIds', 'setModuleEnabled', 'setFieldRules', 'features', 'hudReadingOf',
    'handChanges', 'handEdit', 'undo', 'removeHandChange',
    'requestMenu', 'queueRequest', 'removeQueued', 'queued', 'tryRoll', 'reroll', 'updateToCurrentCast',
    'characterViews', 'characterView', 'editTrait', 'setCharacterRule', 'deriveFor', 'pendingProfileDiffs', 'applyProfileUpdate', 'keepProfile', 'addTestCharacter',
    'castInfo', 'castFileList', 'chooseCast', 'settingInfo', 'settingFileList', 'chooseSetting',
    'spaceNow', 'describeSpace', 'spaceKindList', 'sizeClassList', 'ownerChoices', 'pickSpaceKind', 'improvisedSpaces', 'librarySpaces', 'changeSpace', 'spaceChangeFields',
    'clock',
    'utilityStatus', 'utilityProfiles', 'setUtilityProfile', 'utilitySettings', 'setUtilitySettings', 'stopUtility', 'queuePatch', 'evalList', 'runEvals',
    'presenceNow', 'setPresent', 'setRoster', 'setStatus', 'setWhereabouts', 'rosterAt',
    'flagsNow', 'resolveFlag',
    'gateLore', 'loreGateNow',
]);
