// Reading the utility model's reply (REQUIREMENTS.md U-5a). Pure.
//
// Reasoning blocks, code fences and any text before or after the JSON object are stripped before
// parsing. Output that still can't be parsed, or that isn't one JSON object, fails the whole call (the
// call is then retried, U-5d). Items inside a well-formed patch are checked one by one elsewhere (U-5b).

const REASONING = /<(think|thinking|reasoning|reflection)>[\s\S]*?<\/\1>/gi;

/**
 * @param {string} text  the model's reply
 * @returns {{ ok: true, patch: object } | { ok: false, why: string }}
 */
export function readPatchText(text) {
    let t = String(text ?? '');
    t = t.replace(REASONING, ' ');
    // An unclosed reasoning block that ends where the JSON starts: drop up to its closing tag, if any.
    t = t.replace(/^[\s\S]*<\/(think|thinking|reasoning|reflection)>/i, ' ');
    t = t.replace(/```[a-zA-Z]*\n?/g, ' ');
    const trimmed = t.trim();
    if (!trimmed) return { ok: false, why: 'the reply was empty' };
    if (trimmed.startsWith('[')) {
        try {
            if (Array.isArray(JSON.parse(trimmed))) return { ok: false, why: 'the reply was a JSON list, not one JSON object' };
        } catch { /* not a whole list: look for an object below */ }
    }
    let sawObject = false;
    for (let start = t.indexOf('{'); start !== -1; start = t.indexOf('{', start + 1)) {
        const end = matchingBrace(t, start);
        if (end === -1) continue;
        sawObject = true;
        let value;
        try {
            value = JSON.parse(t.slice(start, end + 1));
        } catch {
            continue;
        }
        if (value && typeof value === 'object' && !Array.isArray(value)) return { ok: true, patch: value };
    }
    return { ok: false, why: sawObject ? 'the reply\'s JSON could not be read' : 'the reply held no JSON object' };
}

/** Index of the "}" that closes the "{" at `start`, skipping strings; -1 if it never closes. */
function matchingBrace(t, start) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < t.length; i++) {
        const ch = t[i];
        if (inString) {
            if (ch === '\\') i++;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}
