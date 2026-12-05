import assert from 'node:assert/strict';
import test from 'node:test';
import { mountSkillUI } from '../skill-ui.js';
import { SETTINGS_KEY } from '../core.js';
import { SKILL_GROUPS_KEY } from '../skill-groups.js';
import { normalizeSkillSettings } from '../skills.js';

function skillFixture(t) {
    class Element extends EventTarget {
        dataset = {};
        children = [];
        replaceChildren(...nodes) { this.children = nodes; }
        append(...nodes) { this.children.push(...nodes); }
        querySelectorAll() { return []; }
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
    const ctx = { chat: [{ is_user: true, extra: extra('上一轮') }, current], chatMetadata: {},
        extensionSettings: { [SKILL_GROUPS_KEY]: { groups: [] } } };
    const ui = mountSkillUI({ querySelector: node, querySelectorAll: () => [] }, () => ctx, {
        settings: () => normalizeSkillSettings(), view: () => ({ selection: { issues: [], checks: [] } }),
        recent: () => ({ issues: [], reports: [] }), statistics: () => [],
    });
    return { node, ui, current };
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
