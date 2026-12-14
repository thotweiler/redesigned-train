// Group chats (REQUIREMENTS.md P-11, IO-6; Phase 3, v0.5.5). Pure.
//
// In a SillyTavern group chat each member card writes its own replies (docs/sillytavern-notes.md §20). Each
// member is a character: the hand-written character whose profile's card key names that card, or, with no
// such profile, a character built fresh from the card (its name only), the way the player's character is
// built from the persona. Members are present unless muted.

import { normalizePlace } from './spaces/locate.js';

/** A member card's character id when no profile links it: stable for the card's avatar file. */
export function memberId(avatar) {
    const slug = String(avatar ?? '').replace(/\.[a-z0-9]+$/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return `g_${slug || 'member'}`;
}

/** The members of a group chat as the host reports them: [{ avatar, name, id, muted }]. */
export function groupMembers(group) {
    if (!group || !Array.isArray(group.members)) return [];
    const muted = new Set(Array.isArray(group.muted) ? group.muted : []);
    return group.members
        .filter(m => m && typeof m.avatar === 'string')
        .map(m => ({ avatar: m.avatar, name: String(m.name ?? m.avatar).trim() || m.avatar, id: memberId(m.avatar), muted: muted.has(m.avatar) }));
}

/** The character a member card stands for when no profile links it. */
export function memberCharacter(m) {
    return {
        id: m.id,
        v: 1,
        name: m.name,
        aliases: [],
        madeFrom: 'invented',
        origin: { how: 'card', turn: null },
        card: m.avatar,
        castRef: null,
        basis: null,
        rules: null,
        fields: {},
    };
}

const same = (a, b) => normalizePlace(a) !== '' && normalizePlace(a) === normalizePlace(b);

/**
 * Link each member to the hand-written character whose profile's card key names its card (by the card's
 * name); a linked member's own built character is dropped. Returns the group as state: { members: [{ avatar,
 * name, id, muted, linked }] }.
 */
export function linkMembers(state, members, log) {
    const chars = state.roster.characters;
    const out = [];
    for (const m of members) {
        const linked = Object.values(chars).find(c => c.madeFrom === 'hand-written' && c.profile?.cardKey && same(c.profile.cardKey, m.name));
        if (linked) {
            if (chars[m.id]?.origin?.how === 'card') delete chars[m.id];
            out.push({ ...m, id: linked.id, linked: true });
        } else {
            out.push({ ...m, linked: false });
        }
    }
    const twice = out.filter(m => m.linked).map(m => m.id).filter((id, i, a) => a.indexOf(id) !== i);
    for (const id of new Set(twice)) log.push({ kind: 'group', level: 'warn', at: null, text: `Two member cards of this group chat link to ${chars[id]?.name ?? id}'s profile by its card key; each card needs its own profile.` });
    return { members: out };
}
