// THE HUD format. This is the only place it is defined.
//
// Everything else is derived from it: the reader (src/core/hud.js), the HUD bar's source line,
// the "Last HUD" line sent to the narrator, the handoff validator, and the format line in the
// handoff package and test kit (tests check those documents against it).
//
// To restyle the HUD line:
//   1. Change `template` (and `example` if needed). Keep every {field} name.
//   2. Bump `version`, and add the new template to test/fixtures/hud-format-lock.json.
//   3. Run `npm run build:validator`, ship a new handoff package whose CHANGELOG mentions
//      "HUD format v<version>", and update the test kit preset. `npm test` fails until all of
//      that is done.
// Readings already stored with older replies keep their values; only new or edited replies are
// read with the new template.
//
// Template rules: {date} {time} {location} {season} {weather} {temperature} each appear once,
// with a symbol (not just a space) between any two of them. Text between them is literal. Spaces in it are optional when reading, and a "-" also matches
// an en or em dash, so small slips by the narrator (or by hand) still read.

export const HUD_FORMAT = Object.freeze({
    version: 1,
    template: '[{date} - {time} | {location} | {season} | {weather} | {temperature}]',
    labels: Object.freeze({
        date: 'Date',
        time: 'Time',
        location: 'Location',
        season: 'Season and time of day',
        weather: 'Weather',
        temperature: 'Temperature °F',
    }),
    example: Object.freeze({
        date: 'Mon, Sept 2, 2024',
        time: '8:05 AM',
        location: 'Maple Hall lobby',
        season: 'Fall, morning',
        weather: 'Sunny',
        temperature: '68°F',
    }),
});
