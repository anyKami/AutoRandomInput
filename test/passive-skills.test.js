import test from 'node:test';
import assert from 'node:assert/strict';
import { createPassiveSkillCheck, normalizePassiveSettings, normalizeSkillSettings, passiveSkillBlocks } from '../skills.js';
import { createSkillGroup, loadSkillGroup, normalizeSkillGroups, saveSkillGroup, skillGroupMatches } from '../skill-groups.js';
import { importConfigBundle, parseConfigFile, serializeConfigFile, validateConfigBundle } from '../config-transfer.js';
import { normalizeSettings } from '../core.js';

const sheet = (patch = {}) => normalizeSkillSettings({ version: 2, passiveEnabled: true, passiveChance: 100,
    passiveCooldown: 2, passiveTopCount: 2, pointLimit: 20,
    skills: [{ id: 'a', name: '观察', modifier: 5 }, { id: 'b', name: '听音', modifier: 3 },
        { id: 'c', name: '洞悉', modifier: 3 }, { id: 'd', name: '记忆', modifier: 0 }], ...patch });
const samples = (...values) => () => { assert.ok(values.length, 'unexpected extra random draw'); return values.shift(); };
const user = passiveSkill => ({ is_user: true, extra: { auto_random_input: { passiveSkill } } });

test('cooldown counts only intervening visible user turns since a delivered success', () => {
    const config = sheet();
    const win = user({ name: '观察', passed: true, injected: true });
    const miss = user({ name: '洞悉', passed: false, injected: false });
    const removed = user({ name: '听音', passed: true, injected: false });
    const chat = [win, { is_user: true, is_system: true }, { mes: '回复' }, miss, removed];
    assert.equal(createPassiveSkillCheck(config, chat, 4, samples()), null);
    assert.ok(createPassiveSkillCheck(config, chat, 5, () => 0.8));
    const branch = chat.slice(1);
    assert.ok(createPassiveSkillCheck(config, branch, 1, () => 0.8));
    assert.equal(createPassiveSkillCheck(config, [removed, miss, win], 3, samples()), null);
    assert.ok(createPassiveSkillCheck(config, [removed, miss, win], 2, () => 0.8));
    assert.ok(createPassiveSkillCheck(sheet({ passiveCooldown: 0 }), [win], 1, () => 0.8));
});

test('top N includes all tied boundary skills and avoids repeating the last rolled skill', () => {
    const config = sheet();
    const before = structuredClone(config);
    const draw = x => createPassiveSkillCheck(config, [], 0, samples(0, x, 0.5)).name;
    assert.deepEqual([draw(0), draw(0.49), draw(0.999)], ['观察', '听音', '洞悉']);
    const last = user({ name: '观察', skillId: 'a', passed: false, injected: false });
    assert.equal(createPassiveSkillCheck(config, [last], 1, samples(0, 0, 0.6)).name, '听音');
    assert.equal(createPassiveSkillCheck(sheet({ passiveTopCount: 1 }), [last], 1, samples(0, 0.6)).name, '观察');
    assert.deepEqual(config, before);
});

test('disabled or entirely invalid sheets skip before RNG; probability miss consumes only its own draw', () => {
    for (const config of [sheet({ passiveEnabled: false }), sheet({ skills: [] }),
        sheet({ skills: [{ name: '缺值', modifier: null }] }), sheet({ skills: [{ name: '越界', modifier: 21 }] })]) {
        assert.equal(createPassiveSkillCheck(config, [], 0, samples()), null);
    }
    assert.equal(createPassiveSkillCheck(sheet({ passiveChance: 35 }), [], 0, samples(0.35)), null);
    assert.ok(createPassiveSkillCheck(sheet({ passiveChance: 35 }), [], 0, samples(0.3499, 0, 0.1)));
});

test('draft and invalid rows do not displace valid skills from the passive top N after a dice change', () => {
    const config = sheet({ diceSides: 10, passiveTopCount: 2, skills: [
        { name: '', modifier: null }, { name: '  ', modifier: 10 }, { name: '旧骰型', modifier: 20 },
        { name: '缺值', modifier: null }, { name: '太低', modifier: -3 }, { name: '小数', modifier: 9.5 },
        { name: '文本', modifier: '9' }, { name: '越界整数', modifier: Number.MAX_SAFE_INTEGER + 1 },
        { name: ' 侦查 ', modifier: 10 }, { name: '观察', modifier: -2 },
    ] });
    for (const [draw, name] of [[0, '侦查'], [0.999, '观察']]) {
        assert.equal(createPassiveSkillCheck(config, [], 0, samples(0, draw, 0.5))?.name, name);
    }
});

test('passive DC scales from d20 baselines and uses the shared difficulty and critical rules', () => {
    for (const [difficulty, base] of [['easy', 10], ['normal', 15], ['hard', 18], ['very_hard', 22]]) {
        for (const sides of [10, 20, 100]) {
            const config = sheet({ diceSides: sides, passiveTopCount: 1, difficulty: 'hard', passiveDifficulty: difficulty });
            const check = createPassiveSkillCheck(config, [], 0, samples(0, 0.9999));
            assert.equal(check.originalDc, Math.round(base * sides / 20));
            assert.equal(check.dc, check.originalDc + Math.round(4 * sides / 20));
            assert.equal(check.result, sides);
            assert.equal(check.critical, 'success');
            assert.equal(check.passed, true);
        }
    }
    const highDC = sheet({ passiveTopCount: 1, passiveDifficulty: 'very_hard', difficulty: 'extreme', criticalEnabled: false });
    const check = createPassiveSkillCheck(highDC, [], 0, samples(0, 0.9999));
    assert.deepEqual([check.critical, check.passed, check.injected], [null, false, false]);
});

test('only a success produces a hidden creative cue; critical insight, ordinary intuition and visible summary differ', () => {
    const roll = n => createPassiveSkillCheck(sheet({ passiveTopCount: 1 }), [], 0, samples(0, n));
    for (const stealth of [true, false]) assert.deepEqual(passiveSkillBlocks(roll(0), stealth), { block: '', display: '' });
    const normal = passiveSkillBlocks(roll(0.7), true);
    assert.equal(normal.display, '');
    assert.match(normal.block, /^\s*<!--/);
    for (const word of ['【观察】', '内心', '正文及角色对白不得出现骰型', '无需写入 MVU']) assert.ok(normal.block.includes(word));
    assert.doesNotMatch(normal.block, /本轮处理|请求ID|待判定|顿悟/);
    const critical = passiveSkillBlocks(roll(0.999), false);
    assert.match(critical.block, /顿悟/);
    assert.match(critical.display, /> \*\*被动直觉暗骰\*\*/);
    assert.doesNotMatch(critical.display, /顿悟|规则/);
});

test('portable passive options default on old files and round-trip through group edit, reload and sharing', () => {
    const config = sheet({ passiveChance: 75, passiveTopCount: 3, passiveCooldown: 0, passiveDifficulty: 'very_hard' });
    const group = createSkillGroup('侦探', config);
    const current = loadSkillGroup(normalizeSkillSettings(), group);
    assert.deepEqual(normalizePassiveSettings(current), normalizePassiveSettings(config));
    assert.ok(skillGroupMatches(current, group));
    current.passiveChance = 50;
    assert.equal(skillGroupMatches(current, group), false);
    const library = { groups: [group] };
    saveSkillGroup(library, group.id, current);
    const reloaded = normalizeSkillGroups(JSON.parse(JSON.stringify(library))).groups[0];
    const text = serializeConfigFile([], [{ ...reloaded, passiveSkill: { name: '聊天结果，仅本地' } }]);
    assert.doesNotMatch(text, /聊天结果/);
    const parsed = parseConfigFile(text);
    const { skillGroups } = importConfigBundle(parsed, normalizeSettings(), { groups: [] });
    assert.deepEqual(normalizePassiveSettings(skillGroups[0]), normalizePassiveSettings(current));
    for (const version of [1, 2]) {
        const legacy = structuredClone(parsed);
        legacy.formatVersion = version;
        for (const key of Object.keys(normalizePassiveSettings())) delete legacy.skillGroups[0][key];
        const imported = validateConfigBundle(legacy).skillGroups[0];
        assert.deepEqual(normalizePassiveSettings(imported), { passiveEnabled: false, passiveChance: 35,
            passiveCooldown: 2, passiveTopCount: 5, passiveDifficulty: 'normal' });
    }
    for (const [key, invalid] of [['passiveChance', '35'], ['passiveChance', 4], ['passiveCooldown', 11],
        ['passiveTopCount', 1.5], ['passiveDifficulty', ['normal']], ['passiveDifficulty', 'other'], ['passiveEnabled', null]]) {
        const copy = structuredClone(parsed);
        copy.skillGroups[0][key] = invalid;
        assert.throws(() => validateConfigBundle(copy), new RegExp(key));
    }
});
