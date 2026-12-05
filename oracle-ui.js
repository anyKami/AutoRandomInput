import { DICE_SIDES, SETTINGS_KEY, validateCommandRanges } from './core.js';
import { SKILL_GROUPS_KEY } from './skill-groups.js';
import { ORACLE_FIELDS, ORACLE_SETTINGS_KEY, parseOracleReply, validateOracleDraft } from './oracle-config.js';
import { previewConfigImport } from './config-transfer.js';
import { mountOracleFields } from './oracle-forms.js';
import { mountArcEditor } from './story-arc-editor.js';
import { foldNarrative, narrativeConfig } from './narrative.js';
import { renderMetadataPills, summarizeCommandMetadata } from './narrative-ui.js';

function alignCommandSlots(rule) {
    // d100 uses ranges and keeps its ordinary-die draft when switching back.
    if (rule.diceSides === 100) return;
    rule.commands = Array.from({ length: rule.diceSides }, (_, i) =>
        typeof rule.commands[i] === 'string' ? rule.commands[i] : '');
    if (Array.isArray(rule.commandMetadata)) {
        rule.commandMetadata = Array.from({ length: rule.diceSides }, (_, i) => rule.commandMetadata[i] ?? null);
    }
}

export function mountOracleUI(dialog, getContext, service, skillService, onApply) {
    const $ = s => dialog.querySelector(s);
    const panel = $('#ari-oracle-panel'), editor = $('#ari-oracle-preview');
    const fields = mountOracleFields($('#ari-oracle-constraints'), 'ari-once', ORACLE_FIELDS.filter(f => f.constraint));
    const tabs = ['random', 'narrative', 'skills', 'settings'];
    const choices = { 'select-random': true, 'load-skills': true, 'enable-random': false, 'enable-skills': false, 'enable-arc': false };
    const json = $('#ari-oracle-json');
    const destination = $('#ari-oracle-destination');
    let options, value, shown, owner, ticket = 0, returnTab = 'random', returnFocus, summaries = [];
    const status = (text, error = false) => { $('#ari-oracle-status').textContent = text; $('#ari-oracle-status').dataset.error = String(error); };
    const node = (tag, text, className) => {
        const el = document.createElement(tag); if (text !== undefined) el.textContent = text;
        if (className) el.className = className; return el;
    };
    function input(parent, labelText, object, key, { choices, number = false, area = false, rerender = false, write } = {}) {
        const label = node('label', undefined, 'ari-oracle-field'); label.append(node('span', labelText));
        const el = node(choices ? 'select' : area ? 'textarea' : 'input');
        if (choices) el.append(...choices.map(([id, title]) => new Option(title, id)));
        else if (number) { el.type = 'number'; el.step = '1'; }
        else if (area) el.rows = 3;
        el.value = typeof object[key] === 'object' ? '' : object[key] ?? '';
        el.addEventListener(choices ? 'change' : 'input', () => {
            const next = choices ? choices.find(([id]) => String(id) === el.value)?.[0] : number
                ? (el.value.trim() ? Number(el.value) : null) : el.value;
            if (write) write(next);
            else object[key] = next;
            formEdited(rerender);
        });
        label.append(el); parent.append(label); return el;
    }
    function action(parent, label, fn) {
        const btn = node('button', label); btn.type = 'button';
        btn.addEventListener('click', () => { fn(); formEdited(true); }); parent.append(btn);
    }
    function formEdited(redraw = false) {
        delete shown.jsonText; delete shown.error;
        if (redraw) renderPreview(); else validate();
    }
    function validate() {
        for (const update of summaries) update();
        let ok = false;
        const target = $('#ari-oracle-target').value, arc = target === 'arc';
        const hasSkills = target === 'skills' || target === 'both';
        const both = target === 'both';
        const binding = (target === 'random' || both) && narrativeConfig(getContext()).enabled;
        const selectRandom = binding ? destination.value !== 'library' : !both || $('#ari-oracle-select-random').checked;
        const loadSkills = !both || $('#ari-oracle-load-skills').checked;
        fields.showTarget(target);
        $('#ari-oracle-select-random-label').hidden = !both || binding;
        $('#ari-oracle-destination-label').hidden = !binding;
        $('#ari-oracle-load-skills-label').hidden = !both;
        $('#ari-oracle-enable-random').disabled = !selectRandom;
        $('#ari-oracle-enable-skills').disabled = !loadSkills;
        $('#ari-oracle-enable-random-label').hidden = target !== 'random' && target !== 'both';
        $('#ari-oracle-enable-skills-label').hidden = !hasSkills;
        $('#ari-oracle-enable-arc-label').hidden = !arc;
        $('#ari-oracle-constraint-section').hidden = arc;
        $('#ari-oracle-save-only').hidden = arc;
        $('#ari-oracle-apply').textContent = arc ? '应用到当前聊天' : '保存并应用';
        $('#ari-oracle-apply-note').textContent = arc ? '应用将替换当前聊天的剧作弧线，从第一幕开始。' : [
            both ? '两组都会保存，勾选要用于当前聊天的部分。' : '',
            hasSkills && loadSkills ? '无 MVU 也可载入技能表，历史骰点保留。' : '',
            target === 'random' && !binding ? '保存并应用将选用新的随机指令组。' : '',
        ].filter(Boolean).join(' ');
        $('#ari-oracle-json-section').hidden = !shown;
        const jsonText = shown?.jsonText ?? (value === undefined ? shown?.raw ?? '' : JSON.stringify(value, null, 2));
        if (json.value !== jsonText) json.value = jsonText;
        try {
            if (!shown || shown !== service.draft || !service.valid()) throw new Error('');
            if (value === undefined) throw new Error(shown.error || '请在草稿 JSON 中填写完整配置。');
            const bundle = validateOracleDraft(value, shown.target);
            if (arc) $('#ari-oracle-validation').textContent = `校验通过，${bundle.arc.name}共 ${bundle.arc.beats.length} 幕。`;
            else {
                const settings = getContext().extensionSettings;
                const preview = previewConfigImport(bundle, settings[SETTINGS_KEY].groups, settings[SKILL_GROUPS_KEY].groups);
                $('#ari-oracle-validation').textContent = '校验通过，将保存为：' + [...preview.randomGroups, ...preview.skillGroups].map(g => g.name).join('、');
            }
            $('#ari-oracle-validation').dataset.error = 'false'; ok = true;
        } catch (error) {
            $('#ari-oracle-validation').textContent = error.message; $('#ari-oracle-validation').dataset.error = 'true';
        }
        $('#ari-oracle-apply').disabled = !ok || (!binding && both && !selectRandom && !loadSkills) || (!getContext().chatId && !getContext().chat?.length);
        $('#ari-oracle-save-only').disabled = !ok;
    }
    function renderPreview() {
        editor.replaceChildren(); summaries = [];
        if (!value || typeof value !== 'object' || Array.isArray(value)) { validate(); return; }
        const ctx = getContext();
        let threads;
        const getThreads = () => threads ??= foldNarrative(ctx.chat ?? []).threads;
        function appendBadges(parent, metadata, persistentAllowed = false) {
            const tags = summarizeCommandMetadata(metadata, { narrativeEnabled: true, detailed: true, persistentAllowed, getThreads });
            if (!tags.length) return;
            const badges = node('div', undefined, 'ari-meta-badges');
            badges.setAttribute('role', 'group');
            badges.setAttribute('aria-label', '指令元数据摘要');
            renderMetadataPills(badges, tags);
            parent.append(badges);
        }
        try {
            if ($('#ari-oracle-target').value === 'arc') {
                if (value.arc && typeof value.arc === 'object' && !Array.isArray(value.arc)) {
                    mountArcEditor(editor, value.arc, ctx.extensionSettings[SETTINGS_KEY].groups, formEdited, ctx);
                }
                validate();
                return;
            }
            for (const group of (value.randomGroups ?? [])) {
                if (!group || !Array.isArray(group.rules)) throw new Error('请在草稿 JSON 中修正随机指令结构。');
                const card = node('section', undefined, 'ari-transfer-card'); editor.append(card);
                card.append(node('h4', '随机指令组')); input(card, '随机组名称', group, 'name');
                for (const [ri, rule] of group.rules.entries()) {
                    if (!rule || (rule.commands && !Array.isArray(rule.commands)) || (rule.ranges && !Array.isArray(rule.ranges))) throw new Error('骰子指令结构无效。');
                    if (rule.commands === undefined) rule.commands = [];
                    if (rule.ranges === undefined) rule.ranges = [];
                    if (!Array.isArray(rule.commands) || !Array.isArray(rule.ranges)) throw new Error('命令与范围须为数组。');
                    if (rule.commands.length > 20) throw new Error('请在草稿 JSON 中修正普通骰子指令行数。');
                    const box = node('fieldset'), legend = node('legend', `骰子指令 ${ri + 1}`);
                    if (rule.drawMode === 'deck') legend.append(node('span', '牌库模式', 'ari-meta-pill ari-deck-badge'));
                    box.append(legend); card.append(box);
                    input(box, '指令名称', rule, 'name');
                    input(box, '骰型', rule, 'diceSides', {
                        choices: DICE_SIDES.map(n => [n, `d${n}`]), rerender: true,
                        write(sides) { rule.diceSides = sides; alignCommandSlots(rule); },
                    });
                    if (rule.enabled === undefined) rule.enabled = true;
                    input(box, '状态', rule, 'enabled', { choices: [[true, '启用'], [false, '暂停']] });
                    if (rule.diceSides === 100) {
                        const summary = node('p', '', 'ari-skill-note'); box.append(summary);
                        summaries.push(() => { summary.textContent = `覆盖 ${validateCommandRanges(rule.ranges).coveredCount}/100 点；空档投中无指令。`; });
                        for (const [i, row] of rule.ranges.entries()) {
                            if (!row || typeof row !== 'object') throw new Error('范围行结构无效。');
                            const line = node('div', undefined, 'ari-oracle-range'); box.append(line);
                            input(line, `范围 ${i + 1}`, row, 'range'); input(line, '指令内容', row, 'command', { area: true });
                            action(line, '删除范围', () => rule.ranges.splice(i, 1));
                            appendBadges(line, row.metadata);
                        }
                        action(box, '＋ 添加范围', () => rule.ranges.push({ range: '', command: '' }));
                    } else {
                        for (let i = 0; i < (DICE_SIDES.includes(rule.diceSides) ? rule.diceSides : 0); i++) {
                            input(box, `骰点 ${i + 1}`, rule.commands, i, { area: true,
                                write(command) { alignCommandSlots(rule); rule.commands[i] = command; },
                            });
                            appendBadges(box, rule.commandMetadata?.[i], rule.diceSides === 1);
                        }
                    }
                    action(box, '删除这套指令', () => group.rules.splice(ri, 1));
                }
                action(card, '＋ 添加骰子指令', () => group.rules.push({ name: '新指令', enabled: true, diceSides: 6, commands: [], ranges: [] }));
            }
            for (const group of (value.skillGroups ?? [])) {
                if (!group || !Array.isArray(group.skills)) throw new Error('请在草稿 JSON 中修正技能结构。');
                const card = node('section', undefined, 'ari-transfer-card'); editor.append(card); card.append(node('h4', '技能配置组'));
                input(card, '技能组名称', group, 'name');
                input(card, '统一骰型', group, 'diceSides', { choices: [10, 20, 100].map(n => [n, `d${n}`]), rerender: true });
                if (group.mode === undefined) group.mode = 'challenge';
                if (group.maxChecks === undefined) group.maxChecks = 1;
                if (group.pointLimitMode === undefined) group.pointLimitMode = 'auto';
                input(card, '判定频率', group, 'mode', { choices: [['challenge', '有明确挑战时'], ['every', '每轮判定']] });
                input(card, '每轮检定上限', group, 'maxChecks', { choices: [1, 2, 3].map(n => [n, String(n)]) });
                input(card, '预算模式', group, 'pointLimitMode', { choices: [['auto', '自动推荐'], ['custom', '自定义']], rerender: true });
                if (group.pointLimitMode === 'custom') input(card, '净预算', group, 'pointLimit', { number: true });
                const summary = node('p', '', 'ari-oracle-budget ari-skill-note'); card.append(summary);
                summaries.push(() => { summary.textContent = `单项范围 ${-group.diceSides / 5}～+${group.diceSides}；加值净和 ${group.skills.reduce((sum, s) => sum + (Number(s?.modifier) || 0), 0)}。${group.pointLimitMode === 'auto' ? `推荐预算 ${group.skills.length * Math.round(group.diceSides * 3 / 20)}` : ''}`; });
                for (const [i, skill] of group.skills.entries()) {
                    if (!skill || typeof skill !== 'object') throw new Error('技能行结构无效。');
                    const row = node('div', undefined, 'ari-oracle-range'); card.append(row);
                    input(row, `技能 ${i + 1}`, skill, 'name'); input(row, '技能加值', skill, 'modifier', { number: true });
                    action(row, '删除技能', () => group.skills.splice(i, 1));
                }
                action(card, '＋ 添加技能', () => group.skills.push({ name: '', modifier: Math.round(group.diceSides * 3 / 20) }));
            }
        } catch (error) { summaries = []; editor.replaceChildren(node('p', error.message)); }
        validate();
    }
    function refreshCaps() {
        const caps = service.capabilities();
        $('#ari-oracle-generate').disabled = service.busy || !caps.ready;
        $('#ari-oracle-cancel').disabled = !service.generating;
        $('#ari-oracle-capability').textContent = service.busy ? '神谕请求进行中，请等待完成后再生成。'
            : caps.ready ? `使用故事神谕 · ${caps.connection}` : '请先启用故事神谕并配置模型连接，可在设置页重新检测。';
    }
    function clearDraft() {
        shown = undefined; value = undefined; summaries = []; editor.replaceChildren(); $('#ari-oracle-raw').textContent = '';
        $('#ari-oracle-debug').open = false; $('#ari-oracle-json-section').open = false;
        $('#ari-oracle-request').textContent = '';
        $('#ari-oracle-notes').textContent = ''; $('#ari-oracle-validation').textContent = ''; validate();
    }
    function openDebug() {
        $('#ari-oracle-debug').open = true;
        $('#ari-oracle-json-section').open = true;
    }
    function showDraft(draft) {
        if (!draft) { clearDraft(); return; }
        shown = draft; value = draft.value;
        if (draft.error || value === undefined) openDebug();
        draft.choices = Object.fromEntries(Object.keys(choices).map(id => [id, $('#ari-oracle-' + id).checked]));
        draft.randomDestination = destination.value;
        $('#ari-oracle-raw').textContent = draft.raw;
        $('#ari-oracle-request').textContent = draft.messages.map(m => `${m.role}\n${m.content}`).join('\n\n');
        $('#ari-oracle-notes').textContent = draft.notes.join('\n');
        renderPreview();
    }
    function restore(message = '', keepInput = false) {
        owner = service.currentOwner();
        const draft = service.resume($('#ari-oracle-target').value);
        if (draft || !keepInput) {
            $('#ari-oracle-requirements').value = draft?.requirements ?? '';
            options = draft?.options ?? { ...getContext().extensionSettings[ORACLE_SETTINGS_KEY] };
            fields.fill(options);
        }
        for (const [id, initial] of Object.entries(choices)) $('#ari-oracle-' + id).checked = draft?.choices?.[id] ?? initial;
        destination.value = draft?.randomDestination ?? 'scene';
        $('#ari-oracle-debug').open = false; $('#ari-oracle-json-section').open = false;
        showDraft(draft);
        status(draft ? '已恢复当前聊天的草稿。' : message);
    }
    json.addEventListener('input', () => {
        if (!shown || !service.valid()) return;
        shown.jsonText = json.value;
        try { value = parseOracleReply(json.value); delete shown.error; }
        catch (error) { value = undefined; shown.error = error.message; openDebug(); }
        shown.value = value; renderPreview();
    });
    for (const id of Object.keys(choices)) {
        const control = $('#ari-oracle-' + id);
        control.addEventListener('change', () => {
            if (shown) (shown.choices ??= {})[id] = control.checked;
            validate();
        });
    }
    destination.addEventListener('change', () => {
        if (shown) shown.randomDestination = destination.value;
        validate();
    });
    function close(focus = true) {
        ticket++; service.cancel(); panel.hidden = true; clearDraft();
        $('.ari-tabs').hidden = false; $('#ari-transfer-toggle').disabled = false;
        for (const name of tabs) $(`#ari-${name}-panel`).hidden = $(`#ari-tab-${name}`).getAttribute('aria-selected') !== 'true';
        if (focus) (returnFocus?.isConnected ? returnFocus : $(`#ari-tab-${returnTab}`))?.focus();
    }
    function open(target, origin) {
        returnTab = origin; returnFocus = document.activeElement;
        $('#ari-oracle-target').value = target;
        service.cancel(); restore();
        $('.ari-tabs').hidden = true; $('#ari-transfer-toggle').disabled = true;
        for (const tab of tabs) $(`#ari-${tab}-panel`).hidden = true;
        panel.hidden = false; refreshCaps(); $('#ari-oracle-target').disabled = false;
        $('#ari-oracle-target').focus();
    }
    for (const name of ['random', 'skills']) $(`#ari-generate-${name}`).addEventListener('click', () => open(name, name));
    $('#ari-oracle-back').addEventListener('click', () => close());
    dialog.addEventListener('close', () => { if (!panel.hidden) close(false); });
    dialog.addEventListener('cancel', event => { if (!panel.hidden) { event.preventDefault(); close(); } });
    $('#ari-oracle-target').addEventListener('change', () => { ticket++; service.cancel(); restore('', true); refreshCaps(); });
    $('#ari-oracle-cancel').addEventListener('click', () => {
        ticket++; service.cancel(); showDraft(service.resume($('#ari-oracle-target').value)); status('已取消本次请求。');
        $('#ari-oracle-target').disabled = false; refreshCaps();
    });
    $('#ari-oracle-generate').addEventListener('click', async () => {
        const own = ++ticket;
        try {
            const target = $('#ari-oracle-target').value;
            const request = target === 'arc' ? options : { ...options, ...fields.read() };
            clearDraft(); status('正在读取剧情资料并生成…'); $('#ari-oracle-target').disabled = true;
            const pending = service.generate(target, request, $('#ari-oracle-requirements').value,
                count => status(`神谕正在生成，已接收 ${count} 字符…`));
            refreshCaps();
            const result = await pending;
            if (own !== ticket || panel.hidden) return;
            showDraft(result);
            status(result.error ? '已收到回复，请修正预览或编辑草稿 JSON。' : '生成完成，可编辑草稿后保存。');
        } catch (error) { if (own === ticket && !panel.hidden) { showDraft(service.resume($('#ari-oracle-target').value)); status(error.message, true); } }
        finally { if (own === ticket) { $('#ari-oracle-target').disabled = false; refreshCaps(); } }
    });
    for (const [id, saveOnly] of [['ari-oracle-apply', false], ['ari-oracle-save-only', true]]) $('#' + id).addEventListener('click', () => {
        try {
            const arc = $('#ari-oracle-target').value === 'arc';
            const binding = !$('#ari-oracle-destination-label').hidden;
            const applyRandom = binding || $('#ari-oracle-select-random').checked;
            const result = service.apply(value, arc ? { enableArc: $('#ari-oracle-enable-arc').checked }
                : { saveOnly, applyRandom, randomDestination: destination.value, loadSkills: $('#ari-oracle-load-skills').checked,
                    enableRandom: $('#ari-oracle-enable-random').checked, enableSkills: $('#ari-oracle-enable-skills').checked });
            onApply();
            if (arc) status(`已应用到当前聊天：${result.arc.name}。`);
            else {
                const names = [...result.randomGroups, ...result.skillGroups].map(g => g.name).join('、');
                const actions = [];
                if (!saveOnly && result.randomGroups.length && applyRandom) {
                    if (!binding) actions.push('已选用随机组');
                    else if (destination.value === 'scene') actions.push('已绑定为当前聊天的场景随机组');
                    else if (destination.value === 'long') actions.push('已绑定为当前聊天的平时随机组');
                    else actions.push('已保留当前聊天的原有绑定');
                }
                if (!saveOnly && result.skillGroups.length && $('#ari-oracle-load-skills').checked) actions.push('已载入技能表');
                status(`已保存到组库：${names}。${actions.length ? actions.join('，') + '。' : ''}`);
            }
            validate();
        } catch (error) { status(error.message, true); validate(); }
    });
    const ctx = getContext();
    if (ctx.eventTypes.CHAT_CHANGED) ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, () => {
        if (panel.hidden || owner === service.currentOwner()) return;
        ticket++; service.cancel(); restore('已切换聊天。切回原聊天并选择原生成类型，可取回草稿。');
        $('#ari-oracle-target').disabled = false; refreshCaps();
    });
    service.subscribe(refreshCaps);
    document.addEventListener('story-oracle-ready', refreshCaps);
    return { refreshCaps, openArc: () => open('arc', 'narrative') };
}
