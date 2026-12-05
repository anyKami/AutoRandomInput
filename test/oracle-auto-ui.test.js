import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DICE_SIDES, SETTINGS_KEY } from '../core.js';
import { AUTO_ORACLE_KEY, autoOracleState, isAutoDedicatedGroup } from '../oracle-auto-state.js';
import { NARRATIVE_KEY } from '../narrative.js';
import { mountAutoOracleUI } from '../oracle-auto-ui.js';

function fixture({ chat = [{}], hasMasterCallback = true } = {}) {
    globalThis.Option ??= class { constructor(text, value) { Object.assign(this, { text, value }); } };
    class Element extends EventTarget {
        children = [];
        replaceChildren(...children) { this.children = children; }
        get options() { return this.children.flatMap(child => child instanceof Element ? child.options : [child]); }
        _value = ''; checked = false; hidden = false; disabled = false; dataset = {};
        get value() { return this._value; }
        set value(value) {
            const text = String(value);
            this._value = !this.children.length || this.options.some(option => option.value === text) ? text : '';
        }
        textContent = ''; open = false;
        focus() {}
        scrollIntoView(options) { this.scrolled = options; }
        showModal() { this.open = true; }
        close() { this.open = false; }
        reportValidity() {
            const value = Number(this.value);
            return this.value !== '' && Number.isSafeInteger(value) && value >= this.min && value <= this.max;
        }
        min = 1; max = Infinity;
    }
    globalThis.document = { createElement: () => new Element() };
    const nodes = new Map();
    const node = id => { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); };
    node('rule-count').max = 10;
    node('command-count').max = 100;
    node('deck-threshold').min = 0; node('deck-threshold').max = 99;
    const dialog = new Element(); dialog.querySelector = id => node(id.replace('#ari-auto-oracle-', ''));
    const ctx = { chat, chatMetadata: {}, extensionSettings: { [SETTINGS_KEY]: { enabled: true, activeGroupId: 'manual', groups: [{ id: 'manual', name: '手写组', rules: [] }] } } };
    const calls = [];
    let ui;
    const controller = {
        state: () => autoOracleState(ctx), busy: false, pending: false,
        start(values) {
            calls.push(['start', values]);
            ctx.chatMetadata[AUTO_ORACLE_KEY] = { ...controller.state(), ...values, enabled: true };
            ui.refresh();
        },
        stop() {
            calls.push(['stop']); ctx.chatMetadata[AUTO_ORACLE_KEY].enabled = false; ui.refresh();
        },
        update(values) {
            calls.push(['update', values]); ctx.chatMetadata[AUTO_ORACLE_KEY] = { ...controller.state(), ...values }; ui.refresh();
        },
        regenerate() { calls.push(['regenerate']); },
    };
    ui = mountAutoOracleUI(dialog, () => ctx, controller, hasMasterCallback ? enabled => {
        calls.push(['master', enabled]);
        ctx.extensionSettings[SETTINGS_KEY].enabled = enabled;
    } : undefined, () => calls.push(['narrative-settings']));
    const fire = (id, type) => node(id).dispatchEvent(new Event(type, { cancelable: true }));
    const enable = () => { node('enabled').checked = true; fire('enabled', 'change'); };
    return { node, fire, enable, ctx, calls, controller, dialog, ui };
}

test('automatic form exposes the supported dice, mapping choices and numeric bounds', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dice = html.match(/id="ari-auto-oracle-dice-sides">([^<]*(?:<option[^>]*>[^<]*<\/option>)*)<\/select>/)[1];
    assert.deepEqual([...dice.matchAll(/<option value="(\d+)"/g)].map(match => Number(match[1])), DICE_SIDES);
    assert.match(dice, /value="20" selected/);
    assert.match(html, /id="ari-auto-oracle-interval"[^>]*min="1"[^>]*step="1"[^>]*required[^>]*value="1"/);
    assert.match(html, /id="ari-auto-oracle-command-count"[^>]*min="1"[^>]*max="100"[^>]*value="10"/);
    assert.match(html, /id="ari-auto-oracle-rule-count"[^>]*min="1"[^>]*max="10"[^>]*value="3"/);
    assert.match(html, /id="ari-auto-oracle-mapping">\s*<option value="first"[^>]*>[^<]*<\/option>\s*<option value="even"/);
});

test('the form is available while off and disables generation when there is no chat', () => {
    const h = fixture();
    assert.equal(h.node('form').hidden, false);
    assert.equal(h.node('enabled').checked, false);
    assert.equal(h.node('regenerate').disabled, false);
    const empty = fixture({ chat: [] });
    assert.equal(empty.node('form').hidden, true);
    assert.equal(empty.node('enabled').disabled, true);
    assert.equal(empty.node('regenerate').disabled, true);
    assert.deepEqual(empty.calls, []);
});

test('one enable action starts using the saved choice, including after disabling and opening the form again', () => {
    const h = fixture();
    h.node('prompt').value = '围绕刚才的争执'; h.fire('prompt', 'input');
    h.node('start-mode').value = 'wait'; h.fire('start-mode', 'change');
    assert.deepEqual(h.calls.map(([name]) => name), ['update', 'update']);
    h.enable();
    assert.equal(h.node('enabled').checked, true);
    assert.equal(h.calls.at(-1)[0], 'start');
    assert.equal(h.calls.at(-1)[1].startMode, 'wait');
    h.node('enabled').checked = false; h.fire('enabled', 'change');
    h.dialog.dispatchEvent(new Event('close')); h.ui.refresh(); h.enable();
    assert.deepEqual(h.calls.map(([name]) => name), ['update', 'update', 'start', 'stop', 'start']);
    assert.equal(h.calls.at(-1)[1].prompt, '围绕刚才的争执');
    h.ctx.chatMetadata = {}; h.ui.refresh();
    assert.equal(h.node('start-mode').value, 'immediate');
    assert.equal(h.node('prompt').value, '');
    assert.equal(h.node('enabled').checked, false);
});

test('invalid interval, count, rules and deck threshold prevent starting or invoking a one-off', () => {
    const h = fixture();
    h.node('interval').value = '0'; h.enable();
    assert.match(h.node('result').textContent, /间隔/);
    h.node('interval').value = '1'; h.node('dice-sides').value = '6'; h.fire('regenerate', 'click');
    assert.match(h.node('result').textContent, /骰子面数/);
    h.node('command-count').value = '4'; h.node('rule-count').value = '11'; h.enable();
    assert.match(h.node('result').textContent, /骰子数量/);
    assert.equal(h.node('rule-count').value, '3');
    assert.equal(h.node('command-count').value, '10');
    h.node('deck-threshold').value = '-1';
    h.node('trigger-mode').value = 'deck'; h.fire('trigger-mode', 'change');
    assert.match(h.node('result').textContent, /阈值/);
    assert.deepEqual(h.node('result').scrolled, { block: 'nearest' });
    assert.equal(h.node('deck-threshold').value, '0');
    assert.equal(h.node('draw-mode').value, 'dice');
    assert.equal(h.node('trigger-mode').value, 'floor');
    assert.equal(h.node('deck-options').hidden, true);
    assert.equal(h.node('floor-options').hidden, false);
    assert.equal(h.node('draw-mode').disabled, false);
    assert.deepEqual(h.calls, []);
    h.node('trigger-mode').value = 'deck'; h.fire('trigger-mode', 'change');
    assert.equal(h.node('draw-mode').value, 'deck');
    assert.equal(h.node('deck-options').hidden, false);
    assert.equal(h.node('floor-options').hidden, true);
    assert.equal(h.node('draw-mode').disabled, true);
    h.fire('regenerate', 'click');
    assert.deepEqual(h.calls.map(([name]) => name), ['update', 'update', 'regenerate']);
    assert.equal(h.calls[0][1].drawMode, 'deck');
    assert.equal(h.node('enabled').checked, false);
    h.controller.pending = true; h.ui.refresh(); assert.equal(h.node('regenerate').disabled, true);
});

test('inline master enable turns on the global switch and removes the reminder', () => {
    const h = fixture();
    h.ctx.extensionSettings[SETTINGS_KEY].enabled = false;
    h.ui.refresh();
    assert.equal(h.node('master-note').hidden, false);
    h.fire('enable-master', 'click');
    assert.deepEqual(h.calls, [['master', true]]);
    assert.equal(h.node('master-note').hidden, true);
    assert.equal(h.controller.state().enabled, false);
});

test('inline master enable tolerates a host without the optional callback', () => {
    const h = fixture({ hasMasterCallback: false });
    h.ctx.extensionSettings[SETTINGS_KEY].enabled = false;
    h.ui.refresh();
    h.fire('enable-master', 'click');
    assert.equal(h.node('master-note').hidden, false);
    assert.deepEqual(h.calls, []);
});

test('lowering die size or command count clamps dependent fields and saves once per change', () => {
    const h = fixture();
    const change = (field, value) => { h.node(field).value = value; h.fire(field, 'change'); };
    change('trigger-mode', 'deck');
    change('deck-threshold', '9');
    change('dice-sides', '6');
    assert.equal(h.calls.length, 3);
    assert.equal(h.controller.state().diceSides, 6);
    assert.equal(h.controller.state().commandCount, 6);
    assert.equal(h.controller.state().deckThreshold, 5);
    assert.equal(h.node('command-count').value, '6');
    assert.equal(h.node('deck-threshold').value, '5');
    assert.match(h.node('result').textContent, /条数.*6.*阈值.*5/);
    assert.equal(h.node('result').dataset.error, 'false');
    change('command-count', '1');
    assert.equal(h.controller.state().commandCount, 1);
    assert.equal(h.controller.state().deckThreshold, 0);
    assert.match(h.node('result').textContent, /阈值.*0/);
    assert.equal(h.node('deck-threshold').value, '0');
});

for (const mode of ['deck', 'both']) test(`floor preserves the hidden threshold until switching to ${mode}`, () => {
    const h = fixture();
    const change = (field, value) => { h.node(field).value = value; h.fire(field, 'change'); };
    change('trigger-mode', 'deck');
    change('deck-threshold', '9');
    change('trigger-mode', 'floor');
    change('dice-sides', '6');
    assert.equal(h.controller.state().commandCount, 6);
    assert.equal(h.controller.state().deckThreshold, 9);
    assert.doesNotMatch(h.node('result').textContent, /阈值/);
    change('command-count', '1');
    assert.equal(h.node('deck-threshold').value, '9');
    assert.doesNotMatch(h.node('result').textContent, /阈值/);
    const previousCalls = h.calls.length;
    change('trigger-mode', mode);
    assert.equal(h.calls.length, previousCalls + 1);
    assert.equal(h.controller.state().triggerMode, mode);
    assert.equal(h.controller.state().deckThreshold, 0);
    assert.equal(h.node('deck-threshold').disabled, false);
    assert.equal(h.node('deck-threshold').value, '0');
    assert.equal(h.node('result').dataset.error, 'false');
    assert.match(h.node('result').textContent, /阈值.*0/);
});

test('a rejected form update restores saved group selections as well as numeric controls', () => {
    const h = fixture();
    h.node('placement').value = 'replace'; h.fire('placement', 'change');
    h.controller.update = () => { throw new Error('保存校验失败'); };
    h.node('replace-target').value = 'manual';
    h.fire('replace-target', 'change');
    assert.equal(h.node('replace-target').value, '');
    assert.equal(h.controller.state().replaceTargetId, null);
    assert.equal(h.node('result').textContent, '保存校验失败');
    assert.deepEqual(h.node('result').scrolled, { block: 'nearest' });
});

test('replacement and append destinations are explicit, chat-local form choices', () => {
    const h = fixture();
    assert.equal(h.node('placement').value, 'dedicated');
    assert.equal(h.node('replace-choice').hidden, true);
    assert.equal(h.node('append-choice').hidden, true);
    h.node('placement').value = 'replace'; h.fire('placement', 'change');
    assert.equal(h.node('replace-choice').hidden, false);
    assert.equal(h.node('regenerate').disabled, true);
    assert.deepEqual(h.calls, [], 'choosing replacement alone cannot retarget a running automatic job');
    h.node('replace-target').value = 'manual'; h.fire('replace-target', 'change');
    assert.match(h.node('append-note').textContent, /其他引用此组/);
    assert.equal(h.calls.at(-1)[1].replaceTargetId, 'manual');
    assert.equal(h.node('regenerate').disabled, false);
    h.node('placement').value = 'append'; h.fire('placement', 'change');
    assert.equal(h.node('append-choice').hidden, false);
    assert.equal(h.node('replace-choice').hidden, true);
    h.node('append-target').value = 'manual'; h.fire('append-target', 'change');
    assert.equal(h.calls.at(-1)[1].appendTargetId, 'manual');
    assert.equal(h.calls.at(-1)[1].appendMode, true);
    assert.equal(h.calls.at(-1)[1].replaceTargetId, null);
    h.node('placement').value = 'dedicated'; h.fire('placement', 'change');
    assert.equal(h.calls.at(-1)[1].appendMode, false);
    assert.equal(h.calls.at(-1)[1].appendTargetId, null);
    assert.equal(h.calls.at(-1)[1].replaceTargetId, null);
    h.ctx.chatMetadata = {}; h.ui.refresh();
    assert.equal(h.node('replace-target').value, '');
    assert.equal(h.node('append-target').value, '');
});

test('both target selectors keep leading choices, ordered categories, missing targets and selected values', () => {
    const h = fixture();
    const groups = h.ctx.extensionSettings[SETTINGS_KEY].groups;
    const replace = h.node('replace-target'), append = h.node('append-target');
    assert.deepEqual(replace.options.map(option => option.value), ['', 'manual']);
    assert.equal(replace.children.length, 2);
    const tagged = { id: 'tagged', name: '改名后的群组', autoGenerated: true };
    groups.push(tagged, { id: 'hand', name: '手写二' }, { id: 'legacy', name: '神谕自动 · 历史' },
        { id: 'owned', name: '聊天专属' });
    h.ctx.chatMetadata[AUTO_ORACLE_KEY] = { ownedGroupId: 'owned', replaceTargetId: 'tagged', appendTargetId: 'gone' };
    h.ui.refresh();
    for (const select of [replace, append]) {
        assert.equal(select.children[0].value, '');
        assert.deepEqual(select.children.slice(1, 3).map(section => section.label), ['手动配置组', '聊天自动专用组']);
        assert.deepEqual(select.children[1].options.map(option => option.value), ['manual', 'hand']);
        assert.deepEqual(select.children[2].options.map(option => option.value), ['tagged', 'legacy', 'owned']);
    }
    assert.equal(replace.value, 'tagged');
    assert.equal(append.value, 'gone');
    assert.equal(append.children.at(-1).text, '原目标已删除，请重新选择');
    tagged.autoGenerated = false;
    delete h.ctx.chatMetadata[AUTO_ORACLE_KEY].ownedGroupId;
    h.ui.refresh();
    assert.deepEqual(replace.children[1].options.map(option => option.value), ['manual', 'tagged', 'hand', 'owned']);
    groups.splice(0, groups.length, { id: 'legacy', name: '神谕自动 · 历史' });
    h.ui.refresh();
    assert.deepEqual(replace.children.map(option => option.value), ['', 'legacy', 'tagged']);
});

test('legacy group IDs distinguish the dedicated group from externally targeted handwritten groups', () => {
    const group = { id: 'target', name: '海港' };
    const ctx = { chatMetadata: { [AUTO_ORACLE_KEY]: { groupId: group.id } } };
    assert.equal(isAutoDedicatedGroup(group, ctx), true);
    for (const field of ['replaceTargetId', 'appliedReplacementId', 'appendTargetId', 'appendGroupId']) {
        ctx.chatMetadata[AUTO_ORACLE_KEY] = { groupId: group.id, [field]: group.id };
        assert.equal(isAutoDedicatedGroup(group, ctx), false);
    }
    ctx.chatMetadata[AUTO_ORACLE_KEY] = { groupId: group.id };
    ctx.chatMetadata[NARRATIVE_KEY] = { sceneGroupId: group.id };
    assert.equal(isAutoDedicatedGroup(group, ctx), false);
    ctx.chatMetadata[AUTO_ORACLE_KEY].ownedGroupId = group.id;
    assert.equal(isAutoDedicatedGroup(group, ctx), true);
    assert.equal(isAutoDedicatedGroup(null), false);
});

test('deck mapping is fixed for both explicit deck draws and automatic replenishment', () => {
    const h = fixture();
    const change = (id, value) => { h.node(id).value = value; h.fire(id, 'change'); };
    change('mapping', 'even');
    change('draw-mode', 'deck');
    assert.equal(h.node('mapping').disabled, true);
    assert.equal(h.node('mapping-choice').hidden, true);
    assert.equal(h.node('mapping-note').hidden, false);
    assert.equal(h.calls.at(-1)[1].mapping, 'prefix');
    change('draw-mode', 'dice');
    assert.equal(h.node('mapping-choice').hidden, false);
    assert.equal(h.node('mapping-note').hidden, true);
    assert.equal(h.node('mapping').disabled, false);
    assert.equal(h.calls.at(-1)[1].mapping, 'even');
    change('trigger-mode', 'both');
    assert.equal(h.node('mapping').disabled, true);
    assert.equal(h.calls.at(-1)[1].mapping, 'prefix');
});

test('restored auto destinations use the saved append or replacement position', () => {
    const h = fixture();
    for (const [saved, expected, target] of [
        [{ appendMode: true, appendTargetId: 'manual', replaceTargetId: 'gone' }, 'append', 'manual'],
        [{ appendMode: true }, 'append', ''],
        [{ replaceTargetId: 'gone' }, 'replace', 'gone'],
    ]) {
        h.ctx.chatMetadata = { [AUTO_ORACLE_KEY]: saved };
        h.ui.refresh();
        assert.equal(h.node('placement').value, expected);
        assert.equal(h.node(expected + '-target').value, target);
        assert.equal(h.node(expected + '-choice').hidden, false);
    }
});

test('scene-change reminder names missing prerequisites, updates when configured, and opens narrative settings', () => {
    const h = fixture();
    assert.equal(h.node('scene-warning').hidden, true);
    h.node('scene').checked = true; h.fire('scene', 'change');
    assert.equal(h.node('scene-warning').hidden, false);
    assert.match(h.node('scene-requirements').textContent, /开启剧情增强并填写 MVU 场景变量路径/);
    h.fire('open-narrative', 'click');
    assert.deepEqual(h.calls.at(-1), ['narrative-settings']);
    h.ctx.chatMetadata[NARRATIVE_KEY] = { enabled: true, scenePath: '  ' };
    h.ui.refresh();
    assert.match(h.node('scene-requirements').textContent, /填写 MVU 场景变量路径/);
    assert.doesNotMatch(h.node('scene-requirements').textContent, /开启剧情增强/);
    h.ctx.chatMetadata[NARRATIVE_KEY].scenePath = '城镇.地点'; h.ui.refresh();
    assert.equal(h.node('scene-warning').hidden, true);
    h.ctx.chatMetadata[NARRATIVE_KEY].enabled = false; h.ui.refresh();
    assert.match(h.node('scene-requirements').textContent, /开启剧情增强/);
    assert.doesNotMatch(h.node('scene-requirements').textContent, /填写/);
    h.node('scene').checked = false; h.fire('scene', 'change');
    assert.equal(h.node('scene-warning').hidden, true);
});

test('a refreshed group list cannot silently confirm a former replacement while picking a new one', () => {
    const h = fixture();
    h.ctx.chatMetadata = { [AUTO_ORACLE_KEY]: { appendMode: true, appendTargetId: 'manual', replaceTargetId: 'manual' } };
    h.ui.refresh();
    h.node('placement').value = 'replace'; h.fire('placement', 'change');
    h.ctx.extensionSettings[SETTINGS_KEY].groups.push({ id: 'new', name: '新组' });
    h.ui.refresh();
    assert.equal(h.node('replace-target').value, '');
    assert.equal(h.node('regenerate').disabled, true);
    h.node('prompt').value = '保留修改'; h.fire('prompt', 'input');
    assert.equal(h.controller.state().appendMode, true);
    h.node('replace-target').value = 'new'; h.fire('replace-target', 'change');
    assert.equal(h.controller.state().appendMode, false);
    assert.equal(h.controller.state().replaceTargetId, 'new');
    assert.equal(h.controller.state().appendTargetId, null);
});
