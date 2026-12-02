import assert from 'node:assert/strict';
import test from 'node:test';
import { mountSkillUI } from '../skill-ui.js';
import { SETTINGS_KEY } from '../core.js';
import { SKILL_GROUPS_KEY } from '../skill-groups.js';
import { normalizeSkillSettings } from '../skills.js';

test('skill notes and passive results follow the selected user swipe including an empty one', t => {
    class Element extends EventTarget {
        dataset = {};
        children = [];
        replaceChildren(...nodes) { this.children = nodes; }
        append(...nodes) { this.children.push(...nodes); }
        querySelectorAll() { return []; }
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
    for (const [swipe, name] of [[1, '选中回复'], [2, '上一轮'], [0, '原回复']]) {
        current.swipe_id = swipe;
        ui.refresh();
        assert.equal(node('#ari-skill-last-note').textContent, name);
        assert.equal(node('#ari-passive-result').children[0].children[0].textContent, name + ' · 通过');
    }
});
