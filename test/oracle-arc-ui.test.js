import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { normalizeSettings, SETTINGS_KEY } from '../core.js';
import { NARRATIVE_KEY } from '../narrative.js';
import { SKILL_SETTINGS_KEY } from '../skills.js';
import { createOracleService } from '../oracle-service.js';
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
    return {ctx, $, handlers, ui, nodes};
}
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
test('repair an unparseable reply in place, preserving half-typed JSON and allowing removal from a long arc', async t => {
    const {ctx, $, handlers, ui, nodes} = setup(t);
    const editor = $('oracle-preview');
    ui.openArc(); nodes.get('#oracle-test-mode').value = 'broken'; $('oracle-generate').click();
    await new Promise(setImmediate);
    const json = $('oracle-json');
    assert.equal(json.value, '{invalid JSON');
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
