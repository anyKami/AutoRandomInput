import assert from 'node:assert/strict';
import test from 'node:test';
import { mountSkillUI } from '../skill-ui.js';
import { SETTINGS_KEY } from '../core.js';
import { SKILL_GROUPS_KEY, createSkillGroup } from '../skill-groups.js';
import { normalizeSkillSettings, SKILL_SETTINGS_KEY } from '../skills.js';

function skillFixture(t) {
    class Element extends EventTarget {
        dataset = {};
        children = [];
        replaceChildren(...nodes) { this.children = nodes; }
        append(...nodes) { this.children.push(...nodes); }
        querySelectorAll() { return []; }
        setAttribute(name, value) { this[name] = value; }
        focus() {}
        reportValidity() { return true; }
    }
    globalThis.document = { createElement: () => new Element() };
    globalThis.Option = class {};
    t.after(() => { delete globalThis.document; delete globalThis.Option; });
    const nodes = new Map();
    const node = id => {
        if (!nodes.has(id)) nodes.set(id, new Element());
        return nodes.get(id);
    };
    const extra = name => ({ [SETTINGS_KEY]: { skills: { issues: [name] },
        passiveSkill: { name, passed: true, sides: 20, result: 14, modifier: 2, total: 16, dc: 13 } } });
    const current = { is_user: true, swipe_id: 1, extra: extra('过期副本'),
        swipe_info: [{ extra: extra('原回复') }, { extra: extra('选中回复') }, { extra: {} }] };
    const ctx = { chat: [{ is_user: true, extra: extra('上一轮') }, current], chatMetadata: {}, saveSettingsDebounced() {},
        extensionSettings: { [SKILL_GROUPS_KEY]: { groups: [] } } };
    const ui = mountSkillUI({ querySelector: node, querySelectorAll: () => [] }, () => ctx, {
        settings: () => normalizeSkillSettings(ctx.chatMetadata[SKILL_SETTINGS_KEY]), resetSheet() {}, view: () => ({ selection: { issues: [], checks: [] } }),
        recent: () => ({ issues: [], reports: [] }), statistics: () => [],
    });
    return { node, ui, current, ctx };
}

test('collapsed passive-check status follows the switch and chance in the current chat', t => {
    const { node } = skillFixture(t);
    const status = node('#ari-passive-summary-status');
    const enabled = node('#ari-passive-enabled'), chance = node('#ari-passive-chance');
    enabled.type = 'checkbox'; chance.type = 'number';
    assert.equal(status.textContent, '已关闭');
    enabled.checked = true;
    enabled.dispatchEvent(new Event('change'));
    chance.valueAsNumber = 65;
    chance.dispatchEvent(new Event('change'));
    assert.equal(status.textContent, '已开启 · 65%');
    assert.equal(status.dataset.enabled, 'true');
    enabled.checked = false;
    enabled.dispatchEvent(new Event('change'));
    assert.equal(status.textContent, '已关闭');
    assert.equal(status.dataset.enabled, 'false');
});

test('skill notes and passive results follow the selected user swipe including an empty one', t => {
    const { node, ui, current } = skillFixture(t);
    for (const [swipe, name] of [[1, '选中回复'], [2, '上一轮'], [0, '原回复']]) {
        current.swipe_id = swipe;
        ui.refresh();
        assert.equal(node('#ari-skill-last-note').textContent, name);
        assert.equal(node('#ari-passive-result').children[0].children[0].textContent, name + ' · 通过');
    }
});

test('only active check controls follow the active switch', t => {
    const { node } = skillFixture(t);
    for (const enabled of [false, true, false]) {
        const toggle = node('#ari-skills-enabled');
        toggle.checked = enabled;
        toggle.dispatchEvent(new Event('change'));
        assert.equal(node('#ari-skills-mode').disabled, !enabled);
        assert.equal(node('#ari-skills-max').disabled, !enabled);
        assert.ok(!node('#ari-skills-difficulty').disabled);
    }
});

test('dirty group switches can be cancelled or saved before loading', t => {
    const { node, ctx, ui } = skillFixture(t);
    const groups = ctx.extensionSettings[SKILL_GROUPS_KEY].groups;
    const a = createSkillGroup('甲'), b = createSkillGroup('乙');
    groups.push(a, b);
    const config = ctx.chatMetadata[SKILL_SETTINGS_KEY];
    config.groupId = a.id;
    config.skills.push({ id: 'scout', name: '侦察', modifier: 2 });
    config.difficulty = 'hard';
    ui.refresh();
    const select = node('#ari-skill-group');
    const ask = () => { select.value = b.id; select.dispatchEvent(new Event('change')); };
    ask();
    assert.equal(node('#ari-skill-switch-confirm').hidden, false);
    assert.equal(config.groupId, a.id);
    node('#ari-skill-switch-cancel').dispatchEvent(new Event('click'));
    assert.equal(select.value, a.id);
    assert.equal(config.difficulty, 'hard');
    ask();
    node('#ari-skill-switch-save').dispatchEvent(new Event('click'));
    assert.equal(a.difficulty, 'hard');
    assert.equal(ctx.chatMetadata[SKILL_SETTINGS_KEY].groupId, b.id);
    assert.equal(node('#ari-skill-switch-confirm').hidden, true);
});

test('saving or restoring the original sheet cancels a pending switch', t => {
    const { node, ctx, ui } = skillFixture(t);
    const config = ctx.chatMetadata[SKILL_SETTINGS_KEY];
    config.skills.push({ id: 'scout', name: '侦察', modifier: 2 });
    const a = createSkillGroup('甲', config), b = createSkillGroup('乙');
    ctx.extensionSettings[SKILL_GROUPS_KEY].groups.push(a, b);
    config.groupId = a.id;
    const select = node('#ari-skill-group'), banner = node('#ari-skill-switch-confirm');
    const ask = () => {
        select.value = b.id; select.dispatchEvent(new Event('change'));
        assert.equal(banner.hidden, false);
    };
    config.difficulty = 'hard'; ask();
    node('#ari-save-skill-group').dispatchEvent(new Event('click'));
    assert.equal(a.difficulty, 'hard');
    assert.equal(banner.hidden, true);
    config.difficulty = 'normal'; ask();
    config.difficulty = 'hard'; ui.refresh();
    assert.equal(banner.hidden, true);
    node('#ari-skill-switch-discard').dispatchEvent(new Event('click'));
    assert.equal(ctx.chatMetadata[SKILL_SETTINGS_KEY].groupId, a.id);
    assert.equal(select.value, a.id);
    config.groupId = ''; ask();
    Object.assign(config, normalizeSkillSettings()); ui.refresh();
    assert.equal(banner.hidden, true);
    assert.equal(select.value, '');
});

test('template confirmation leaves an unlinked sheet and the group library intact until discard', t => {
    const { node, ctx } = skillFixture(t);
    const config = ctx.chatMetadata[SKILL_SETTINGS_KEY];
    config.skills.push({ id: 'custom', name: '调查', modifier: 2 });
    node('#ari-skill-template').value = 'daily';
    const load = () => node('#ari-add-skill-template').dispatchEvent(new Event('click'));
    load();
    assert.equal(node('#ari-skill-switch-save').hidden, true);
    node('#ari-skill-switch-cancel').dispatchEvent(new Event('click'));
    assert.equal(ctx.extensionSettings[SKILL_GROUPS_KEY].groups.length, 0);
    assert.equal(config.skills[0].name, '调查');
    load();
    node('#ari-skill-switch-discard').dispatchEvent(new Event('click'));
    assert.equal(ctx.extensionSettings[SKILL_GROUPS_KEY].groups.length, 1);
    assert.equal(ctx.chatMetadata[SKILL_SETTINGS_KEY].skills[0].name, '烹饪');
});
