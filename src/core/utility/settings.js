// The utility call's settings (REQUIREMENTS.md U-1c, U-3e, U-5d, U-12b, ST-24). Pure.
//
// Per chat (ST-24, in the chat header): timeout, input cap, retries. The profile itself is chosen once
// for every chat (U-3a), in the extension's settings. What the call sends with every request is fixed
// (U-3e): its own max output tokens, temperature and reasoning effort ("none": no thinking, so the whole
// reply limit goes to the answer) override the profile's preset; the rest of the preset applies
// (docs/sillytavern-notes.md §7).

export const UTILITY_DEFAULTS = Object.freeze({ timeoutSec: 30, inputCap: 6000, retries: 1 });

/** Allowed range of each per-chat setting: [lowest, highest]. */
export const UTILITY_LIMITS = Object.freeze({ timeoutSec: [5, 300], inputCap: [1000, 100000], retries: [0, 2] });

/** Sent with every utility request (U-3e). */
export const UTILITY_REQUEST = Object.freeze({ maxTokens: 1500, temperature: 0.2, reasoningEffort: 'none' });

/** One setting, clamped to its range; anything unreadable is the default. */
export function clampSetting(key, value) {
    const [lo, hi] = UTILITY_LIMITS[key];
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return UTILITY_DEFAULTS[key];
    return Math.max(lo, Math.min(hi, n));
}

/** The chat's utility settings, from the header's `settings.utility` (missing values are defaults). */
export function utilitySettings(stored) {
    const out = {};
    for (const k of Object.keys(UTILITY_DEFAULTS)) {
        out[k] = stored && stored[k] !== undefined ? clampSetting(k, stored[k]) : UTILITY_DEFAULTS[k];
    }
    return out;
}
