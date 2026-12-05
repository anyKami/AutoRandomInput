import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeSettings, SETTINGS_KEY } from '../core.js';
import { NARRATIVE_KEY } from '../narrative.js';
import { SKILL_SETTINGS_KEY } from '../skills.js';
import { createOracleService } from '../oracle-service.js';
import { mountOracleSettings } from '../oracle-forms.js';
import { ORACLE_SETTINGS_KEY } from '../oracle-config.js';
import { mountOracleUI } from '../oracle-ui.js';
import { installOracleFixture } from './oracle-preview.js';

function setup(t) {
    class Element extends EventTarget {
        children = []; dataset = {}; attrs = {};
        append(...children) { this.children.push(...children); }
        replaceChildren(...children) { this.children = children; }
        setAttribute(key, value) { this.attrs[key] = value; }
        getAttribute(key) { return this.attrs[key]; }
        focus() { document.activeElement = this; }
        checkValidity() { return true; }
        find(matches) {
            if (matches(this)) return this;
            for (const child of this.children) { const result = child.find?.(matches); if (result) return result; }
        }
        querySelector(selector) { return this.find(node => node.dataset.field === selector.match(/data-field="([^"]+)"/)?.[1]); }
        click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    }
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const nodes = new Map([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => ['#' + id, new Element()]));
    for (const selector of ['.ari-tabs', '#oracle-test-mode']) nodes.set(selector, new Element());
    nodes.get('#oracle-test-mode').value = 'no-mvu';
    const $ = id => nodes.get('#ari-' + id);
    const dialog = new Element(); dialog.querySelector = key => nodes.get(key);
    globalThis.document = Object.assign(new EventTarget(), { createElement: () => new Element(),
        querySelector: key => nodes.get(key), getElementById: id => nodes.get('#' + id) });
    globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
    t.after(() => { for (const name of ['Option', 'document', 'Mvu', 'StoryOracleAPI']) delete globalThis[name]; });
    const handlers = {};
    const ctx = { chatId: 'test', chat: [{ mes: '调阅档案。' }], chatMetadata: {},
        eventTypes: {CHAT_CHANGED:'chat', MESSAGE_SWIPED:'swipe', MESSAGE_RECEIVED:'reply'},
        eventSource: {on: (event, callback) => {handlers[event] = callback;}},
        saveSettingsDebounced() {}, extensionSettings: { [SETTINGS_KEY]: normalizeSettings(), auto_random_input_skill_groups: { groups: [] } } };
    installOracleFixture(ctx);
    const skills = { resetSheet() {}, view: () => ({ ready: false }) };
    const ui = mountOracleUI(dialog, () => ctx, createOracleService(() => ctx, skills), skills, () => {});
    return {ctx, $, handlers, ui, nodes, dialog};
}
test('advanced default fields follow source and budget controls and preserve disabled values', t => {
    const { $, ctx, dialog } = setup(t);
    ctx.extensionSettings[ORACLE_SETTINGS_KEY] = { pointLimit: 78, transcriptCount: 5, worldInfoLimit: 6500 };
    mountOracleSettings(dialog, () => ctx, { capabilities: () => ({ ready: true }) });
    const basic = $('oracle-basic-fields'), advanced = $('oracle-advanced-fields');
    const get = (section, key) => section.find(node => node.dataset.field === key);
    for (const key of ['transcriptCount', 'transcriptLimit', 'worldInfoLimit', 'cardLimit', 'maxTokens', 'timeoutSeconds']) assert.ok(get(advanced, key), key);
    const change = key => {
        get(basic, key).dispatchEvent(new Event('change'));
        $('oracle-settings').dispatchEvent(new Event('change'));
    };
    get(basic, 'includeTranscript').checked = false; change('includeTranscript');
    assert.equal(get(advanced, 'transcriptCount').disabled, true);
    assert.equal(get(advanced, 'transcriptLimit').disabled, true);
    get(basic, 'worldInfo').value = 'off'; change('worldInfo');
    assert.equal(get(advanced, 'worldInfoLimit').disabled, true);
    assert.equal(get(basic, 'pointLimit').disabled, true);
    get(basic, 'budgetMode').value = 'custom'; change('budgetMode');
    assert.equal(get(basic, 'pointLimit').disabled, false);
    assert.equal(get(basic, 'pointLimit').value, '78');
    get(basic, 'includeTranscript').checked = true; change('includeTranscript');
    assert.equal(get(advanced, 'transcriptLimit').disabled, false);
    assert.equal(ctx.extensionSettings[ORACLE_SETTINGS_KEY].transcriptCount, 5);
    assert.equal(ctx.extensionSettings[ORACLE_SETTINGS_KEY].worldInfoLimit, 6500);
    get(basic, 'worldInfo').value = 'char'; change('worldInfo');
    assert.equal(get(advanced, 'worldInfoLimit').disabled, false);
});

for (const enable of [false, true]) test(`arc preview edits, validates, and applies to the current chat (enable: ${enable})`, async t => {
    const {ctx, $, handlers, ui} = setup(t);
    $('tab-narrative').setAttribute('aria-selected', 'true');
    assert.equal(typeof ui.openArc, 'function');
    ui.openArc();
    assert.equal($('oracle-target').value, 'arc');
    for (const id of ['random', 'skills', 'narrative', 'settings']) assert.equal($(id + '-panel').hidden, true);
    assert.equal($('oracle-save-only').hidden, true);
    assert.equal($('oracle-enable-arc-label').hidden, false);
    $('oracle-generate').click();
    await new Promise(setImmediate);
    assert.equal($('oracle-apply').disabled, false, $('oracle-status').textContent);
    const editor = $('oracle-preview');
    const field = label => editor.find(node => node.attrs['aria-label'] === label);
    const edit = (label, value) => { const control = field(label); control.value = value; control.dispatchEvent(new Event('input')); };
    edit('弧线名称', '蓝签的去向');
    edit('导演基调', '');
    assert.equal($('oracle-apply').disabled, true);
    assert.match($('oracle-validation').textContent, /导演基调/);
    $('oracle-apply').click();
    assert.equal(ctx.chatMetadata[NARRATIVE_KEY], undefined);
    edit('导演基调', '从模糊的签名里发现线索。');
    edit('建议轮数', '7');
    ctx.chat[0].swipe_id = 1; handlers.swipe?.();
    ctx.chat.push({mes:'角色给了新线索。'}); handlers.reply?.();
    assert.equal($('oracle-apply').disabled, false);
    ctx.chatId = 'other'; handlers.chat();
    assert.equal($('oracle-apply').disabled, true);
    ctx.chatId = 'test'; handlers.chat();
    assert.equal(field('弧线名称').value, '蓝签的去向');
    const add = editor.find(node => node.textContent === '＋ 添加幕次');
    add.click();
    assert.equal($('oracle-apply').disabled, true);
    const removeButtons = editor.children.flatMap(child => child.children ?? []).filter(node => node.textContent === '删除此幕');
    removeButtons.at(-1).click();
    $('oracle-enable-arc').checked = enable;
    $('oracle-apply').click();
    const saved = ctx.chatMetadata[NARRATIVE_KEY];
    assert.equal(saved.arc.name, '蓝签的去向');
    assert.equal(saved.arc.beats[0].tone, '从模糊的签名里发现线索。');
    assert.equal(saved.arc.beats[0].suggestedTurns, 7);
    assert.equal(saved.enabled, enable);
    assert.equal(saved.arcEnabled, enable);
    assert.match($('oracle-status').textContent, /蓝签的去向/);
    $('oracle-back').click();
    assert.equal($('oracle-panel').hidden, true);
    assert.equal($('narrative-panel').hidden, false);
});
for (const version of [1, 2]) test(`random preview resizes command and metadata slots before editing the last face (v${version})`, async t => {
    const { $ } = setup(t);
    $('generate-random').click();
    $('oracle-generate').click();
    await new Promise(setImmediate);
    const json = $('oracle-json');
    const draft = JSON.parse(json.value);
    draft.formatVersion = version;
    const metadata = { topic: 'clue' };
    Object.assign(draft.randomGroups[0].rules[0], { diceSides: 6, commands: ['首项'], commandMetadata: [metadata] });
    json.value = JSON.stringify(draft);
    json.dispatchEvent(new Event('input'));
    const field = label => $('oracle-preview').find(node => node.children[0]?.textContent === label).children[1];
    const edit = (label, value, type) => {
        const control = field(label);
        control.value = value;
        control.dispatchEvent(new Event(type));
    };
    const rule = () => JSON.parse(json.value).randomGroups[0].rules[0];
    edit('骰点 6', '第六项', 'input');
    assert.deepEqual(rule().commands, ['首项', '', '', '', '', '第六项']);
    edit('骰型', '10', 'change');
    assert.deepEqual(rule().commands, ['首项', '', '', '', '', '第六项', '', '', '', '']);
    assert.deepEqual(rule().commandMetadata, [metadata, ...Array(9).fill(null)]);
    edit('骰点 10', '末项', 'input');
    assert.deepEqual(rule().commands, ['首项', '', '', '', '', '第六项', '', '', '', '末项']);
    json.dispatchEvent(new Event('input'));
    assert.equal($('oracle-apply').disabled, false, $('oracle-validation').textContent);
    edit('骰型', '100', 'change');
    assert.equal(rule().commands.length, 10);
    assert.equal($('oracle-apply').disabled, false, $('oracle-validation').textContent);
    edit('骰型', '2', 'change');
    assert.deepEqual(rule().commands, ['首项', '']);
    assert.deepEqual(rule().commandMetadata, [metadata, null]);
});
test('arc preview repairs conflicting topic arrays in place and uses the chat-owned group', async t => {
    const {ctx, $, ui} = setup(t);
    const groups = ctx.extensionSettings[SETTINGS_KEY].groups;
    groups.push({ id: 'owned', name: '改名后的自动组', rules: [] });
    ctx.chatMetadata.auto_random_input_auto_oracle = { ownedGroupId: 'owned' };
    ui.openArc();
    $('oracle-generate').click();
    await new Promise(setImmediate);
    const json = $('oracle-json');
    const value = JSON.parse(json.value);
    const source = value.arc.beats[0];
    Object.assign(source, { preferTopics: ['clue', 'daily', 'clue'], reduceTopics: ['clue'], sceneGroupId: 'owned' });
    json.value = JSON.stringify(value);
    json.dispatchEvent(new Event('input'));
    const preview = $('oracle-preview');
    const scene = preview.find(node => node.attrs['aria-label'] === '本幕场景组');
    assert.deepEqual(scene.children.slice(1).map(group => group.label), ['手动配置组', '聊天自动专用组']);
    assert.equal(scene.value, 'owned');
    const clue = preview.find(node => node.dataset.topic === 'clue');
    assert.equal(clue.dataset.state, 'prefer');
    assert.equal($('oracle-apply').disabled, true);
    clue.focus();
    clue.click();
    let beat = JSON.parse(json.value).arc.beats[0];
    assert.equal(document.activeElement, clue);
    assert.equal(preview.find(node => node.dataset.topic === 'clue'), clue);
    assert.equal(clue.dataset.state, 'reduce');
    assert.deepEqual(beat.preferTopics, ['daily']);
    assert.deepEqual(beat.reduceTopics, ['clue']);
    assert.equal($('oracle-apply').disabled, false);

    Object.assign(source, { preferTopics: null, reduceTopics: 'malformed' });
    json.value = JSON.stringify(value);
    json.dispatchEvent(new Event('input'));
    const freshClue = preview.find(node => node.dataset.topic === 'clue');
    assert.equal(freshClue.dataset.state, 'neutral');
    freshClue.click();
    beat = JSON.parse(json.value).arc.beats[0];
    assert.deepEqual(beat.preferTopics, ['clue']);
    assert.deepEqual(beat.reduceTopics, []);
    assert.equal($('oracle-apply').disabled, false);
});

test('random draft JSON refreshes deck, face and range badges and keeps malformed metadata editable', async t => {
    const { $ } = setup(t);
    $('generate-random').click();
    $('oracle-generate').click();
    await new Promise(setImmediate);
    const json = $('oracle-json'), preview = $('oracle-preview');
    const draft = JSON.parse(json.value);
    draft.formatVersion = 2;
    const group = draft.randomGroups[0];
    const metadata = { topic: 'clue', once: true, persistent: true, conditions: [{ type: 'skill', outcome: 'critical_failure', skillName: '潜行' }] };
    group.rules = [
        { name: '常驻', diceSides: 1, commands: ['线索'], commandMetadata: [metadata] },
        { name: '普通', diceSides: 20, commands: [''], commandMetadata: [null, { topic: 'daily', persistent: true }] },
        { name: '范围', diceSides: 100, drawMode: 'deck', ranges: [{ range: '1-8', command: '调查', metadata: {
            effect: 'detail', persistent: true, conditions: [{ type: 'stat', path: 'stat_data.场景.警戒度', op: 'eq', value: 1 }],
        } }] },
    ];
    const redraw = () => { json.value = JSON.stringify(draft); json.dispatchEvent(new Event('input')); };
    const box = i => preview.children[0].children.find(node => node.children[0]?.textContent === '骰子指令 ' + i);
    const afterFace = (rule, face) => {
        const index = rule.children.findIndex(node => node.children[0]?.textContent === '骰点 ' + face);
        assert.notEqual(index, -1);
        return rule.children[index + 1];
    };
    const pills = node => {
        assert.equal(node.className, 'ari-meta-badges');
        assert.equal(node.attrs['aria-label'], '指令元数据摘要');
        return node.children.map(pill => [pill.attrs['data-kind'], pill.textContent]);
    };
    redraw();
    assert.deepEqual(pills(afterFace(box(1), 1)), [['topic', '线索'], ['once', '一次性'], ['persistent', '每轮必发'], ['condition', '技能：潜行·大失败']]);
    assert.notEqual(afterFace(box(2), 1).className, 'ari-meta-badges');
    assert.deepEqual(pills(afterFace(box(2), 2)), [['topic', '日常']]);
    assert.equal(box(3).children[0].children[0].textContent, '牌库模式');
    const range = () => box(3).find(node => node.className === 'ari-oracle-range');
    assert.deepEqual(pills(range().children.at(-1)), [['effect', '渲染氛围'], ['condition', 'MVU：警戒度']]);
    metadata.topic = 'callback';
    metadata.conditions = [null, 'invalid', { type: 'skill', outcome: { toString: null } }];
    group.rules[1].commandMetadata = 'unfinished';
    group.rules[2].drawMode = 'random';
    group.rules[2].ranges[0].metadata = { topic: { toString: null }, conditions: { type: 'thread' } };
    redraw();
    assert.deepEqual(pills(afterFace(box(1), 1)), [['topic', '旧事回访'], ['once', '一次性'], ['persistent', '每轮必发'], ['condition', '技能条件']]);
    assert.notEqual(afterFace(box(2), 2).className, 'ari-meta-badges');
    assert.equal(range().find(node => node.className === 'ari-meta-badges'), undefined);
    assert.equal(box(3).children[0].children.length, 0);
});

test('generation suggestions are scoped by type, and enhanced random groups default to binding the current scene', async t => {
    const { $, ctx } = setup(t);
    ctx.chatMetadata[NARRATIVE_KEY] = { enabled: true, sceneRevision: 'here' };
    $('generate-random').click();
    for (const [target, random, skills] of [['random', true, false], ['skills', false, true], ['both', true, true], ['arc', false, false], ['random', true, false]]) {
        $('oracle-target').value = target; $('oracle-target').dispatchEvent(new Event('change'));
        const visible = $('oracle-constraints').children.filter(label => !label.hidden).map(label => label.children[1].dataset.field);
        assert.deepEqual(visible, [...(random ? ['randomDice', 'ruleCount'] : []), ...(skills ? ['skillDice', 'skillCount', 'budgetMode', 'pointLimit', 'skillMode', 'maxChecks'] : [])]);
        assert.equal($('oracle-constraint-section').hidden, target === 'arc');
        assert.equal($('oracle-destination-label').hidden, !random);
    }
    assert.equal($('oracle-destination').value, 'scene');
    $('oracle-generate').click(); await new Promise(setImmediate);
    assert.equal($('oracle-debug').open, false);
    const json = $('oracle-json');
    const valid = json.value;
    json.value = '{}'; json.dispatchEvent(new Event('input'));
    assert.equal($('oracle-apply').disabled, true);
    assert.equal($('oracle-debug').open, false);
    json.value = '{'; json.dispatchEvent(new Event('input'));
    assert.equal($('oracle-debug').open, true);
    assert.equal($('oracle-json-section').open, true);
    json.value = valid; json.dispatchEvent(new Event('input'));
    $('oracle-apply').click();
    assert.equal(ctx.chatMetadata[NARRATIVE_KEY].sceneGroupRevision, 'here');
    assert.match($('oracle-status').textContent, /绑定为当前聊天的场景随机组/);
});

test('an incomplete visual skill row stays in the form, but a structurally invalid oracle reply opens JSON', async t => {
    const { $, nodes } = setup(t);
    $('generate-skills').click();
    $('oracle-generate').click(); await new Promise(setImmediate);
    $('oracle-preview').find(node => node.textContent === '＋ 添加技能').click();
    assert.equal($('oracle-apply').disabled, true);
    assert.equal($('oracle-debug').open, false);
    assert.equal($('oracle-json-section').open, false);
    $('oracle-back').click(); $('generate-random').click();
    nodes.get('#oracle-test-mode').value = 'overlap';
    $('oracle-generate').click(); await new Promise(setImmediate);
    assert.equal($('oracle-apply').disabled, true);
    assert.equal($('oracle-debug').open, true);
    assert.equal($('oracle-json-section').open, true);
});

test('repair an unparseable reply in place, preserving half-typed JSON and allowing removal from a long arc', async t => {
    const {ctx, $, handlers, ui, nodes} = setup(t);
    const editor = $('oracle-preview');
    ui.openArc(); nodes.get('#oracle-test-mode').value = 'broken'; $('oracle-generate').click();
    await new Promise(setImmediate);
    const json = $('oracle-json');
    assert.equal(json.value, '{invalid JSON');
    assert.equal($('oracle-debug').open, true);
    assert.equal($('oracle-json-section').open, true);
    json.value = '{'; json.dispatchEvent(new Event('input'));
    ctx.chatId = 'other'; handlers.chat(); ctx.chatId = 'test'; handlers.chat();
    assert.equal(json.value, '{'); assert.equal($('oracle-apply').disabled, true);
    const longArc = (await import('../story-arc.js')).createArcFromTemplate('mystery');
    while (longArc.beats.length < 10) longArc.beats.push({...longArc.beats[0], id:'extra-' + longArc.beats.length});
    json.value = JSON.stringify({format:'auto-random-input-arc',formatVersion:1,arc:longArc});
    json.dispatchEvent(new Event('input'));
    editor.find(node => node.textContent === '删除此幕').click();
    $('oracle-apply').click(); assert.equal(ctx.chatMetadata[NARRATIVE_KEY].arc.beats.length, 9);
});
for (const selectRandom of [false, true]) test(`mixed preview applies only the checked group, restores choices and documents the result (${selectRandom})`, async t => {
    const {ctx, $, handlers} = setup(t);
    const oldActive = ctx.extensionSettings[SETTINGS_KEY].activeGroupId;
    $('generate-skills').click();
    const target = $('oracle-target'); target.value = 'both'; target.dispatchEvent(new Event('change'));
    $('oracle-generate').click(); await new Promise(setImmediate);
    assert.equal($('oracle-apply').disabled, false, $('oracle-status').textContent);
    for (const [id, enabled] of [['select-random', selectRandom], ['load-skills', !selectRandom], ['enable-skills', !selectRandom], ['enable-random', selectRandom]]) {
        const control = $('oracle-' + id); control.checked = enabled; control.dispatchEvent(new Event('change'));
    }
    ctx.chatId = 'other'; handlers.chat(); ctx.chatId = 'test'; handlers.chat();
    assert.equal($('oracle-select-random').checked, selectRandom);
    assert.equal($('oracle-load-skills').checked, !selectRandom);
    $('oracle-apply').click();
    assert.equal(ctx.extensionSettings[SETTINGS_KEY].activeGroupId === oldActive, !selectRandom);
    assert.equal(ctx.extensionSettings[SETTINGS_KEY].enabled, selectRandom);
    assert.equal(!!ctx.chatMetadata[SKILL_SETTINGS_KEY]?.enabled, !selectRandom);
    assert.equal(ctx.extensionSettings.auto_random_input_skill_groups.groups.length, 1);
    assert.match($('oracle-status').textContent, selectRandom ? /选用随机组/ : /载入技能表/);
});
