// The state and log panel, in SillyTavern's Extensions drawer.
// Built with DOM calls and textContent only: chat text never becomes HTML.

import { formatValue, parseMeasurement } from '../core/fields.js';
import { getSettings } from './host.js';

const LOG_LIMIT = 300;

function el(tag, attrs = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
        if (c === null || c === undefined || c === false) continue;
        e.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return e;
}

function toast(kind, text) {
    const t = globalThis.toastr;
    if (t && typeof t[kind] === 'function') t[kind](text, 'Story Engine');
}

async function copyToClipboard(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const ta = el('textarea', { style: 'position:fixed;left:-9999px;top:0' });
        ta.value = text;
        document.body.append(ta);
        ta.select();
        let ok = false;
        try { ok = document.execCommand('copy'); } catch { ok = false; }
        ta.remove();
        return ok;
    }
}

/** A checkbox with its label beside it; a long label wraps next to the box, never under it. */
function switchRow(box, label) {
    return el('label', { class: 'checkbox_label se-switch' }, box, el('span', { text: label }));
}

function section(title, ...body) {
    return el('div', { class: 'se-section' }, el('div', { class: 'se-section-title', text: title }), ...body);
}

export function createPanel(engine, registry, display = null) {
    const root = el('div', { class: 'story-engine-settings', id: 'story_engine_panel' });
    const content = el('div', { class: 'inline-drawer-content' });
    root.append(el('div', { class: 'inline-drawer' },
        el('div', { class: 'inline-drawer-toggle inline-drawer-header' },
            el('b', { text: 'Story Engine' }),
            el('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
        content));

    const status = el('div', { class: 'se-status' });
    const castBox = el('div', { class: 'se-cast' });
    const hudBox = el('div', { class: 'se-hud' });
    const injectBox = el('pre', { class: 'se-inject' });
    const logBox = el('div', { class: 'se-log' });
    const charSelect = el('select', { class: 'text_pole se-char-select' });

    // --- Buttons --------------------------------------------------------------------------
    const copyBtn = el('div', { class: 'menu_button', id: 'story_engine_copy', onclick: async () => {
        const ok = await copyToClipboard(engine.copyText());
        toast(ok ? 'success' : 'error', ok ? 'State + log copied. Paste it into your bug report.' : 'Copy failed. Your browser blocked the clipboard.');
    } }, 'Copy state + log');
    const refreshBtn = el('div', { class: 'menu_button', onclick: () => engine.inject() }, 'Refresh');

    // --- Settings -------------------------------------------------------------------------
    const s = getSettings();
    const capInput = el('input', { type: 'number', min: '0', step: '50', class: 'text_pole', value: String(s.tokenCap), id: 'story_engine_cap' });
    const depthInput = el('input', { type: 'number', min: '0', step: '1', class: 'text_pole', value: String(s.depth) });
    const saveSettings = () => {
        const st = getSettings();
        st.tokenCap = Math.max(0, Number(capInput.value) || 0);
        st.depth = Math.max(0, Number(depthInput.value) || 0);
        globalThis.SillyTavern.getContext().saveSettingsDebounced();
        engine.inject();
    };
    capInput.addEventListener('change', saveSettings);
    depthInput.addEventListener('change', saveSettings);

    // --- In-chat display ------------------------------------------------------------------
    const displaySwitch = (key, label) => {
        const box = el('input', { type: 'checkbox', id: `story_engine_display_${key}` });
        box.checked = Boolean(getSettings().display[key]);
        box.addEventListener('change', () => {
            getSettings().display[key] = box.checked;
            globalThis.SillyTavern.getContext().saveSettingsDebounced();
            display?.rerender();
        });
        return switchRow(box, label);
    };
    const displaySection = section('In-chat display',
        display && display.available === false
            ? el('div', { class: 'se-dim', text: 'Not available in this SillyTavern version.' })
            : null,
        displaySwitch('hudBar', 'HUD bar at the top of each reply'),
        displaySwitch('castStrip', 'Cast strip: who\'s named in the reply'),
        displaySwitch('dialogueHover', 'Dialogue hover cards (hides the [[...]] tags)'));

    // --- Edit a trait ---------------------------------------------------------------------
    const fieldInput = el('input', { class: 'text_pole', placeholder: 'trait (e.g. height, outfit)' });
    const valueInput = el('input', { class: 'text_pole', placeholder: 'new value (e.g. 182 cm)' });
    const modeSelect = el('select', { class: 'text_pole' },
        el('option', { value: 'you', text: 'Set by me' }),
        el('option', { value: 'event', text: 'Change event (in-story)' }));
    const causeInput = el('input', { class: 'text_pole', placeholder: 'cause (change events only)' });
    const applyEdit = el('div', { class: 'menu_button', onclick: async () => {
        const char = charSelect.value;
        const field = fieldInput.value.trim();
        const raw = valueInput.value.trim();
        if (!char || !field || !raw) return toast('warning', 'Pick a character, a trait and a value.');
        const m = parseMeasurement(raw);
        const data = { char, field, value: m ? m.value : raw };
        if (m) Object.assign(data, { unit: m.unit, metric: m.metric, metricUnit: m.metricUnit });
        if (modeSelect.value === 'event') data.cause = causeInput.value.trim();
        // Reports on THIS change (the log is in chat order, so its newest entry may be another one).
        // A refused change is not kept.
        const res = await engine.handEdit({ module: 'roster', type: modeSelect.value === 'event' ? 'field.changeEvent' : 'field.set', data });
        if (res.ok) toast('success', 'Saved. It is pinned to your latest message.');
        else toast('warning', `Not changed. ${res.reason ?? ''}`.trim());
    } }, 'Apply');

    // --- Hand-written NPCs ----------------------------------------------------------------
    const npcText = el('textarea', { class: 'text_pole se-npc-text', rows: '5', placeholder: '[story-engine npc]\nformat: 1\nname: ...\n[/story-engine]' });
    const npcBtn = el('div', { class: 'menu_button', onclick: async () => {
        const r = await engine.loadNpcs(npcText.value);
        const problems = r.notes.filter(n => n.level !== 'info').map(n => n.text);
        toast(r.added ? 'success' : 'warning', `${r.added} NPC${r.added === 1 ? '' : 's'} added.${problems.length ? ` ${problems.join(' ')}` : ''}`);
        if (r.added) npcText.value = '';
    } }, 'Add NPCs');

    // --- Testing --------------------------------------------------------------------------
    const testToggle = el('input', { type: 'checkbox', id: 'story_engine_test_toggle' });
    testToggle.addEventListener('change', () => engine.setModuleEnabled('test', testToggle.checked));
    const eventFields = el('input', { class: 'text_pole', placeholder: 'e.g. height, body plan' });
    const eventFieldsNow = el('div', { class: 'se-dim' });
    const eventFieldsBtn = el('div', { class: 'menu_button', onclick: async () => {
        const names = eventFields.value.split(',').map(x => x.trim()).filter(Boolean);
        const fields = {};
        for (const n of names) fields[n.toLowerCase().replace(/[^a-z0-9]+/g, '_')] = { kind: 'fixed', event: true };
        await engine.setFieldRules(names.length ? { fields } : null);
        toast('success', names.length ? `This chat now lets ${names.join(', ')} change through change events.` : 'Back to the default rules.');
    } }, 'Save');
    const testName = el('input', { class: 'text_pole', placeholder: 'test character name' });
    const testAdd = el('div', { class: 'menu_button', onclick: async () => {
        const name = testName.value.trim();
        if (!name) return;
        const id = `c_${Math.random().toString(36).slice(2, 8)}`;
        await engine.handChanges([{ module: 'roster', type: 'character.create', data: { id, name, tier: 'extra', origin: { how: 'by-hand' }, src: 'you', fields: {} } }]);
        testName.value = '';
    } }, 'Add');

    content.append(
        status,
        el('div', { class: 'se-row' }, copyBtn, refreshBtn),
        section('Settings',
            el('label', { class: 'se-row' }, 'Token cap for everything injected ', capInput),
            el('label', { class: 'se-row' }, 'Injection depth (0 = right after the last message) ', depthInput)),
        displaySection,
        section('Cast', castBox),
        section('HUD (read from the narrator\'s replies)', hudBox),
        section('Edit a trait',
            el('div', { class: 'se-row' }, charSelect, fieldInput),
            el('div', { class: 'se-row' }, valueInput, modeSelect),
            el('div', { class: 'se-row' }, causeInput, applyEdit)),
        section('Hand-written NPCs', npcText, npcBtn),
        section('What the narrator gets', injectBox),
        section('Change log (newest first)', logBox),
        el('details', { class: 'se-testing' },
            el('summary', { text: 'Testing' }),
            switchRow(testToggle, 'Test tools for this chat: type "#roll Name" in a message; a height line goes in the prompt'),
            el('div', { class: 'se-row' }, el('span', { text: 'Traits that can change through change events in this chat: ' }), eventFields, eventFieldsBtn),
            eventFieldsNow,
            el('div', { class: 'se-row' }, testName, testAdd)),
    );

    const host = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    host?.append(root);

    function render() {
        const r = engine.last;
        if (!r) return;
        const chars = Object.values(r.state.roster.characters);
        const inj = engine.lastInjection;
        const hud = r.state.hud;
        status.textContent = `${chars.length} character${chars.length === 1 ? '' : 's'} · ` +
            `${hud ? `${hud.date} - ${hud.time}` : 'no HUD yet'} · ` +
            `injected ${inj.tokens}/${getSettings().tokenCap} tokens${inj.dropped.length ? `, ${inj.dropped.length} line(s) left out` : ''}`;

        // cast
        castBox.replaceChildren(...(chars.length ? chars.map(c => {
            const traits = Object.entries(c.fields).map(([k, f]) => `${k.replace(/_/g, ' ')}: ${formatValue(f)}${f.src === 'roll' ? ' 🎲' : ''}`).join(' · ');
            const label = c.tier === 'persona' ? 'you' : c.tier;
            const present = r.state.scene.present.includes(c.id) ? ' (present)' : '';
            return el('div', { class: 'se-char' }, el('b', { text: c.name }), ` [${label}]${present} `, el('span', { class: 'se-dim', text: traits || 'no traits yet' }));
        }) : [el('div', { class: 'se-dim', text: 'Nobody yet.' })]));

        // character picker (keep selection)
        const keep = charSelect.value;
        charSelect.replaceChildren(el('option', { value: '', text: 'character…' }), ...chars.map(c => el('option', { value: c.id, text: c.name })));
        if (chars.some(c => c.id === keep)) charSelect.value = keep;

        // HUD
        hudBox.replaceChildren(hud
            ? el('div', {}, `${hud.date} - ${hud.time} | ${hud.location} | ${hud.season} | ${hud.weather} | ${hud.temperature}`,
                el('span', { class: 'se-dim', text: hud.carried ? `  (carried forward from reply #${hud.fromMessage})` : `  (reply #${hud.fromMessage})` }))
            : el('div', { class: 'se-dim', text: 'No HUD read yet.' }));

        injectBox.textContent = inj.text || '(nothing)';

        // log
        const entries = r.log.slice(-LOG_LIMIT).reverse();
        logBox.replaceChildren(...entries.map(e => {
            const where = e.at === -1 ? 'setup' : (Number.isInteger(e.at) ? `#${e.at}` : '');
            const cls = `se-log-entry se-${e.status ?? e.level}${e.highlight ? ' se-highlight' : ''}${e.stale ? ' se-stale' : ''}`;
            const row = el('div', { class: cls },
                el('span', { class: 'se-where', text: where }),
                el('span', { class: 'se-badge', text: e.status ?? e.level }),
                el('span', { text: ` ${e.highlight ? '★ ' : ''}${e.text}${e.reason ? ` (${e.reason})` : ''}` }));
            if (e.kind === 'change' && e.status === 'applied' && e.type !== 'revert' && !e.pending) {
                row.append(el('span', { class: 'se-link', text: ' undo', onclick: () => engine.undo(e.changeId) }));
            }
            if (e.type === 'revert' && e.origin === 'hand') {
                row.append(el('span', { class: 'se-link', text: ' take back', onclick: () => engine.removeHandChange(e.changeId) }));
            }
            return row;
        }));

        // testing toggle and change-event traits reflect this chat's settings
        testToggle.checked = engine.enabledIds().has('test');
        const ruleFields = Object.entries(engine.chatSettings().fieldRules?.fields ?? {}).filter(([, r]) => r?.event).map(([k]) => k.replace(/_/g, ' '));
        eventFieldsNow.textContent = ruleFields.length
            ? `Saved for this chat: ${ruleFields.join(', ')}.`
            : 'Saved for this chat: nothing extra (default rules).';
    }

    engine.onUpdate(render);
    render();
    return { root, render };
}
