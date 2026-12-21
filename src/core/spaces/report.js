// The space and region the utility call reports (REQUIREMENTS.md US-4, US-5, U-10, SP-3b; Phase 3,
// v0.5.0). Pure.
//
// The patch says where the player's new message takes the player's character. It is stored on that message
// (S-10a) as a change of the Spaces module and compared with the HUD of the narrator reply that
// answers that message (SP-3b, src/core/spaces/resolve.js): when they agree, a new place is built from
// the reported space kind, size class and owner; when they disagree, the HUD wins and the log says so.
// A space kind the setting lacks is refused, and the place falls back to the Location's words (SP-4).

import { isPlainObject } from '../util.js';
import { characterCoreInputs } from '../core-inputs.js';

export const SPACE_PROMPTS = Object.freeze({
    space: '"space": where the player\'s new message takes the player\'s character, when it goes into or names a place it is not in now. {"libraryId": "<id>"} when the place is a library space or a spot inside one (its front desk, its window), even when the text says whose place it is; otherwise {"spaceKind": "<space kind id>", "name": "<the place\'s name, or the player\'s own words for it, such as my room>"}, plus "ownerId": "<character id>" when the text says whose place it is ("my room", or the narrator\'s "your room", is the player\'s character\'s, so its id), and "builtFor": "owner" when the text says the place is built for its owner, or for the owner\'s own size or sort of body (a bear\'s den built to fit a bear), or "<size class id>" only when the text names one of the size classes listed; otherwise leave "builtFor" out. A place of a space kind marked "built for its owner" needs only "ownerId": give "builtFor" for it only when the text names a size class. Leave "space" out when the player\'s character stays where it is.',
    region: '"region": "<region id>" when the player\'s new message moves the player\'s character into another region.',
});

/**
 * The lists the utility call needs for "space" and "region" (U-12a): space kinds, size classes, regions,
 * library spaces and the places this chat improvised (absent places can be cut, least recently seen
 * first, U-12b), and the current space (never cut).
 */
export function spacesLists(ctx) {
    const s = ctx.setting;
    const out = [];
    const kinds = Object.values(s?.spaceKinds ?? {});
    if (kinds.length) out.push({ title: 'Space kinds (id: name)', lines: kinds.map(k => ({ text: `${k.id}: ${k.name}${k.builtForOwner ? ' (built for its owner)' : ''}` })) });
    const sizes = Object.values(s?.rules?.sizeClasses ?? {});
    if (sizes.length) out.push({ title: 'Size classes (id: name)', lines: [{ text: sizes.map(c => (c.name && c.name !== c.id ? `${c.id}: ${c.name}` : c.id)).join('; ') }] });
    const regions = Object.values(s?.regions ?? {});
    if (regions.length) out.push({ title: 'Regions (id: name)', lines: regions.map(r => ({ text: `${r.id}: ${r.name}` })) });
    const cur = ctx.state.setting?.current;
    const curLib = cur?.ref?.type === 'library' ? cur.ref.id : null;
    const curImp = cur?.ref?.type === 'improvised' ? cur.ref.key : null;
    const seen = ctx.lastSeen ?? (() => -1);
    const lib = Object.values(ctx.library ?? {});
    if (lib.length) {
        out.push({
            title: 'Library spaces (id: name, region)',
            lines: lib.map(sp => ({ text: `${sp.id}: ${sp.name}${sp.region ? `, ${s?.regions?.[sp.region]?.name ?? sp.region}` : ''}`, cut: sp.id === curLib ? null : { kind: 'place', lastSeen: seen([sp.name, ...(sp.aliases ?? [])]) } })),
        });
    }
    const imps = Object.values(ctx.state.setting?.improvised ?? {});
    if (imps.length) {
        out.push({
            title: 'Places this chat improvised (name: space kind)',
            lines: imps.map(i => ({ text: `${i.name}: ${i.spaceKind}`, cut: i.key === curImp ? null : { kind: 'place', lastSeen: seen([i.name]) } })),
        });
    }
    if (cur?.location) {
        const name = cur.space?.name ?? cur.location;
        out.push({ title: 'Current space', lines: [{ text: `${name}${cur.region ? `, ${s?.regions?.[cur.region]?.name ?? cur.region}` : ''}` }] });
        // spaceChanges (SP-15b): the current space's word fields and their values now, so the call can name one.
        if (cur.space && ctx.fields?.has?.('spaceChanges')) {
            const c = cur.space.core ?? {};
            const words = [`status: ${c.status ?? 'intact'}`, `light: ${c.light ?? 'normal'}`, `ventilation: ${c.ventilation ?? 'normal'}`];
            for (const [k, v] of Object.entries(cur.space.open ?? {})) if (v !== null && v !== undefined && String(v) !== '' && !/\d/.test(String(v))) words.push(`${k.replace(/_/g, ' ')}: ${v}`);
            out.push({ title: 'Fields of the current space (field: value now)', lines: [{ text: words.join('; ') }] });
        }
    }
    return out;
}

/** US-4: the space the player's message leads to. */
export function readSpace(value, ctx) {
    const res = { changes: [], requests: [], notes: [] };
    const note = (level, text) => res.notes.push({ level, text });
    const s = ctx.setting;
    if (!isPlainObject(value)) { note('warn', 'Space: the utility call sent something other than an object, so it was left out.'); return res; }
    if (value.libraryId !== undefined && value.libraryId !== null) {
        const sp = ctx.library?.[value.libraryId];
        if (!sp) { note('warn', `Space: "${value.libraryId}" isn't a library space of this setting, so it was refused; the HUD's Location decides.`); return res; }
        res.changes.push({ module: 'spaces', type: 'space.reported', origin: 'request', data: { libraryId: sp.id, name: sp.name } });
        note('info', `Space: the player's character goes to ${sp.name} (library).`);
        return res;
    }
    const kindAsked = value.spaceKind;
    const want = String(kindAsked ?? '').trim().toLowerCase();
    const kind = s?.spaceKinds?.[String(kindAsked ?? '').trim()] ?? Object.values(s?.spaceKinds ?? {}).find(k => k.id.toLowerCase() === want || k.name.toLowerCase() === want);
    if (!kind) {
        note('warn', `Space: "${kindAsked ?? ''}" isn't a space kind of this setting (${Object.keys(s?.spaceKinds ?? {}).join(', ')}), so it was refused; the Location's words decide the space kind.`);
        return res;
    }
    const name = typeof value.name === 'string' ? value.name.trim().replace(/\s+/g, ' ') : '';
    if (!name) { note('warn', `Space: the ${kind.name.toLowerCase()} has no name, so it was refused; the HUD's Location decides.`); return res; }
    if (name.split(/\s+/).length > 12) { note('warn', `Space: "${name.slice(0, 60)}" is too long for a place name, so it was refused.`); return res; }
    let ownerId = typeof value.ownerId === 'string' && value.ownerId ? value.ownerId : null;
    if (ownerId && !ctx.state.roster.characters[ownerId]) {
        note('warn', `Space: "${ownerId}" isn't a character id in this chat, so the ${kind.name.toLowerCase()} has no owner.`);
        ownerId = null;
    }
    // SP-7c: a space kind built for its owner needs no size from the call; a size class it names still wins.
    let builtFor = value.builtFor ?? (kind.builtForOwner && ownerId ? 'owner' : kind.defaultSizeClass);
    if (builtFor === 'owner') {
        const owner = ownerId ? ctx.state.roster.characters[ownerId] : null;
        let w = null;
        try { w = owner ? characterCoreInputs(owner, { setting: s }).inputs.weight?.value ?? null : null; } catch { w = null; }
        if (!owner) {
            note('warn', `Space: built for its owner, but no owner was named, so it is built for the ${kind.defaultSizeClass} size class.`);
            builtFor = kind.defaultSizeClass;
        } else if (!(w > 0)) {
            note('warn', `Space: built for ${owner.name}, whose weight is unknown, so it is built for the ${kind.defaultSizeClass} size class.`);
            builtFor = kind.defaultSizeClass;
        }
    } else if (!s?.rules?.sizeClasses?.[builtFor]) {
        note('warn', `Space: "${builtFor}" isn't a size class of this setting, so it is built for the ${kind.defaultSizeClass} size class.`);
        builtFor = kind.defaultSizeClass;
    }
    res.changes.push({ module: 'spaces', type: 'space.reported', origin: 'request', data: { spaceKind: kind.id, name, ownerId, builtFor } });
    const owner = ownerId ? ctx.state.roster.characters[ownerId]?.name : null;
    note('info', `Space: the player's character goes to ${name} (${kind.name.toLowerCase()}${owner ? `, ${owner}'s` : ''}, built for ${builtFor === 'owner' ? 'its owner' : `the ${builtFor} size class`}).`);
    return res;
}

/** US-5: the region the player's message leads to. */
export function readRegion(value, ctx) {
    const res = { changes: [], requests: [], notes: [] };
    const r = typeof value === 'string' ? ctx.setting?.regions?.[value.trim()] : null;
    if (!r) {
        res.notes.push({ level: 'warn', text: `Region: "${typeof value === 'string' ? value : JSON.stringify(value)}" isn't a region id of this setting, so it was refused.` });
        return res;
    }
    res.changes.push({ module: 'spaces', type: 'region.reported', origin: 'request', data: { region: r.id } });
    res.notes.push({ level: 'info', text: `Region: the player's character goes to ${r.name}.` });
    return res;
}

/** The Spaces module's change types for reports (stored on the player's message, keyed by its index). */
export const REPORT_CHANGES = {
    'space.reported': {
        validate(data, ctx) {
            if (!isPlainObject(data)) return { ok: false, reason: 'No space was reported.' };
            if (data.libraryId) return typeof data.libraryId === 'string' ? { ok: true, data } : { ok: false, reason: 'No library space was named.' };
            if (!ctx.setting?.spaceKinds?.[data.spaceKind]) return { ok: false, reason: `"${data.spaceKind}" isn't a space kind of this setting.` };
            return { ok: true, data };
        },
        apply(slice, data, ctx) {
            const reports = { ...(slice.reports ?? {}) };
            reports[ctx.at] = { ...(reports[ctx.at] ?? {}), space: { ...data }, spaceChange: ctx.changeId ?? null };
            slice.reports = reports;
            return slice;
        },
        describe(data, ctx) {
            if (data.libraryId) return `The utility call: the player's character goes to ${data.name ?? data.libraryId}.`;
            const kind = ctx.setting?.spaceKinds?.[data.spaceKind]?.name ?? data.spaceKind;
            return `The utility call: the player's character goes to ${data.name} (${String(kind).toLowerCase()}).`;
        },
    },
    'region.reported': {
        validate(data, ctx) {
            if (!ctx.setting?.regions?.[data?.region]) return { ok: false, reason: `"${data?.region}" isn't a region of this setting.` };
            return { ok: true, data };
        },
        apply(slice, data, ctx) {
            const reports = { ...(slice.reports ?? {}) };
            reports[ctx.at] = { ...(reports[ctx.at] ?? {}), region: data.region, regionChange: ctx.changeId ?? null };
            slice.reports = reports;
            return slice;
        },
        describe(data, ctx) {
            return `The utility call: the player's character goes to ${ctx.setting?.regions?.[data.region]?.name ?? data.region}.`;
        },
    },
};
