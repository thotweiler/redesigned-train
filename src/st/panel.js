// The state and log panel, in SillyTavern's Extensions drawer: a test harness (REQUIREMENTS.md M-2).
// It calls only the engine's API (src/core/api.js lists it) and imports nothing from src/core, so a new
// front end can replace it without touching the engine (test/api.test.js checks both).
// Built with DOM calls and textContent only: chat text never becomes HTML.

import { getSettings } from './host.js';

const LOG_LIMIT = 300;

function el(tag, attrs = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k.startsWith('on')) e.addEventListener(k.slice(2), guarded(v));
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

// A panel action that fails says so in a popup instead of doing nothing.
function guarded(fn) {
    const fail = (e) => {
        console.error('[Story Engine] panel action failed', e);
        toast('error', `That didn't work: ${e?.message ?? e}. Please send Copy state + log.`);
    };
    return function (...args) {
        try {
            const r = fn.apply(this, args);
            if (r && typeof r.then === 'function') r.catch(fail);
            return r;
        } catch (e) { fail(e); }
    };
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

export function createPanel(engine, display = null) {
    const root = el('div', { class: 'story-engine-settings', id: 'story_engine_panel' });
    const content = el('div', { class: 'inline-drawer-content' });
    root.append(el('div', { class: 'inline-drawer' },
        el('div', { class: 'inline-drawer-toggle inline-drawer-header' },
            el('b', { text: 'Story Engine' }),
            el('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
        content));

    const status = el('div', { class: 'se-status' });
    const charBox = el('div', { class: 'se-characters' });
    const hudBox = el('div', { class: 'se-hud' });
    const injectBox = el('pre', { class: 'se-inject', id: 'story_engine_inject_now' });
    // C-R11: the exact injection any reply was written with, tokens per module, and what was left out.
    const replyInjectSelect = el('select', { class: 'text_pole', id: 'story_engine_inject_reply', onchange: () => renderReplyInjection() });
    const replyInjectBox = el('div', { class: 'se-reply-inject', id: 'story_engine_inject_record' });
    const logBox = el('div', { class: 'se-log' });
    const charSelect = el('select', { class: 'text_pole se-char-select' });
    const rulesRow = el('div', { class: 'se-row se-rules-row' });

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

    // --- The utility model (Phase 3, REQUIREMENTS.md U-3a, U-19, ST-24) ---------------------------
    // The profile is one Connection Profile for every chat, with no default; timeout, input cap and
    // retries are this chat's own. Picking a profile never switches your active connection (U-3b).
    const utilityStatusBox = el('div', { class: 'se-file-status', id: 'story_engine_utility_status' });
    const utilitySelect = el('select', { class: 'text_pole', id: 'story_engine_utility_profile' });
    utilitySelect.addEventListener('change', async () => {
        const st = await engine.setUtilityProfile(utilitySelect.value || null);
        toast(st.on ? 'success' : 'info', st.on ? `The utility call now uses ${st.profileName}.` : `The utility call is off: ${st.why}.`);
    });
    const numberInput = (id, min, max, step) => el('input', { type: 'number', min: String(min), max: String(max), step: String(step), class: 'text_pole se-num', id });
    const utilityTimeout = numberInput('story_engine_utility_timeout', 5, 300, 5);
    const utilityCap = numberInput('story_engine_utility_cap', 1000, 100000, 500);
    const utilityRetries = numberInput('story_engine_utility_retries', 0, 2, 1);
    const saveUtility = async () => {
        const v = await engine.setUtilitySettings({ timeoutSec: utilityTimeout.value, inputCap: utilityCap.value, retries: utilityRetries.value });
        utilityTimeout.value = String(v.timeoutSec);
        utilityCap.value = String(v.inputCap);
        utilityRetries.value = String(v.retries);
    };
    for (const i of [utilityTimeout, utilityCap, utilityRetries]) i.addEventListener('change', saveUtility);
    // U-17b, U-17d: the prompt evals, run with your utility profile, each 3 times; a failure report to copy
    // when an eval fails (an eval passes when 2 of its 3 runs score 90% or more).
    const evalBox = el('div', { class: 'se-evals', id: 'story_engine_evals' });
    let lastEvalReport = '';
    const evalCopy = el('div', { class: 'menu_button', id: 'story_engine_evals_copy', style: 'display:none', onclick: async () => {
        const ok = await copyToClipboard(lastEvalReport);
        toast(ok ? 'success' : 'error', ok ? 'Eval report copied. Paste it into this project\'s chat.' : 'Copy failed. Your browser blocked the clipboard.');
    } }, 'Copy eval report');
    const evalBtn = el('div', { class: 'menu_button', id: 'story_engine_evals_run', onclick: async () => {
        const total = engine.evalList().length;
        evalBox.replaceChildren(el('div', { text: `Running ${total} prompt evals…` }));
        evalCopy.style.display = 'none';
        const rows = [];
        const r = await engine.runEvals({ onProgress: (done, all, res) => {
            if (res) rows.push(el('div', { class: `se-eval se-${res.pass ? 'applied' : 'warn'}`, text: `${res.pass ? 'Pass' : 'Fail'} ${res.runsText}: ${res.title} (${res.covers})` }));
            evalBox.replaceChildren(el('div', { text: `${done} of ${all} runs done…` }), ...rows);
        } });
        if (!r.ok && !r.results.length) {
            evalBox.replaceChildren(el('div', { text: r.why }));
            return toast('warning', r.why);
        }
        lastEvalReport = r.report;
        const passed = r.results.filter(x => x.pass).length;
        evalBox.replaceChildren(el('div', { text: `${passed} of ${r.results.length} evals passed (${r.rule}).${r.ok ? '' : ` ${r.why}`}` }), ...rows);
        evalCopy.style.display = passed < r.results.length ? '' : 'none';
        toast(passed === r.results.length ? 'success' : 'warning', `${passed} of ${r.results.length} prompt evals passed.`);
    } }, 'Run prompt evals');
    const utilitySection = section('Utility model',
        utilityStatusBox,
        el('label', { class: 'se-row' }, 'Connection Profile: ', utilitySelect),
        el('div', { class: 'se-row' },
            el('label', {}, 'Timeout (s) ', utilityTimeout),
            el('label', {}, ' Input cap (tokens) ', utilityCap),
            el('label', {}, ' Retries ', utilityRetries)),
        el('div', { class: 'se-dim', text: 'Timeout, input cap and retries are for this chat.' }),
        el('div', { class: 'se-row' }, evalBtn, evalCopy),
        evalBox);
    const renderUtility = () => {
        const st = engine.utilityStatus();
        const profiles = engine.utilityProfiles();
        const keep = st.profileId ?? '';
        utilitySelect.replaceChildren(el('option', { value: '', text: 'none (utility call off)' }),
            ...profiles.map(p => el('option', { value: p.id, text: p.name })));
        if (keep && !profiles.some(p => p.id === keep)) utilitySelect.append(el('option', { value: keep, text: '(missing profile)' }));
        utilitySelect.value = keep;
        utilityStatusBox.textContent = st.on ? `On: the utility call uses ${st.profileName} once per message you send.` : `Utility call: off: ${st.why}. Everything that needs no AI still works.`;
        const v = engine.utilitySettings();
        if (document.activeElement !== utilityTimeout) utilityTimeout.value = String(v.timeoutSec);
        if (document.activeElement !== utilityCap) utilityCap.value = String(v.inputCap);
        if (document.activeElement !== utilityRetries) utilityRetries.value = String(v.retries);
    };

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
        displaySwitch('characterStrip', 'Character strip: who\'s named in the reply'),
        displaySwitch('dialogueHover', 'Dialogue hover cards (hides the [[...]] tags)'));

    // --- Edit a trait ---------------------------------------------------------------------
    const fieldInput = el('input', { class: 'text_pole', placeholder: 'trait (e.g. height, outfit)' });
    const valueInput = el('input', { class: 'text_pole', placeholder: 'new value (e.g. 182 cm)' });
    const modeSelect = el('select', { class: 'text_pole' },
        el('option', { value: 'you', text: 'Set by me' }),
        el('option', { value: 'event', text: 'Change event (in-story)' }));
    const causeInput = el('input', { class: 'text_pole', placeholder: 'cause (change events only)' });
    const applyEdit = el('div', { class: 'menu_button', onclick: async () => {
        // Reports on THIS change (the log is in chat order, so its newest entry may be another one).
        // A refused change is not kept.
        const res = await engine.editTrait({ char: charSelect.value, field: fieldInput.value.trim(), value: valueInput.value, mode: modeSelect.value, cause: causeInput.value });
        if (res.ok) toast('success', 'Saved. It is pinned to your latest message.');
        else toast('warning', `Not changed. ${res.reason ?? ''}`.trim());
    } }, 'Apply');

    // --- Profiles file (v0.4.0) ---------------------------------------------------------------
    // Character, space and item profiles ([story-engine npc], [story-engine space], [story-engine item]),
    // pasted or from a file. A dice cast never holds characters.
    const npcText = el('textarea', { class: 'text_pole se-npc-text', id: 'story_engine_profiles_text', rows: '5', placeholder: '[story-engine npc]\nformat: 1\nname: ...\n[/story-engine]' });
    const profilesResult = el('div', { class: 'se-file-problems', id: 'story_engine_profiles_result' });
    const diffBox = el('div', { class: 'se-diffs', id: 'story_engine_profile_diffs' });
    const reportProfiles = (r, from) => {
        const list = [...r.notes, ...r.problems.filter(p => p.level !== 'info').map(p => ({ level: p.level, text: `${p.where}: ${p.text}` }))];
        const n = (count, one) => `${count} ${one}${count === 1 ? '' : 's'}`;
        const parts = [
            r.added || !(r.unchanged || r.diffs.length || r.spaces || r.items) ? `${n(r.added, 'new character')}` : null,
            r.unchanged ? `${n(r.unchanged, 'character')} unchanged` : null,
            r.diffs.length ? `${n(r.diffs.length, 'character')} changed in the file (choose below)` : null,
            r.spaces ? `${n(r.spaces, 'space')} kept${r.librarySpaces ? `, in the setting's library (${r.library})` : ''}` : null,
            r.items ? `${n(r.items, 'item')} kept` : null,
        ].filter(Boolean);
        const head = r.ok ? `${from}: ${parts.join(', ')}.` : `${from}: nothing loaded.`;
        profilesResult.replaceChildren(...[el('div', { text: head }),
            ...list.slice(0, 60).map(p => el('div', { class: `se-problem se-${p.level}`, text: `${p.level === 'error' ? 'Error' : 'Warning'}: ${p.text}` })),
            list.length > 60 ? el('div', { class: 'se-dim', text: `…and ${list.length - 60} more. Run the validator for the full list.` }) : null].filter(Boolean));
        toast(r.ok ? 'success' : 'warning', head);
    };
    const npcBtn = el('div', { class: 'menu_button', id: 'story_engine_profiles_load', onclick: async () => {
        const r = await engine.loadProfiles(npcText.value);
        reportProfiles(r, 'Pasted profiles');
        if (r.ok) npcText.value = '';
    } }, 'Load profiles');
    const npcFile = el('input', { type: 'file', accept: '.txt,.md,text/plain', id: 'story_engine_npc_file', class: 'se-file' });
    npcFile.addEventListener('change', async () => {
        const f = npcFile.files?.[0];
        if (!f) return;
        const text = await f.text();
        npcFile.value = '';
        reportProfiles(await engine.loadProfiles(text), f.name);
    });

    // --- Setting file (v0.4.0) ---------------------------------------------------------------
    const settingStatus = el('div', { class: 'se-file-status', id: 'story_engine_setting_status' });
    const settingProblems = el('div', { class: 'se-file-problems', id: 'story_engine_setting_problems' });
    const settingSelect = el('select', { class: 'text_pole', id: 'story_engine_setting_select' });
    const settingFile = el('input', { type: 'file', accept: '.json,application/json', id: 'story_engine_setting_file', class: 'se-file' });
    const featureBox = el('div', { class: 'se-features', id: 'story_engine_features' });
    settingFile.addEventListener('change', async () => {
        const f = settingFile.files?.[0];
        if (!f) return;
        const text = await f.text();
        settingFile.value = '';
        const r = await engine.importSetting(text);
        const list = (r.problems ?? []).filter(p => p.level !== 'info');
        const cmp = r.comparison;
        const cmpLines = cmp ? [
            ...cmp.breaking.map(t => ({ level: 'error', text: `Breaks chats: ${t}` })),
            ...cmp.renamed.map(t => ({ level: 'info', text: `Renamed: ${t}` })),
            ...cmp.removed.map(t => ({ level: 'info', text: `Removed: ${t}` })),
        ] : [];
        settingProblems.replaceChildren(
            el('div', { text: r.ok ? `${r.name} ${r.replaced ? 'updated' : 'installed'}${list.length ? ` with ${list.length} warning${list.length === 1 ? '' : 's'}` : ''}.` : `Not installed: ${r.refused}` }),
            ...[...list, ...cmpLines].slice(0, 60).map(p => el('div', { class: `se-problem se-${p.level}`, text: `${p.level === 'error' ? 'Error' : p.level === 'warn' ? 'Warning' : 'Note'}${p.where ? ` (${p.where})` : ''}: ${p.text}` })));
        if (!r.ok) return toast('error', `Not installed: ${r.refused}`);
        toast('success', `${r.name} ${r.replaced ? 'updated' : 'installed'}.${engine.settingInfo()?.id === r.id ? '' : ' Choose it below to use it in this chat.'}`);
        settingSelect.value = r.id;
    });
    const useSettingBtn = el('div', { class: 'menu_button', id: 'story_engine_setting_use', onclick: async () => {
        const r = await engine.chooseSetting(settingSelect.value || null);
        if (!r.ok) return toast('error', r.refused);
        const cs = engine.settingInfo();
        toast('success', cs ? `This chat now uses ${cs.name}.` : 'This chat now uses no setting file (the built-in default setting).');
    } }, 'Use in this chat');
    let removeSettingArmed = null;
    const removeSettingBtn = el('div', { class: 'menu_button', onclick: async () => {
        const id = settingSelect.value;
        if (!id) return;
        if (removeSettingArmed !== id) {
            removeSettingArmed = id;
            removeSettingBtn.textContent = 'Click again to remove';
            setTimeout(() => { removeSettingArmed = null; removeSettingBtn.textContent = 'Remove'; }, 4000);
            return;
        }
        removeSettingArmed = null;
        removeSettingBtn.textContent = 'Remove';
        await engine.removeSetting(id);
        toast('info', 'Setting file removed.');
    } }, 'Remove');

    // --- Cast file (Phase 2) ----------------------------------------------------------------
    const castStatus = el('div', { class: 'se-cast-status se-file-status', id: 'story_engine_cast_status' });
    const castProblems = el('div', { class: 'se-cast-problems se-file-problems', id: 'story_engine_cast_problems' });
    const castSelect = el('select', { class: 'text_pole', id: 'story_engine_cast_select' });
    const castFile = el('input', { type: 'file', accept: '.json,application/json', id: 'story_engine_cast_file', class: 'se-file' });
    const showProblems = (title, problems) => {
        const list = (problems ?? []).filter(p => p.level !== 'info');
        castProblems.replaceChildren(...(list.length || title ? [
            title ? el('div', { text: title }) : null,
            ...list.slice(0, 60).map(p => el('div', { class: `se-problem se-${p.level}`, text: `${p.level === 'error' ? 'Error' : 'Warning'} (${p.where}): ${p.text}` })),
            list.length > 60 ? el('div', { class: 'se-dim', text: `…and ${list.length - 60} more. Run the validator for the full list.` }) : null,
        ] : []));
    };
    castFile.addEventListener('change', async () => {
        const f = castFile.files?.[0];
        if (!f) return;
        const text = await f.text();
        castFile.value = '';
        const r = await engine.importCast(text);
        if (!r.ok) {
            showProblems(r.refused, r.problems);
            return toast('error', `Not installed: ${r.refused}`);
        }
        const warns = r.problems.filter(p => p.level === 'warn').length;
        showProblems(warns ? `${r.name} installed with ${warns} warning${warns === 1 ? '' : 's'}:` : '', r.problems);
        toast('success', `${r.name} ${r.replaced ? 'updated' : 'installed'}.${engine.castInfo()?.id === r.id ? '' : ' Choose it below to use it in this chat.'}`);
        castSelect.value = r.id;
    });
    const useCastBtn = el('div', { class: 'menu_button', id: 'story_engine_cast_use', onclick: async () => {
        if (!castSelect.value) return toast('warning', 'Import a cast file first.');
        const r = await engine.chooseCast(castSelect.value);
        if (!r.ok) return toast('error', r.refused);
        toast('success', `This chat now uses ${engine.castInfo()?.name}.`);
    } }, 'Use in this chat');
    let removeArmed = null;
    const removeCastBtn = el('div', { class: 'menu_button', onclick: async () => {
        const id = castSelect.value;
        if (!id) return;
        if (removeArmed !== id) {
            removeArmed = id;
            removeCastBtn.textContent = 'Click again to remove';
            setTimeout(() => { removeArmed = null; removeCastBtn.textContent = 'Remove'; }, 4000);
            return;
        }
        removeArmed = null;
        removeCastBtn.textContent = 'Remove';
        await engine.removeCast(id);
        toast('info', 'Cast removed. Characters already rolled from it keep everything they had.');
    } }, 'Remove');

    // --- Ask for characters (Phase 2) -------------------------------------------------------
    const askKind = el('select', { class: 'text_pole', id: 'story_engine_ask_kind' });
    const askCount = el('input', { type: 'number', min: '1', step: '1', value: '1', class: 'text_pole se-narrow', id: 'story_engine_ask_count' });
    const askGroup = el('select', { class: 'text_pole', id: 'story_engine_ask_group' });
    const askName = el('input', { class: 'text_pole', placeholder: 'name (optional)', id: 'story_engine_ask_name' });
    const askWords = el('input', { class: 'text_pole', placeholder: 'shortcut words (optional, e.g. ', id: 'story_engine_ask_words' });
    const askTraits = el('div', { class: 'se-ask-traits' });
    const askPreview = el('div', { class: 'se-preview' });
    const queueBox = el('div', { class: 'se-queue' });
    let askInputs = [];   // [{ key, input, kind: 'value'|'min'|'max' }]
    // What the Ask form was last built for. It is set only after a build succeeds, so a failed or
    // missing build is tried again on the next update instead of leaving an empty dropdown.
    let askMenuFor;
    const askNote = (text, cls = 'se-dim') => {
        askKind.replaceChildren();
        askGroup.replaceChildren();
        askTraits.replaceChildren(el('div', { class: cls, text }));
    };
    const buildAskForm = () => {
        const m = engine.requestMenu();
        const key = m.key;
        if (askMenuFor === key && (!m.ok || askKind.options.length)) return;
        askMenuFor = undefined;
        askInputs = [];
        if (!m.ok) {
            askNote(m.reason, m.error ? 'se-warn' : 'se-dim');
            if (!m.error) askMenuFor = key;
            return;
        }
        const cc = { name: m.castName };
        try {
            const menu = m.menu;
            askKind.replaceChildren(...menu.kinds.map(k => el('option', { value: k.id, text: k.name })));
            askGroup.replaceChildren(el('option', { value: '', text: 'no group' }), ...menu.groups.map(g => el('option', { value: g.id, text: `${g.id} (${g.count[0]}-${g.count[1]})` })));
            askWords.placeholder = menu.aliases.length ? `shortcut words (optional, e.g. ${menu.aliases.slice(0, 3).join(', ')})` : 'shortcut words (none in this cast)';
            askCount.max = String(menu.maxPerRequest);
            const rows = [];
            for (const t of menu.traits) {
                if (t.bounds && (t.type === 'measure' || t.type === 'number')) {
                    const lo = el('input', { class: 'text_pole se-narrow', placeholder: `min ${t.unit ?? ''}`.trim() });
                    const hi = el('input', { class: 'text_pole se-narrow', placeholder: `max ${t.unit ?? ''}`.trim() });
                    const exact = el('input', { class: 'text_pole se-narrow', placeholder: `exact${t.unit ? ` (${t.unit})` : ''}` });
                    askInputs.push({ key: t.key, input: exact, kind: 'value' }, { key: t.key, input: lo, kind: 'min' }, { key: t.key, input: hi, kind: 'max' });
                    rows.push(el('div', { class: 'se-row se-ask-row' }, el('span', { class: 'se-ask-label', text: t.label }), exact, lo, hi));
                    continue;
                }
                const listId = `story_engine_dl_${t.key}`;
                const input = el('input', { class: 'text_pole', list: t.values?.length ? listId : null, placeholder: t.request === 'append' ? 'added to what the dice roll' : 'any' });
                askInputs.push({ key: t.key, input, kind: 'value' });
                rows.push(el('div', { class: 'se-row se-ask-row' }, el('span', { class: 'se-ask-label', text: t.label }), input,
                    t.values?.length ? el('datalist', { id: listId }, ...t.values.slice(0, 3000).map(v => el('option', { value: v }))) : null));
            }
            for (const sz of menu.sizes) {
                const lo = el('input', { class: 'text_pole se-narrow', placeholder: 'min (cm or ft)' });
                const hi = el('input', { class: 'text_pole se-narrow', placeholder: 'max (cm or ft)' });
                askInputs.push({ key: sz.key, input: lo, kind: 'min' }, { key: sz.key, input: hi, kind: 'max' });
                rows.push(el('div', { class: 'se-row se-ask-row' }, el('span', { class: 'se-ask-label', text: sz.key.replace(/_/g, ' ') }), lo, hi));
            }
            askTraits.replaceChildren(...rows);
            if (askKind.options.length) askMenuFor = key;
            else askNote(`${cc.name} defines no kinds of character, so there is nothing to ask for.`, 'se-warn');
        } catch (e) {
            console.error('[Story Engine] could not build the Ask form', e);
            askInputs = [];
            askNote(`The Ask form couldn't be built from ${cc.name}: ${e?.message ?? e}. Please report this with Copy state + log.`, 'se-warn');
        }
    };
    const readAsk = () => {
        const specifics = {};
        const bounds = {};
        for (const a of askInputs) {
            const v = a.input.value.trim();
            if (!v) continue;
            if (a.kind === 'value') specifics[a.key] = v;
            else {
                bounds[a.key] = bounds[a.key] ?? [null, null];
                bounds[a.key][a.kind === 'min' ? 0 : 1] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
            }
        }
        if (askName.value.trim()) specifics.name = askName.value.trim();
        const words = askWords.value.split(',').map(x => x.trim()).filter(Boolean);
        return { kind: askKind.value, count: Number(askCount.value) || 1, group: askGroup.value || undefined, specifics, bounds, words };
    };
    const clearAsk = () => {
        for (const a of askInputs) a.input.value = '';
        askName.value = '';
        askWords.value = '';
        askCount.value = '1';
        askGroup.value = '';
    };
    const askBtn = el('div', { class: 'menu_button', id: 'story_engine_ask', onclick: async () => {
        const r = await engine.queueRequest(readAsk());
        if (!r.ok) return toast('warning', `Not queued. ${r.problems.join(' ')}`);
        clearAsk();
        askPreview.replaceChildren();
        toast('success', 'Queued. They arrive with your next message (or an empty send).');
    } }, 'Ask');
    const tryBtn = el('div', { class: 'menu_button', id: 'story_engine_try', onclick: () => {
        const r = engine.tryRoll(readAsk(), 5);
        if (!r.ok) return toast('warning', r.problems.join(' '));
        askPreview.replaceChildren(
            el('div', { class: 'se-dim', text: 'Five sample rolls (nothing is saved):' }),
            ...r.results.map(x => el('div', { class: 'se-preview-item' },
                el('div', { text: x.basics.replace(/^\[Story Engine\] New arrival \([^)]*\): /, '') }),
                x.details ? el('div', { class: 'se-dim', text: x.details.replace(/^\[Story Engine\] /, '') }) : null,
                x.notes.length ? el('div', { class: 'se-warn', text: x.notes.join(' ') }) : null)));
    } }, 'Try a roll');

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
        const r = await engine.addTestCharacter(testName.value);
        if (r.ok) testName.value = '';
    } }, 'Add');

    // --- Contradiction flags (v0.5.13) ------------------------------------------------------------
    // A reply that disagrees with the state (P-10a): "update the state" or "keep the state" (P-10b).
    const flagBox = el('div', { class: 'se-flags', id: 'story_engine_flags' });
    const renderFlags = () => {
        const flags = engine.flagsNow();
        const open = flags.filter(f => !f.chosen);
        flagBox.replaceChildren(
            el('div', { class: open.length ? 'se-warn' : 'se-dim', text: open.length ? `${open.length} open contradiction flag${open.length === 1 ? '' : 's'}:` : 'No open contradiction flags.' }),
            ...flags.map(f => el('div', { class: `se-flag${f.chosen ? ' se-dim' : ''}`, 'data-flag': f.id },
                el('div', { text: `${f.chosen ? (f.chosen === 'update' ? '✓ updated: ' : '✓ kept: ') : '⚠ '}${f.text}` }),
                f.note && !f.chosen ? el('div', { class: 'se-dim', text: f.note }) : null,
                f.chosen ? null : el('div', { class: 'se-row' },
                    ...f.choices.map(ch => el('div', { class: `menu_button se-flag-${ch}`, onclick: async () => {
                        const res = await engine.resolveFlag(f.id, ch);
                        toast(res.ok ? 'success' : 'warning', res.ok ? (ch === 'update' ? 'State updated. Undo it in the log if you change your mind.' : 'State kept. Swipe or edit the reply if it should change.') : `Not done. ${res.reason ?? ''}`.trim());
                    } }, ch === 'update' ? 'Update the state' : 'Keep the state'))))));
    };

    // --- Lorebook gate (v0.5.13) ---------------------------------------------------------------
    // What the gate did to tagged lorebook entries at the last World Info load (P-6d, P-6e).
    const gateBox = el('div', { class: 'se-gate', id: 'story_engine_lore_gate' });
    const renderGate = () => {
        const g = engine.loreGateNow();
        if (!g) { gateBox.replaceChildren(el('div', { class: 'se-dim', text: 'No World Info load yet in this session. Entries with [with:] or [at:] in the title, and MemoryBooks memories of this chat, are checked at each one.' })); return; }
        // replaceChildren() would write a null as the text "null", so leave out the parts that aren't there.
        gateBox.replaceChildren(...[
            g.failed ? el('div', { class: 'se-warn', text: g.failed }) : null,
            el('div', { class: 'se-dim', text: `Last World Info load: ${g.passed.length} tagged entr${g.passed.length === 1 ? 'y' : 'ies'} let through, ${g.removed.length} taken out.` }),
            ...g.passed.map(x => el('div', { class: 'se-gate-passed', text: `✓ ${x.title} (${x.world ?? 'lorebook'}): ${x.why}` })),
            ...g.removed.map(x => el('div', { class: 'se-gate-removed se-dim', text: `✗ ${x.title} (${x.world ?? 'lorebook'})${x.why ? `: ${x.why}` : ''}` })),
            ...g.notes.map(n => el('div', { class: 'se-warn', text: n })),
        ].filter(Boolean));
    };

    // --- Spaces (v0.4.1) -----------------------------------------------------------------------
    // The scene's space from the HUD Location (SP-3 to SP-5), a space kind pick (SP-4), Save to setting
    // (SP-8) and the setting's library (SP-14). Everything goes through the engine.
    const spaceBox = el('div', { class: 'se-space', id: 'story_engine_space' });
    const pickKind = el('select', { class: 'text_pole', id: 'story_engine_space_kind' });
    const pickFor = el('select', { class: 'text_pole', id: 'story_engine_space_for' });
    const pickBtn = el('div', { class: 'menu_button', id: 'story_engine_space_pick', onclick: async () => {
        const v = pickFor.value;
        const res = await engine.pickSpaceKind({ spaceKind: pickKind.value, builtFor: v.startsWith('owner:') ? 'owner' : (v || undefined), ownerId: v.startsWith('owner:') ? v.slice(6) : null });
        toast(res.ok ? 'success' : 'warning', res.ok ? 'Space kind picked. It is pinned to your latest message; undo it in the log.' : `Not picked. ${res.reason ?? ''}`.trim());
    } }, 'Pick');
    const pickRow = el('div', { class: 'se-row se-space-pick' }, pickKind, pickFor, pickBtn);
    const saveSpaceBtn = el('div', { class: 'menu_button', id: 'story_engine_space_save', onclick: async () => {
        const key = saveSpaceBtn.dataset.key;
        if (!key) return;
        const res = await engine.saveSpaceToLibrary(key);
        toast(res.ok ? 'success' : 'warning', res.ok ? `${res.name} saved to the setting's library (${res.file}). Every chat of this setting finds it.` : `Not saved. ${res.reason ?? ''}`.trim());
    } }, 'Save to setting');
    // Change the current space by hand (SP-15a to SP-15d): any field, written as a space profile writes it.
    const changeField = el('input', { class: 'text_pole', id: 'story_engine_space_change_field', placeholder: 'space field (status, light, floor length, an open field)', list: 'story_engine_space_change_fields' });
    const changeFields = el('datalist', { id: 'story_engine_space_change_fields' });
    const changeValue = el('input', { class: 'text_pole', id: 'story_engine_space_change_value', placeholder: 'the space\'s new value (damaged, dim, 24 ft)' });
    const changeCause = el('input', { class: 'text_pole', id: 'story_engine_space_change_cause', placeholder: 'what changed the space (optional, 15 words or fewer)' });
    const changeBtn = el('div', { class: 'menu_button', id: 'story_engine_space_change', onclick: async () => {
        const res = await engine.changeSpace({ field: changeField.value, value: changeValue.value, cause: changeCause.value || null });
        if (res.ok) { changeValue.value = ''; changeCause.value = ''; }
        toast(res.ok ? 'success' : 'warning', res.ok ? 'Space changed in this chat. It is pinned to your latest message; undo it in the log.' : `Not changed. ${res.reason ?? ''}`.trim());
    } }, 'Change this space');
    const changeRow = el('div', { class: 'se-row se-space-change' }, changeField, changeFields, changeValue, changeCause, changeBtn);
    const saveChangesBtn = el('div', { class: 'menu_button', id: 'story_engine_space_save_changes', onclick: async () => {
        const id = saveChangesBtn.dataset.id;
        if (!id) return;
        const res = await engine.saveSpaceChangesToLibrary(id);
        toast(res.ok ? 'success' : 'warning', res.ok ? `${res.name}'s library copy now has this chat's changes (${res.file}).` : `Not saved. ${res.reason ?? ''}`.trim());
    } }, 'Save to setting (replace the library copy)');
    const improvisedBox = el('div', { class: 'se-improvised', id: 'story_engine_improvised' });
    const libraryBox = el('div', { class: 'se-library', id: 'story_engine_library' });
    const exportBtn = el('div', { class: 'menu_button', id: 'story_engine_library_export', onclick: () => {
        const { fileName, text } = engine.exportLibraryText();
        const a = el('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: fileName });
        document.body.append(a);
        a.click();
        a.remove();
        toast('success', `Library exported as ${fileName}: a profiles file.`);
    } }, 'Export library as a profiles file');
    const spaceDetails = (v) => (v ? el('div', { class: 'se-space-details' },
        ...v.inputs.map(i => el('div', { class: 'se-dim', text: `${i.label}: ${i.value}${i.how && i.how !== 'given' ? ` (${i.how})` : ''}` })),
        el('div', { class: 'se-dim se-space-outputs', text: v.outputs.text }),
        v.scale ? el('div', { class: 'se-dim', text: v.scale }) : null,
        ...v.derived.map(d => el('div', { class: 'se-dim', text: `derived: ${d}` })),
        ...v.accommodations.map(a => el('div', { class: 'se-dim', text: `accommodation: ${a}` })),
        ...v.accommodationNotes.map(a => el('div', { class: 'se-warn', text: a })),
        v.open.length ? el('div', { class: 'se-dim', text: `open fields: ${v.open.map(o => `${o.field} ${o.value}${o.how === 'rolled' ? ' 🎲' : ''}`).join(' · ')}` }) : null,
        ...(v.changed ?? []).map(c => el('div', { class: 'se-dim se-space-changed', text: `changed in this chat: ${c.text}` }))) : null);
    const renderSpaces = (here) => {
        const regionText = here.region ? ` · region ${here.region.name} (${{ space: 'the space\'s own', named: 'named in the Location', reported: 'from the utility call', previous: 'the previous space\'s', default: 'the default region' }[here.region.how] ?? here.region.how})` : '';
        const head = here.status === 'space'
            ? `Current space: ${here.name} (${here.ref?.type === 'library' ? 'library space' : `improvised${here.space?.spaceKind ? `, ${here.space.spaceKind.name}` : ''}`})${regionText}${here.carried ? ' · carried: the last reply has no HUD' : ''}`
            : here.status === 'waiting'
                ? `Waiting for your pick: which space kind is "${here.location}"?${regionText}`
                : here.status === 'building' ? `Building "${here.location}"…${regionText}` : 'No current space: no HUD yet.';
        spaceBox.replaceChildren(...[el('div', { class: here.status === 'waiting' ? 'se-warn' : '' , text: head }),
            here.how ? el('div', { class: 'se-dim', text: here.how }) : null,
            spaceDetails(here.space)].filter(Boolean));
        // the pick form: for a place waiting for a pick, or to change an improvised place's space kind
        pickRow.style.display = here.canPick ? '' : 'none';
        if (here.canPick) {
            const kinds = engine.spaceKindList();
            const keepK = pickKind.value;
            pickKind.replaceChildren(...kinds.map(k => el('option', { value: k.id, text: `${k.name}${k.outdoor ? ' (outdoors)' : ''}` })));
            pickKind.value = kinds.some(k => k.id === keepK) ? keepK : (here.pick?.spaceKind ?? here.space?.spaceKind?.id ?? kinds[0]?.id ?? '');
            const keepF = pickFor.value;
            const sizes = engine.sizeClassList();
            const owners = engine.ownerChoices();
            pickFor.replaceChildren(el('option', { value: '', text: 'built for: the space kind\'s size class' }),
                ...sizes.map(c => el('option', { value: c.id, text: `built for: ${c.name} (${c.reference.toLocaleString('en-US')} lb)` })),
                ...owners.map(o => el('option', { value: `owner:${o.id}`, text: `built for its owner: ${o.name} (${Math.round(o.weight).toLocaleString('en-US')} lb)` })));
            if ([...pickFor.options].some(o => o.value === keepF)) pickFor.value = keepF;
            pickBtn.textContent = here.status === 'waiting' ? 'Pick' : 'Change space kind';
        }
        saveSpaceBtn.style.display = here.canSave ? '' : 'none';
        saveSpaceBtn.dataset.key = here.canSave ? here.key : '';
        changeRow.style.display = here.status === 'space' ? '' : 'none';
        if (here.status === 'space') changeFields.replaceChildren(...[...engine.spaceChangeFields(), ...(here.space?.open ?? []).map(o => o.field)].map(f => el('option', { value: f })));
        saveChangesBtn.style.display = here.canSaveChanges ? '' : 'none';
        saveChangesBtn.dataset.id = here.canSaveChanges ? here.ref.id : '';
        const imps = engine.improvisedSpaces();
        improvisedBox.replaceChildren(el('div', { class: 'se-dim', text: imps.length ? `Improvised in this chat (${imps.length}):` : 'No improvised places in this chat yet.' }),
            ...imps.map(i => el('div', { class: 'se-improvised-item', 'data-key': i.key },
                `${i.name}: ${i.spaceKind.name}, ${i.region}, first at reply #${i.firstAt}${i.status !== 'built' ? ` (${i.status})` : ''} `,
                i.status === 'built' ? el('span', { class: 'se-link', text: 'save to setting', onclick: async () => {
                    const res = await engine.saveSpaceToLibrary(i.key);
                    toast(res.ok ? 'success' : 'warning', res.ok ? `${res.name} saved to the setting's library.` : `Not saved. ${res.reason ?? ''}`.trim());
                } }) : null)));
        const lib = engine.librarySpaces();
        libraryBox.replaceChildren(el('div', { class: 'se-dim', text: `Library of ${lib.settingId} (${lib.file}): ${lib.spaces.length} space${lib.spaces.length === 1 ? '' : 's'}.` }),
            ...lib.problems.map(p => el('div', { class: 'se-warn', text: p })),
            el('div', { class: 'se-dim', text: lib.spaces.map(x => x.name).join(', ') }));
    };

    content.append(
        status,
        el('div', { class: 'se-row' }, copyBtn, refreshBtn),
        section('Settings',
            el('label', { class: 'se-row' }, 'Token cap for everything injected ', capInput),
            el('label', { class: 'se-row' }, 'Injection depth (0 = right after the last message) ', depthInput)),
        displaySection,
        utilitySection,
        section('Files and features', featureBox),
        section('Setting file',
            settingStatus,
            el('div', { class: 'se-row' }, settingSelect, useSettingBtn, removeSettingBtn),
            el('label', { class: 'se-row' }, 'Import a setting file: ', settingFile),
            settingProblems),
        section('Dice cast file',
            castStatus,
            el('div', { class: 'se-row' }, castSelect, useCastBtn, removeCastBtn),
            el('label', { class: 'se-row' }, 'Import a cast file: ', castFile),
            castProblems),
        section('Ask for characters',
            el('div', { class: 'se-row' }, askKind, el('span', { text: '×' }), askCount, askGroup),
            el('div', { class: 'se-row' }, askName, askWords),
            askTraits,
            el('div', { class: 'se-row' }, askBtn, tryBtn),
            askPreview,
            queueBox),
        section('Characters', charBox),
        section('Contradiction flags', flagBox),
        section('Lorebook gate (remembered facts)', gateBox),
        section('HUD (read from the narrator\'s replies)', hudBox),
        section('Spaces', spaceBox, pickRow, saveSpaceBtn, changeRow, saveChangesBtn, improvisedBox, libraryBox, exportBtn),
        section('Edit a trait',
            el('div', { class: 'se-row' }, charSelect, fieldInput),
            el('div', { class: 'se-row' }, valueInput, modeSelect),
            el('div', { class: 'se-row' }, causeInput, applyEdit),
            el('div', { class: 'se-dim', text: 'Rules for this character (fixed, changeable, change-event only). The chat\'s rules win.' }),
            rulesRow),
        section('Profiles file (characters, spaces, items)', npcText, npcBtn,
            el('label', { class: 'se-row' }, 'Load character, space or item profiles: ', npcFile),
            profilesResult,
            diffBox),
        section('What the narrator gets',
            el('div', { class: 'se-dim', text: 'Next reply (as it stands now):' }),
            injectBox,
            el('label', { class: 'se-row' }, 'What a reply was written with: ', replyInjectSelect),
            replyInjectBox),
        section('Change log (newest first)', logBox),
        el('details', { class: 'se-testing' },
            el('summary', { text: 'Testing' }),
            switchRow(testToggle, 'Test tools for this chat: type "#roll Name" in a message'),
            el('div', { class: 'se-row' }, el('span', { text: 'Traits that can change through change events in this chat: ' }), eventFields, eventFieldsBtn),
            eventFieldsNow,
            el('div', { class: 'se-row' }, testName, testAdd)),
    );

    const host = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    host?.append(root);

    function renderReplyInjection() {
        const id = replyInjectSelect.value;
        const rec = id === '' ? null : engine.injectionOf(Number(id));
        if (!rec) { replyInjectBox.replaceChildren(); return; }
        const parts = Object.entries(rec.byModule ?? {}).map(([m, n]) => `${m} ${n}`).join(', ');
        replyInjectBox.replaceChildren(...[
            el('div', { class: 'se-dim', text: `${rec.tokens} of ${rec.cap} tokens${parts ? ` (${parts})` : ''}.` }),
            el('pre', { class: 'se-inject', text: rec.text || '(nothing was sent)' }),
            rec.dropped.length ? el('div', { class: 'se-warn', text: `Left out to stay under the cap: ${rec.dropped.map(d => d.text).join(' | ')}` }) : null,
            rec.refused.length ? el('div', { class: 'se-warn', text: `Left out by the line checks: ${rec.refused.map(x => x.why).join(' | ')}` }) : null,
        ].filter(Boolean));
    }

    function render() {
        const r = engine.stateNow();
        if (!r) return;
        const chars = engine.characterViews();
        const inj = engine.injectionNow();
        const hud = r.state.hud;
        const clock = engine.clock();
        const here = engine.spaceNow();
        status.replaceChildren(...[`${chars.length} character${chars.length === 1 ? '' : 's'} · ` +
            `${hud ? `${hud.date} - ${hud.time}` : 'no HUD yet'} · ` +
            `${here.status === 'space' ? here.name : here.status === 'waiting' ? 'space: waiting for your pick' : here.status === 'building' ? 'space: being built' : 'no space yet'} · ` +
            `injected ${inj.tokens}/${getSettings().tokenCap} tokens${inj.dropped.length ? `, ${inj.dropped.length} line(s) left out` : ''}`,
        clock.problems.length ? el('span', { class: 'se-badge se-time-badge', id: 'story_engine_time_badge', text: ` ⚠ ${clock.problems.length} time problem${clock.problems.length === 1 ? '' : 's'}` }) : null].filter(Boolean));

        // cast file
        const cc = engine.castInfo();
        const installed = engine.castFileList();
        const keepCast = castSelect.value;
        castSelect.replaceChildren(el('option', { value: '', text: installed.length ? 'installed casts…' : 'no casts installed' }),
            ...installed.map(x => el('option', { value: x.id, text: `${x.name}${x.edition ? ` (${x.edition})` : ''}` })));
        castSelect.value = installed.some(x => x.id === keepCast) ? keepCast : (cc?.id ?? '');
        castStatus.textContent = !cc
            ? 'No cast for this chat. Import a cast file, then choose it here.'
            : cc.refused
                ? `This chat's cast can't be used: ${cc.refused}`
                : `This chat uses ${cc.name}${cc.edition ? ` (edition ${cc.edition})` : ''}.${cc.fromCard ? ' (This card\'s usual cast; click "Use in this chat" to keep it.)' : ''}${cc.updated ? ' It was updated since this chat chose it: new characters use the new version; existing ones keep theirs until you click "Update to current cast".' : ''}`;
        buildAskForm();

        // setting file
        const cs = engine.settingInfo();
        const settingsInstalled = engine.settingFileList();
        const keepSetting = settingSelect.value;
        settingSelect.replaceChildren(el('option', { value: '', text: 'none (built-in default setting)' }),
            ...settingsInstalled.map(x => el('option', { value: x.id, text: `${x.name}${x.edition ? ` (${x.edition})` : ''}` })));
        settingSelect.value = settingsInstalled.some(x => x.id === keepSetting) ? keepSetting : (cs?.id ?? '');
        settingStatus.textContent = !cs
            ? 'No setting file for this chat: it uses the built-in default setting (Los Angeles, California; generic space kinds). A setting file is optional.'
            : cs.refused
                ? `This chat's setting file can't be used: ${cs.refused}`
                : `This chat uses ${cs.name}${cs.edition ? ` (edition ${cs.edition})` : ''}.${cs.fromCard ? ' (This card\'s usual setting file.)' : ''}${cs.updated ? ' It was updated since this chat chose it; renamed ids follow the new edition and removed ones are parked (see the log).' : ''}`;

        renderUtility();

        // which features work with this chat's files (F-9)
        const fs = engine.features();
        featureBox.replaceChildren(
            el('div', { class: 'se-dim', text: `Loaded: ${[fs.files.cast ? 'dice cast' : null, fs.files.setting ? 'setting file' : null, fs.files.profiles ? 'profiles file' : null].filter(Boolean).join(', ') || 'no files'}.` }),
            ...fs.features.map(f => el('div', { class: `se-feature se-feature-${f.state}`, 'data-feature': f.id, text: `${f.label}: ${f.text}` })));

        // profiles that changed in a file loaded again (F-24d)
        const diffs = engine.pendingProfileDiffs();
        diffBox.replaceChildren(...diffs.map(d => el('div', { class: 'se-diff', 'data-char': d.char },
            el('div', {}, el('b', { text: d.name }), ' changed in the profiles file:'),
            ...d.rows.map(row => el('div', { class: 'se-dim', text: `${row.what}: this chat "${row.chat}", file "${row.file}"${row.kept ? ` (kept: ${row.reason})` : ''}` })),
            el('div', { class: 'se-row' },
                el('div', { class: 'menu_button se-diff-update', onclick: async () => {
                    const res = await engine.applyProfileUpdate(d.char);
                    toast(res.ok ? 'success' : 'warning', res.ok ? `${d.name} updated. Undo it in the log if you change your mind.` : `Not updated. ${res.reason ?? ''}`);
                } }, 'Update this chat'),
                el('div', { class: 'menu_button se-diff-keep', onclick: () => {
                    engine.keepProfile(d.char);
                    toast('info', `${d.name} kept as in this chat.`);
                } }, 'Keep')))));

        // queue
        const queue = engine.queued();
        queueBox.replaceChildren(...(queue.length ? [
            el('div', { class: 'se-dim', text: 'Waiting for your next message:' }),
            ...queue.map(q => el('div', { class: 'se-queue-item' },
                q.what === 'promote'
                    ? `Promote ${q.name}`
                    : q.what === 'patch'
                        ? `Patch values: ${JSON.stringify(q.patch).slice(0, 120)}`
                        : `${q.count} × ${cc?.kinds?.[q.kind] ?? q.kind}${q.group ? ` (${q.group})` : ''}`,
                Object.keys(q.specifics ?? {}).length ? el('span', { class: 'se-dim', text: ` ${Object.entries(q.specifics).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${[].concat(v).join(', ')}`).join('; ')}` }) : null,
                el('span', { class: 'se-link', text: ' remove', onclick: () => engine.removeQueued(q.id) }))),
        ] : []));

        // characters
        const presence = engine.presenceNow();
        const presenceOf = new Map(presence.others.map(o => [o.id, o]));
        charBox.replaceChildren(
            el('div', { class: 'se-dim se-presence', text: presence.inUse
                ? `Who is here${presence.place ? ` (${presence.place})` : ''}: ${presence.roster.map(id => chars.find(c => c.id === id)?.name ?? id).join(', ')}.`
                : 'Who is here: not tracked yet in this chat (the utility call or "mark present" below starts it).' }),
            ...(chars.length ? chars.map(c => characterRow(c, presenceOf.get(c.id), presence.statuses)) : [el('div', { class: 'se-dim', text: 'Nobody yet.' })]));

        // character picker (keep selection)
        const keep = charSelect.value;
        charSelect.replaceChildren(el('option', { value: '', text: 'character…' }), ...chars.map(c => el('option', { value: c.id, text: c.name })));
        if (chars.some(c => c.id === keep)) charSelect.value = keep;

        // HUD and the in-world clock (ST-7, P-7c, P-9)
        hudBox.replaceChildren(hud
            ? el('div', {}, `${hud.date} - ${hud.time} | ${hud.location} | ${hud.season} | ${hud.weather} | ${hud.temperature}`,
                el('span', { class: 'se-dim', text: hud.carried ? `  (carried forward from reply #${hud.fromMessage})` : `  (reply #${hud.fromMessage})` }))
            : el('div', { class: 'se-dim', text: 'No HUD read yet.' }),
        clock.now
            ? el('div', { id: 'story_engine_clock' }, `In-world clock: ${clock.now.text} · season ${clock.now.season ?? 'none'} (from the calendar) · ${clock.now.timeOfDay ?? 'no time of day'}`,
                el('span', { class: 'se-dim', text: clock.now.elapsedText !== null ? `  (${clock.now.elapsedMinutes < 0 ? 'went back' : 'since the reply before'}: ${clock.now.elapsedText})` : '' }))
            : null,
        ...clock.problems.map(p => el('div', { class: 'se-problem se-warn se-time-problem', text: `⚠ ${p.text}` })));
        renderSpaces(here);
        renderFlags();
        renderGate();

        injectBox.textContent = inj.text || '(nothing)';
        const records = engine.injectionRecords();
        const keepReply = replyInjectSelect.value;
        replyInjectSelect.replaceChildren(
            el('option', { value: '', text: records.length ? 'choose a reply…' : 'no reply has a stored injection yet' }),
            ...records.map(x => el('option', { value: String(x.mesId), text: `reply #${x.mesId}${x.swipe ? ` (swipe ${x.swipe + 1})` : ''}` })));
        replyInjectSelect.value = records.some(x => String(x.mesId) === keepReply) ? keepReply : (records.length ? String(records.at(-1).mesId) : '');
        renderReplyInjection();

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
        void r;
        const ruleFields = Object.entries(engine.chatSettings().fieldRules?.fields ?? {}).filter(([, r]) => r?.event).map(([k]) => k.replace(/_/g, ' '));
        eventFieldsNow.textContent = ruleFields.length
            ? `Saved for this chat: ${ruleFields.join(', ')}.`
            : 'Saved for this chat: nothing extra (default rules).';
    }

    /** Where a character is and how they are, for the panel (P-1d, P-3, P-5): one line, plain words. */
    function presenceLine(p) {
        if (!p) return null;
        const bits = [];
        if (p.tier !== 'extra') bits.push(`status: ${p.status}${p.cause ? ` (${p.cause})` : ''}`);
        if (!p.present && p.tier !== 'extra') bits.push(`whereabouts: ${p.whereabouts ?? 'unknown'}${p.whereaboutsHow === 'schedule' ? ' (from the schedule)' : p.whereaboutsHow === 'reported' ? ' (reported)' : ''}`);
        if (p.intensity) bits.push(`feeling: ${p.intensity}`);
        if (p.member) bits.push('group chat member');
        return bits.length ? el('div', { class: 'se-dim se-where', text: bits.join(' · ') }) : null;
    }

    /** Hand changes for who is where (P-1d, P-3, P-5; test harness controls only). */
    function presenceControls(c, p, statuses) {
        if (!p) return [];
        const out = [el('span', { class: 'se-link', text: p.present ? 'mark not present' : 'mark present', onclick: async () => {
            const res = await engine.setPresent(c.id, !p.present);
            if (!res.ok) toast('warning', res.reason);
        } })];
        if (p.tier === 'extra') return out;
        const statusPick = el('select', { class: 'text_pole se-status-pick' }, ...statuses.map(w => el('option', { value: w, text: w })));
        statusPick.value = p.status;
        const cause = el('input', { class: 'text_pole se-status-cause', placeholder: 'why (optional, one sentence)' });
        out.push(el('span', { class: 'se-inline' }, 'status ', statusPick, cause, el('span', { class: 'se-link', text: ' set', onclick: async () => {
            const res = await engine.setStatus(c.id, statusPick.value, cause.value);
            if (!res.ok) toast('warning', res.reason);
        } })));
        const where = el('input', { class: 'text_pole se-where-input', placeholder: 'whereabouts (empty clears)' });
        out.push(el('span', { class: 'se-inline' }, where, el('span', { class: 'se-link', text: ' set whereabouts', onclick: async () => {
            const res = await engine.setWhereabouts(c.id, where.value);
            if (!res.ok) toast('warning', res.reason);
        } })));
        return out;
    }

    /** One character: traits, worked-out body sizes, and what you can do with them. */
    function characterRow(c, p = null, statuses = []) {
        const actions = [...presenceControls(c, p, statuses)];
        if (c.can.promote) {
            actions.push(el('span', { class: 'se-link', text: 'promote', onclick: async () => {
                const res = await engine.queueRequest({ promote: c.id, kind: askKind.value || undefined });
                toast(res.ok ? 'success' : 'warning', res.ok ? `${c.name} will be promoted with your next message.` : res.problems.join(' '));
            } }));
        }
        if (c.can.reroll) {
            actions.push(el('span', { class: 'se-link', text: 're-roll', onclick: async () => {
                const res = await engine.reroll(c.id);
                toast(res.ok ? 'success' : 'warning', res.ok ? `${c.name} re-rolled. Undo it in the log if you want the old roll back.` : res.reason);
            } }));
        }
        if (c.can.updateToCurrentCast) {
            actions.push(el('span', { class: 'se-link', text: 'update to current cast', onclick: async () => {
                const res = await engine.updateToCurrentCast(c.id);
                toast(res.ok ? 'success' : 'warning', res.ok ? `${c.name} now follows the current ${c.castName}.` : res.reason);
            } }));
        }
        return el('div', { class: 'se-char', 'data-char': c.id },
            el('b', { text: c.name }), ` [${c.label}]${c.present ? ' (present)' : ''} `,
            c.version ? el('span', { class: 'se-dim', text: `(${c.version}) ` }) : null,
            el('span', { class: 'se-dim', text: c.traits || 'no traits yet' }),
            c.body ? el('div', { class: 'se-dim se-body', text: c.body }) : null,
            el('div', { class: 'se-dim se-core', text: c.core }),
            c.profileRemoved ? el('div', { class: 'se-dim', text: `Profile removed in ${c.profileRemoved.edition ? `edition ${c.profileRemoved.edition} of ` : ''}${c.profileRemoved.file}: stays in this chat, no longer updated by that file.` }) : null,
            c.ownRules ? el('div', { class: 'se-dim', text: `Own rules: ${c.ownRules}` }) : null,
            presenceLine(p),
            actions.length ? el('div', { class: 'se-char-actions' }, ...actions.flatMap((a, i) => (i ? [' · ', a] : [a]))) : null);
    }

    // --- Rules for one character -----------------------------------------------------------
    // (values are prefixed so they never collide with the "Edit a trait" mode select)
    const ruleField = el('input', { class: 'text_pole', placeholder: 'trait for this character' });
    const ruleSelect = el('select', { class: 'text_pole' },
        el('option', { value: 'r-fixed', text: 'fixed' }),
        el('option', { value: 'r-changeable', text: 'changeable' }),
        el('option', { value: 'r-event', text: 'change-event only' }),
        el('option', { value: 'r-cast', text: 'follow the cast' }));
    const ruleBtn = el('div', { class: 'menu_button', onclick: async () => {
        const char = charSelect.value;
        const field = ruleField.value.trim();
        if (!char || !field) return toast('warning', 'Pick a character (above) and a trait.');
        const rule = { 'r-fixed': 'fixed', 'r-changeable': 'changeable', 'r-event': 'event', 'r-cast': null }[ruleSelect.value];
        const res = await engine.setCharacterRule(char, field, rule);
        toast(res.ok ? 'success' : 'warning', res.ok ? 'Saved for this character. A rule set for the whole chat still wins.' : res.reason);
    } }, 'Set rule');
    rulesRow.replaceChildren(ruleField, ruleSelect, ruleBtn);

    engine.onUpdate(render);
    render();
    return { root, render };
}
