// Test tools module (Phase 1 only). Off by default; switch it on per chat in the panel.
//
// - Type "#roll Name" in a message: a test character with that name is requested, and the
//   dice roll their height. Swipe the reply and the height re-rolls; swipe back and the old
//   height returns; delete your message and they're gone.
// - Injects one line listing test characters in height order, computed fresh from the
//   current heights every time (the "dependent math" check for change events).

import { rollInt, makeId } from '../../core/util.js';
import { formatValue } from '../../core/fields.js';

const ROLL_RE = /#roll\s+([^\n#]+)/gi;

export const testModule = {
    id: 'test',
    version: 1,
    name: 'Test tools',
    perChat: { default: false, label: 'Test tools (#roll, test line in the prompt)' },
    reads: ['roster'],
    initialState: () => ({}),
    changes: {},

    readMessage(text, ctx) {
        const changes = [];
        const requests = [];
        for (const m of String(text ?? '').matchAll(ROLL_RE)) {
            const name = m[1].trim().replace(/[.,;:!?]+$/, '');
            if (!name) continue;
            const id = makeId('c', ctx.rng);
            changes.push({
                module: 'roster',
                type: 'character.create',
                origin: 'request',
                data: { id, name, madeFrom: 'rolled', origin: { how: 'requested' }, src: 'you', fields: {} },
            });
            requests.push({ type: 'height', data: { char: id } });
        }
        return { changes, requests };
    },

    roll(request, ctx) {
        if (request.type !== 'height') return [];
        const cm = rollInt(ctx.rng, 150, 210);
        return [{ module: 'roster', type: 'field.set', data: { char: request.data.char, field: 'height', value: cm, unit: 'cm', metric: cm, metricUnit: 'cm', src: 'roll' } }];
    },

    inject(state) {
        const people = Object.values(state.roster.characters)
            .map(c => ({ name: c.name, h: c.fields.height }))
            .filter(p => p.h && Number.isFinite(Number(p.h.metric ?? p.h.value)));
        if (!people.length) return [];
        people.sort((a, b) => Number(b.h.metric ?? b.h.value) - Number(a.h.metric ?? a.h.value));
        const list = people.map(p => `${p.name} (${formatValue(p.h)})`).join(' > ');
        return [{ text: `[Story Engine test] Height order: ${list}.`, priority: 10 }];
    },
};
