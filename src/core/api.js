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
    'spaces and the library': ['spaceNow', 'describeSpace', 'spaceKindList', 'sizeClassList', 'ownerChoices', 'pickSpaceKind', 'improvisedSpaces', 'librarySpaces', 'saveSpaceToLibrary', 'exportLibraryText'],
    'in-world clock': ['clock'],
});

/** Every API method name. */
export const ENGINE_API_METHODS = Object.freeze(Object.values(ENGINE_API).flat());
