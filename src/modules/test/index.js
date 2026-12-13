// Test tools module (Phase 1 only). Off by default; switch it on per chat in the panel.
//
// - Type "#roll Name" in a message: a test character with that name is requested, and the
//   dice roll their height. Swipe the reply and the height re-rolls; swipe back and the old
//   height returns; delete your message and they're gone.
// - Injects nothing (v0.4.2): every injected line uses a line format of REQUIREMENTS.md 7.3 (I-1, I-4),
//   so the old test line listing heights is gone. The panel shows the heights instead.

import { rollInt, makeId } from '../../core/util.js';

const ROLL_RE = /#roll\s+([^\n#]+)/gi;

export const testModule = {
    id: 'test',
    version: 1,
    name: 'Test tools',
    perChat: { default: false, label: 'Test tools (#roll)' },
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
};
