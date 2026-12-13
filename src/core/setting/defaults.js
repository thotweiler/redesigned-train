// The built-in default setting (Phase 2b plan, "choices this plan makes" 5; REQUIREMENTS.md F-9,
// SP-9c, P-7b, P-7c): what Story Engine uses when a chat has no setting file, and what fills any
// section a setting file leaves out. Pure; bundled into the standalone validator.

import { DEFAULT_SEASONS, gregorianCalendar, parseMonthDay } from './calendar.js';
import { DEFAULT_FAME } from '../profile-keys.js';

/** The one built-in region (SP-9c). */
export const DEFAULT_REGION_ID = 'los-angeles';
export const DEFAULT_REGION_NAME = 'Los Angeles, California';

/** Times of day used when the setting names none: hour ranges covering the whole day once. */
export const DEFAULT_TIMES_OF_DAY = Object.freeze({ night: '21:00-05:00', morning: '05:00-12:00', afternoon: '12:00-17:00', evening: '17:00-21:00' });

/** Relationship deltas by category (RL-5): the defaults a setting file can change. */
export const DEFAULT_DELTAS = Object.freeze({ slight: 0.5, notable: 1, major: 2.5 });

/** The built-in size class: human-sized, every weight, reference 180 lb. */
export const DEFAULT_SIZE_CLASS = Object.freeze({ id: 'human', name: 'human-sized', from: 0, to: null, reference: 180 });

/**
 * The five generic space kinds (room, large room, hall, outdoors, vehicle), written for the
 * human size class. Ranges are [lowest, highest] in ft and lb.
 */
export const GENERIC_SPACE_KINDS = Object.freeze({
    room: {
        name: 'room', matchWords: ['room', 'bedroom', 'office', 'kitchen', 'bathroom', 'study'], defaultSizeClass: 'human', outdoor: false,
        floorLength: [10, 16], floorWidth: [9, 14], ceilingHeight: [8, 9],
        openings: [{ name: 'door', width: 3, height: [6.7, 7] }, { name: 'window', width: [3, 4], height: [3, 4] }],
        surfaces: [{ name: 'floor', loadLimit: [6000, 9000], absorbent: false }],
        ventilation: 'normal', light: 'normal',
    },
    'large-room': {
        name: 'large room', matchWords: ['living room', 'classroom', 'shop', 'store', 'cafe', 'bar', 'restaurant', 'gym', 'lab'], defaultSizeClass: 'human', outdoor: false,
        floorLength: [25, 50], floorWidth: [20, 40], ceilingHeight: [9, 12],
        openings: [{ name: 'door', width: [3, 6], height: [7, 8] }, { name: 'window', width: [4, 6], height: [4, 5] }],
        surfaces: [{ name: 'floor', loadLimit: [40000, 100000], absorbent: false }],
        ventilation: 'normal', light: 'normal',
    },
    hall: {
        name: 'hall', matchWords: ['hall', 'auditorium', 'church', 'temple', 'lobby', 'warehouse', 'arena'], defaultSizeClass: 'human', outdoor: false,
        floorLength: [60, 150], floorWidth: [40, 100], ceilingHeight: [15, 40],
        openings: [{ name: 'main doors', width: [6, 12], height: [8, 12] }],
        surfaces: [{ name: 'floor', loadLimit: [400000, 1500000], absorbent: false }],
        ventilation: 'normal', light: 'normal',
    },
    outdoors: {
        name: 'outdoors', matchWords: ['outside', 'outdoors', 'street', 'park', 'field', 'forest', 'beach', 'yard', 'quad', 'road', 'trail', 'garden'], defaultSizeClass: 'human', outdoor: true,
        surfaces: [{ name: 'ground', loadLimit: [1000000, 5000000], absorbent: true }],
        ventilation: 'open air', light: 'normal',
    },
    vehicle: {
        name: 'vehicle', matchWords: ['car', 'truck', 'van', 'bus', 'train', 'cab', 'taxi', 'vehicle'], defaultSizeClass: 'human', outdoor: false,
        floorLength: [6, 9], floorWidth: [4.5, 6], ceilingHeight: [3.5, 4.5],
        openings: [{ name: 'door', width: [3, 3.5], height: [3.5, 4] }],
        surfaces: [{ name: 'floor', loadLimit: [1000, 1500], absorbent: true }],
        ventilation: 'still', light: 'normal',
    },
});

/**
 * The raw (file-shaped) default setting. loadSetting() reads it like any setting file, so the
 * built-in defaults pass the same checks as an author's file (test/setting.test.js).
 */
export function builtInSettingRaw() {
    return {
        storyEngineSetting: 1,
        id: 'story-engine-default',
        name: 'Built-in default setting',
        edition: 'built-in',
        defaultRegion: DEFAULT_REGION_ID,
        rules: {
            calendar: { type: 'gregorian', seasons: { ...DEFAULT_SEASONS } },
            timesOfDay: { ...DEFAULT_TIMES_OF_DAY },
            sizeClasses: { human: { name: DEFAULT_SIZE_CLASS.name, from: 0, reference: DEFAULT_SIZE_CLASS.reference } },
        },
        spaceKinds: JSON.parse(JSON.stringify(GENERIC_SPACE_KINDS)),
        regions: { [DEFAULT_REGION_ID]: { name: DEFAULT_REGION_NAME, outdoorKind: 'outdoors' } },
        reputation: { fame: [...DEFAULT_FAME] },
        relationships: { deltas: { ...DEFAULT_DELTAS } },
    };
}

/** The default Gregorian calendar with its default seasons, already normalized. */
export function defaultCalendar() {
    const cal = gregorianCalendar();
    cal.seasons = Object.entries(DEFAULT_SEASONS).map(([name, start]) => ({ name, ...parseMonthDay(cal, start) }));
    return cal;
}
