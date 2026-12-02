import assert from 'node:assert/strict';
import test from 'node:test';
import { installSkillService } from '../mvu-skills.js';
import { SKILL_SETTINGS_KEY, normalizeSkillSettings, skillPacket } from '../skills.js';
import { SETTINGS_KEY, normalizeSettings } from '../core.js';
import { installSendHooks } from '../send.js';
import { createSkillGroup, loadSkillGroup } from '../skill-groups.js';
import { NARRATIVE_KEY } from '../narrative.js';
import { collectDrawState } from '../draw-state.js';

function fixture(host) {
    const listeners = new Map();
    const ctx = { chat: [], chatMetadata: { [SKILL_SETTINGS_KEY]: normalizeSkillSettings({ version: 2, pointLimit: 20, enabled: true, maxChecks: 3, skills: [
        { id: 'lock', name: '撬锁', modifier: 20 }, { id: 'eye', name: '侦查', modifier: 0 },
    ] }) }, extensionSettings: { [SETTINGS_KEY]: normalizeSettings() },
    eventTypes: { GENERATION_AFTER_COMMANDS: 'before', MESSAGE_SENT: 'sent', CHAT_CHANGED: 'chat', MESSAGE_SWIPED: 'swipe', MESSAGE_DELETED: 'delete' },
    eventSource: { on(event, fn) { const all = listeners.get(event) ?? []; all.push(fn); listeners.set(event, all); },
        removeListener(event, fn) { const all = listeners.get(event) ?? []; const index = all.indexOf(fn); if (index >= 0) all.splice(index, 1); },
        makeLast(event, fn) { this.removeListener(event, fn); this.on(event, fn); },
        async emit(event, ...args) { for (const fn of [...(listeners.get(event) ?? [])]) await fn(...args); } },
    saveChat: async () => {}, updateMessageBlock() {} };
    const data = new Map();
    const service = installSkillService(() => ctx, () => {}, host ?? { TavernHelper: { getVariables: ({ message_id }) => data.get(message_id) } });
    const input = { value: '查看门锁', dispatchEvent() {} };
    const commit = async () => { const id = ctx.chat.push({ is_user: true, mes: input.value, extra: {} }) - 1; input.value = ''; await ctx.eventSource.emit('sent', id); return ctx.chat[id]; };
    const reply = () => { ctx.chat.push({ mes: '门锁复杂，门外有脚步。', swipe_id: 0 }); return ctx.chat.at(-2).extra[SETTINGS_KEY].skills.request; };
    const parse = async (req, patch = {}) => {
        const variables = { stat_data: { 场景: { 回合: 1 } }, schema: {}, ...patch };
        const commands = [{ type: 'set', args: ["'场景.回合'", '2'] }, { type: 'set', args: ["'随机指令工作台.技能判定'", JSON.stringify({ 规则版本: 2, 本轮处理: [], 请求ID: req.id, 待判定: [{ 技能名: '撬锁', 对应事件: '打开门锁', 判定条件: '普通门锁与正常光照，无干扰', DC: 15 }, { 技能名: '侦查', 对应事件: '发现门外的人', 判定条件: '普通门锁与正常光照，无干扰', DC: 15 }] })] }];
        await ctx.eventSource.emit('mag_command_parsed', variables, commands, ctx.chat.at(-1).mes);
        return { variables, commands };
    };
    return { ctx, data, service, input, commit, reply, parse, install: () => installSendHooks(() => ctx, () => {}, () => input, () => false, service) };
}

for (const narrative of [false, true]) for (const outcome of ['critical failure', 'ordinary pass', 'no check']) {
    test(`same-turn skill gate in ${narrative ? 'narrative' : 'ordinary'} mode: ${outcome}`, async t => {
        const h = fixture();
        const settings = h.ctx.extensionSettings[SETTINGS_KEY], group = settings.groups[0], rule = group.rules[0];
        settings.enabled = true;
        Object.assign(rule, { drawMode: 'deck', diceSides: 1, commands: ['断掉的开锁器'],
            commandMetadata: [{ once: true, topic: 'obstacle', conditions: [{ type: 'skill', outcome: 'critical_failure' }] }] });
        if (narrative) h.ctx.chatMetadata[NARRATIVE_KEY] = { enabled: true, longGroupId: group.id };
        Object.assign(h.ctx.chatMetadata[SKILL_SETTINGS_KEY], { passiveEnabled: true, passiveChance: 100, passiveTopCount: 1 });
        h.ctx.chat.push({ mes: '门锁锈蚀。' });
        const checks = outcome === 'no check' ? [] : [{ 技能名: '撬锁', DC: 15 }];
        h.data.set(0, { stat_data: { 随机指令工作台: { 技能判定: { 待判定: checks } } } });
        const samples = [...(checks.length ? [outcome === 'critical failure' ? 0 : 0.6] : []), 0.1, 0.99, 0.75];
        const rng = t.mock.method(Math, 'random', () => samples.shift());
        await h.install();
        await h.ctx.eventSource.emit('before', 'normal');
        const prepared = h.input.value;
        await h.ctx.eventSource.emit('before', 'normal');
        const message = await h.commit();
        const record = message.extra[SETTINGS_KEY], roll = record.rolls[0];
        const matched = outcome === 'critical failure';
        assert.equal(record.skills.results[0]?.result, matched ? 1 : checks.length ? 13 : undefined);
        assert.equal(message.mes.includes('断掉的开锁器'), matched);
        assert.equal(roll.onceTriggered, matched);
        assert.equal(record.passiveSkill.critical, 'success');
        assert.equal(collectDrawState(h.ctx.chat).has(rule.id), matched);
        if (matched) {
            assert.ok(message.mes.indexOf('断掉的开锁器') < message.mes.indexOf('技能检定协议'));
            assert.ok(message.mes.indexOf('技能检定协议') < message.mes.indexOf('被动直觉暗骰'));
        } else {
            assert.equal(roll.reason, 'conditions');
            assert.equal(roll.deckReshuffled, false);
            if (!narrative) assert.equal(roll.skipped, true);
        }
        if (narrative) assert.equal(record.narrative.injected, matched);
        for (const type of ['regenerate', 'swipe', 'continue']) await h.ctx.eventSource.emit('before', type);
        assert.equal(message.mes, prepared);
        assert.equal(rng.mock.callCount(), checks.length + 3);
    });
}

test('changing the preceding swipe discards an uncommitted conditional draw; retries on its replacement keep one roll', async t => {
    const h = fixture();
    const settings = h.ctx.extensionSettings[SETTINGS_KEY], rule = settings.groups[0].rules[0];
    settings.enabled = true;
    Object.assign(rule, { diceSides: 1, commands: ['锁芯折断'], commandMetadata: [{ conditions: [{ type: 'skill', outcome: 'critical_failure' }] }] });
    const reply = { mes: '锁住的门。', swipe_id: 0 };
    h.ctx.chat.push(reply);
    h.data.set(0, { stat_data: { 随机指令工作台: { 技能判定: { 待判定: [{ 技能名: '撬锁', DC: 15 }] } } } });
    const emit = (event, ...args) => h.ctx.eventSource.emit(event, ...args);
    const rng = t.mock.method(Math, 'random', () => 0);
    await h.install();
    await emit('before', 'normal');
    assert.match(h.input.value, /锁芯折断/);
    reply.swipe_id = 1;
    h.data.set(0, { stat_data: {} });
    await emit('swipe', 0);
    await emit('before', 'normal');
    await emit('before', 'normal');
    const message = await h.commit();
    assert.doesNotMatch(message.mes, /锁芯折断/);
    assert.deepEqual(message.extra[SETTINGS_KEY].skills.results, []);
    assert.equal(message.extra[SETTINGS_KEY].rolls[0].reason, 'conditions');
    assert.equal(rng.mock.callCount(), 3);
});

test('ordinary conditional-die restoration uses the selected user swipe and its saved command after truncation', async t => {
    const h = fixture();
    const settings = h.ctx.extensionSettings[SETTINGS_KEY], rule = settings.groups[0].rules[0];
    settings.enabled = true;
    Object.assign(rule, { diceSides: 1, commands: ['锁芯断裂'], commandMetadata: [{ conditions: [{ type: 'skill', outcome: 'critical_failure' }] }] });
    h.ctx.chat.push({ mes: '旧门。' });
    h.data.set(0, { stat_data: { 随机指令工作台: { 技能判定: { 待判定: [{ 技能名: '撬锁', DC: 15 }] } } } });
    const rng = t.mock.method(Math, 'random', () => 0);
    await h.install();
    const first = await h.commit(), delivered = first.mes;
    h.input.value = '离开';
    await h.commit();
    h.ctx.chat.pop();
    assert.equal(first.mes, '查看门锁');
    const original = first.extra;
    first.swipe_info = [{ extra: original }, { extra: {} }];
    first.swipe_id = 1;
    await h.ctx.eventSource.emit('before', 'continue');
    assert.equal(first.mes, '查看门锁');
    first.swipe_id = 0;
    await h.ctx.eventSource.emit('before', 'continue');
    assert.equal(first.mes, delivered);
    assert.equal(rng.mock.callCount(), 3);
});

test('a failed hidden passive check can wake a table from a script-created message', async t => {
    const h = fixture({});
    Object.assign(h.ctx.chatMetadata[SKILL_SETTINGS_KEY], { enabled: false, passiveEnabled: true, passiveChance: 100, passiveTopCount: 1 });
    const settings = h.ctx.extensionSettings[SETTINGS_KEY], rule = settings.groups[0].rules[0];
    settings.enabled = true;
    Object.assign(rule, { diceSides: 1, commands: ['松脱的铰链'], commandMetadata: [{ conditions: [
        { type: 'skill', outcome: 'failure', skillName: '撬锁', includePassive: true },
    ] }] });
    await h.install();
    const numbers = [0.2, 0, 0.9];
    t.mock.method(Math, 'random', () => numbers.shift());
    const message = await h.commit(), record = message.extra[SETTINGS_KEY];
    assert.equal(record.passiveSkill.critical, 'failure');
    assert.equal(record.passiveSkill.injected, false);
    assert.match(message.mes, /松脱的铰链/);
    assert.doesNotMatch(message.mes, /被动直觉暗骰/);
});

// MagVarUpdate's updateVariables emits the schema barrier for every role and direct
// invocation. handleVariablesInMessage adds BEFORE_MESSAGE_UPDATE only for non-users.
async function runMvuUpdate(h, variables, commands, content, { assistant = false } = {}) {
    const previous = structuredClone(variables);
    const events = h.ctx.eventSource;
    await events.emit('mag_command_parsed', variables, commands, content);
    await events.emit('mag_command_parsed_for_zod', variables, commands, content);
    await events.emit('mag_command_parsed_ended_for_zod', variables, commands, content);
    await events.emit('mag_variable_update_ended', variables, previous);
    await events.emit('mag_variable_update_ended_for_zod', variables, previous);
    if (assistant) await events.emit('mag_before_message_update', { variables, message_content: content });
    return variables;
}

test('MVU event contract: detach inherited fields, keep card commands, merge after strict schema', async () => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    const req = h.reply();
    const { variables, commands } = await h.parse(req, { stat_data: { 场景: { 回合: 1 }, 随机指令工作台: { 技能判定: { 请求ID: 'old' } } } });
    assert.equal(commands.length, 1);
    assert.deepEqual(Object.keys(variables.stat_data), ['场景']);
    // A strict card schema accepts only its own root, and then updates its field.
    variables.stat_data = { 场景: { 回合: 2 } };
    await h.ctx.eventSource.emit('mag_before_message_update', { variables });
    assert.equal(variables.stat_data.场景.回合, 2);
    assert.equal(variables.stat_data.随机指令工作台.技能判定.待判定.length, 2);
    h.data.set(1, variables);
    assert.equal(h.service.view().selection.checks.length, 2);
});

test('a real user-message lifecycle preserves pending checks through the following AI omission', async () => {
    const h = fixture(); await h.install();
    h.ctx.chat.push({ mes: '门锁需要撬开。', is_user: false });
    h.data.set(0, { stat_data: { 场景: { 回合: 1 }, 随机指令工作台: { 技能判定: {
        待判定: [{ 技能名: '撬锁', DC: 15 }],
    } } } });
    // These card listeners load after the extension. Neither validator may see our
    // detached namespace; the final one can replace stat_data with a schema result.
    h.ctx.eventSource.on('mag_command_parsed_for_zod', variables => {
        assert.deepEqual(Object.keys(variables.stat_data), ['场景']);
    });
    h.ctx.eventSource.on('mag_variable_update_ended_for_zod', variables => {
        assert.deepEqual(Object.keys(variables.stat_data), ['场景']);
        variables.stat_data = { 场景: { ...variables.stat_data.场景 } };
    });
    h.ctx.eventSource.on('sent', async id => {
        const variables = structuredClone(h.data.get(id - 1));
        // No assistant-only BEFORE_MESSAGE_UPDATE event occurs before this save.
        await runMvuUpdate(h, variables, [], h.ctx.chat[id].mes);
        h.data.set(id, variables);
    });

    await h.ctx.eventSource.emit('before', 'normal');
    const first = await h.commit();
    assert.equal(first.extra.auto_random_input.skills.results.length, 1);
    assert.equal(skillPacket(h.data.get(1)).待判定[0].DC, 15);

    h.ctx.chat.push({ mes: '锁还没有打开，沿用既有检定。', is_user: false });
    const replyVariables = structuredClone(h.data.get(1));
    await runMvuUpdate(h, replyVariables, [], h.ctx.chat[2].mes, { assistant: true });
    h.data.set(2, replyVariables);
    assert.equal(h.service.view().selection.checks[0].dc, 15);

    h.input.value = '再试一次撬锁';
    await h.ctx.eventSource.emit('before', 'normal');
    const next = await h.commit();
    assert.equal(next.extra.auto_random_input.skills.results.length, 1);
    assert.equal(next.extra.auto_random_input.skills.results[0].dc, 15);
});

test('direct MVU processing restores new packets and preserves explicit clearing without a message-write event', async () => {
    const h = fixture();
    const variables = { stat_data: { 场景: { 回合: 1 } } };
    const update = packet => [{ op: 'replace', path: '/随机指令工作台/技能判定', value: packet }];
    await runMvuUpdate(h, variables, update({ 待判定: [{ 技能名: '侦查', DC: 12 }] }), '直接处理外部文本');
    assert.equal(skillPacket(variables).待判定[0].DC, 12);
    await runMvuUpdate(h, variables, update({ 待判定: [] }), '明确清空检定');
    assert.deepEqual(skillPacket(variables).待判定, []);
    await runMvuUpdate(h, variables, [], '没有技能更新');
    assert.deepEqual(skillPacket(variables).待判定, []);
    assert.equal(variables.stat_data.场景.回合, 1);
});

test('the final schema listener order is renewed each update and the assistant finalizer never reapplies restored buffers', async () => {
    for (const useMakeLast of [true, false]) {
        const h = fixture();
        if (!useMakeLast) delete h.ctx.eventSource.makeLast;
        const variables = { stat_data: { 场景: { 回合: 1 } } };
        const commands = [{ op: 'replace', path: '/随机指令工作台/技能判定', value: { 待判定: [{ 技能名: '侦查', DC: 10 }] } }];
        await runMvuUpdate(h, variables, commands, '第一次直接处理');
        let validations = 0;
        // Registration after an earlier update reproduces a card/schema loaded later.
        h.ctx.eventSource.on('mag_variable_update_ended_for_zod', current => {
            validations++;
            assert.deepEqual(Object.keys(current.stat_data), ['场景']);
            current.stat_data = { 场景: { 回合: 2 } };
        });
        await runMvuUpdate(h, variables, [], '第二次直接处理');
        assert.equal(validations, 1);
        assert.equal(skillPacket(variables).待判定[0].DC, 10);
        assert.equal(variables.stat_data.场景.回合, 2);
        const newerPacket = { 待判定: [] };
        variables.stat_data.随机指令工作台.技能判定 = newerPacket;
        await h.ctx.eventSource.emit('mag_before_message_update', { variables });
        assert.equal(skillPacket(variables), newerPacket);
    }
});

test('a chat change discards pending MVU frames even when SillyTavern reuses its chat array', async () => {
    const h = fixture();
    h.ctx.chat.push({ mes: '原聊天回复', is_user: false });
    const variables = { stat_data: { 场景: { 回合: 1 } } };
    await h.ctx.eventSource.emit('mag_command_parsed', variables, [{ op: 'replace', path: '/随机指令工作台/技能判定', value: {
        待判定: [{ 技能名: '撬锁', DC: 15 }],
    } }], h.ctx.chat[0].mes);
    h.ctx.chat.splice(0, h.ctx.chat.length, { mes: '另一个聊天', is_user: false });
    await h.ctx.eventSource.emit('chat');
    await h.ctx.eventSource.emit('mag_variable_update_ended', variables);
    await h.ctx.eventSource.emit('mag_variable_update_ended_for_zod', variables);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables });
    assert.equal(skillPacket(variables), undefined);
});

test('parent namespace writes accept skill packets and preserve unrelated commands and sibling fields', async () => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    const req = h.reply();
    const value = { 技能判定: { 规则版本: 2, 请求ID: req.id, 本轮处理: [], 待判定: [
        { 技能名: '侦查', 对应事件: '观察走廊', 判定条件: '光照昏暗', DC: 14 },
    ] } };
    for (const command of [
        { op: 'add', path: '/随机指令工作台', value },
        { type: 'insert', args: ['', '"随机指令工作台"', JSON.stringify(value)] },
        { type: 'set', args: ["'随机指令工作台'", JSON.stringify({ ...value, 其他字段: 7 })] },
    ]) {
        const variables = { stat_data: { 场景: { 回合: 1 } }, schema: {} };
        const cardCommand = { type: 'set', args: ["'场景.回合'", '2'] };
        const commands = [cardCommand, command];
        await h.ctx.eventSource.emit('mag_command_parsed', variables, commands, h.ctx.chat.at(-1).mes);
        assert.equal(commands[0], cardCommand);
        if (command.type === 'set') assert.deepEqual(JSON.parse(commands[1].args.at(-1)), { 其他字段: 7 });
        else assert.equal(commands.length, 1);
        await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(1, variables);
        assert.equal(h.service.view().selection.checks[0]?.dc, 14);
    }
});

test('display extensions changing a reply between MVU parse and write do not discard its pending checks', async () => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    const req = h.reply();
    h.ctx.chat.at(-1).mes = '<故事导演自检>格式完整。</故事导演自检>\n<content>\n门外有脚步。\n</content>';
    const { variables } = await h.parse(req);
    h.ctx.chat.at(-1).mes = '<content>\n[igs-img:1]\n门外有脚步。\n</content>';
    await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(1, variables);
    assert.equal(h.service.view().selection.checks.length, 2);
    h.input.value = '尝试撬锁并侦查';
    await h.ctx.eventSource.emit('before', 'normal');
    const user = await h.commit();
    assert.equal(user.extra[SETTINGS_KEY].skills.results.length, 2);
});

test('MVU omissions keep pending checks, and manually provided checks need neither a request nor a schema', async () => {
    const h = fixture(); await h.install();
    h.ctx.chat.push({ mes: '手动配置', swipe_id: 0 });
    const variables = { stat_data: { 场景: {} } };
    await h.ctx.eventSource.emit('mag_command_parsed', variables, [{ op: 'replace', path: '/随机指令工作台/技能判定', value: {
        待判定: [{ 技能名: '侦查', DC: '14' }],
    } }], h.ctx.chat[0].mes);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(0, variables);
    assert.equal(h.service.view().selection.checks.length, 1);
    await h.ctx.eventSource.emit('mag_command_parsed', variables, [], h.ctx.chat[0].mes);
    assert.equal(variables.stat_data.随机指令工作台, undefined);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables });
    assert.equal(h.service.view().selection.checks[0].dc, 14);
    await h.ctx.eventSource.emit('mag_command_parsed', variables, [{ op: 'replace', path: '/随机指令工作台/技能判定', value: { 待判定: [] } }], h.ctx.chat[0].mes);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables });
    assert.equal(h.service.view().selection.checks.length, 0);
});

test('changing swipe while a prepared send is cancelled removes only its own pending draft block', async () => {
    const h = fixture(); await h.install();
    h.input.value = '行动<!-- unrelated -->';
    await h.ctx.eventSource.emit('before', 'normal');
    assert.ok(h.input.value.includes('请求ID'));
    await h.ctx.eventSource.emit('swipe', 0);
    assert.equal(h.input.value, '行动<!-- unrelated -->');
    await h.ctx.eventSource.emit('before', 'normal');
    assert.equal(h.input.value.split('[随机指令工作台 · 技能检定协议 v2').length, 2);
});

test('passive-only send without MVU restores the same result across cancellation, regeneration, deletion and reload', async t => {
    const h = fixture({});
    Object.assign(h.ctx.chatMetadata[SKILL_SETTINGS_KEY], { enabled: false, passiveEnabled: true, passiveChance: 100, passiveTopCount: 1 });
    h.ctx.extensionSettings[SETTINGS_KEY].stealthMode = true;
    await h.install();
    const roll = t.mock.method(Math, 'random', () => 0.9);
    const emit = (event, ...args) => h.ctx.eventSource.emit(event, ...args);
    const original = h.input.value;
    await emit('before', 'normal');
    const prepared = h.input.value;
    assert.match(prepared, /凭借【撬锁】/);
    assert.doesNotMatch(prepared, /请求ID|待判定|本轮处理/);
    const calls = roll.mock.callCount();
    assert.equal(calls, 2);
    h.input.value = original;
    await emit('before', 'normal');
    assert.equal(h.input.value, prepared);
    await emit('before', 'normal');
    const saved = await h.commit();
    const snapshot = structuredClone(saved.extra.auto_random_input.passiveSkill);
    assert.equal(snapshot.injected, true);
    assert.equal(saved.extra.auto_random_input.display, '');
    assert.equal(saved.extra.auto_random_input.skills, undefined);
    await emit('sent', 0);
    for (const type of ['regenerate', 'swipe', 'continue']) await emit('before', type);
    assert.equal(roll.mock.callCount(), calls);
    h.input.value = '继续前行';
    await emit('before', 'normal');
    const second = await h.commit();
    assert.equal(second.extra.auto_random_input.passiveSkill, null);
    assert.equal(saved.mes, original);
    assert.equal(roll.mock.callCount(), calls);
    h.ctx.chat = JSON.parse(JSON.stringify(h.ctx.chat.slice(0, 1)));
    await emit('chat');
    h.ctx.chatMetadata[SKILL_SETTINGS_KEY].passiveEnabled = false;
    h.ctx.extensionSettings[SETTINGS_KEY].stealthMode = false;
    for (const type of ['swipe', 'continue', 'regenerate']) await emit('before', type);
    assert.deepEqual(h.ctx.chat[0].extra.auto_random_input.passiveSkill, snapshot);
    assert.equal(h.ctx.chat[0].mes, prepared);
    assert.equal(roll.mock.callCount(), calls);
});

test('a rewritten passive prompt never starts cooldown; sending from script still runs passive with no scheduled check', async t => {
    const h = fixture();
    const config = h.ctx.chatMetadata[SKILL_SETTINGS_KEY];
    Object.assign(config, { enabled: false, passiveEnabled: true, passiveChance: 100, passiveTopCount: 1 });
    await h.install();
    t.mock.method(Math, 'random', () => 0.99);
    await h.ctx.eventSource.emit('before', 'normal');
    h.input.value = '外部插件清理了附加内容';
    const removed = await h.commit();
    assert.equal(removed.extra.auto_random_input.passiveSkill.passed, true);
    assert.equal(removed.extra.auto_random_input.passiveSkill.injected, false);
    await h.ctx.eventSource.emit('before', 'regenerate');
    assert.equal(removed.mes, '外部插件清理了附加内容');
    config.enabled = true;
    h.data.set(0, { stat_data: {} });
    h.input.value = '脚本创建的用户消息';
    const next = await h.commit();
    assert.deepEqual(next.extra.auto_random_input.skills.results, []);
    assert.equal(next.extra.auto_random_input.passiveSkill.injected, true);
    assert.match(next.mes, /顿悟/);
});

for (const delivery of ['no candidate', 'direct without candidate', 'both', 'only narrative', 'only passive', 'neither']) {
    test(`narrative and passive injection reflect the delivered blocks and restore them on rollback: ${delivery}`, async t => {
        const h = fixture({});
        Object.assign(h.ctx.chatMetadata[SKILL_SETTINGS_KEY], { enabled: false, passiveEnabled: true, passiveChance: 100, passiveTopCount: 1 });
        const settings = h.ctx.extensionSettings[SETTINGS_KEY], group = settings.groups[0];
        settings.enabled = true; settings.stealthMode = false;
        group.rules[0].diceSides = 1;
        group.rules[0].commands[0] = '查看钟楼';
        const hasCandidate = !delivery.includes('candidate');
        h.ctx.chatMetadata[NARRATIVE_KEY] = { enabled: true, longGroupId: hasCandidate ? group.id : null };
        const emit = (event, ...args) => h.ctx.eventSource.emit(event, ...args);
        const rng = t.mock.method(Math, 'random', () => 0.9);
        await h.install();
        const source = h.input.value;
        if (delivery !== 'direct without candidate') {
            await emit('before', 'normal');
            const passiveStart = h.input.value.indexOf('\n\n> **被动直觉暗骰**');
            assert.ok(passiveStart >= source.length);
            if (delivery === 'only passive') h.input.value = source + h.input.value.slice(passiveStart);
            if (delivery === 'only narrative') h.input.value = h.input.value.slice(0, passiveStart);
            if (delivery === 'neither') h.input.value = source;
        }
        const first = await h.commit(), record = first.extra[SETTINGS_KEY], delivered = first.mes;
        const gotCommand = delivery === 'both' || delivery === 'only narrative';
        const gotCue = delivery !== 'only narrative' && delivery !== 'neither';
        assert.equal(record.narrative.candidates.length, Number(hasCandidate));
        assert.equal(delivered.includes('查看钟楼'), gotCommand);
        assert.equal(delivered.includes('凭借【撬锁】'), gotCue);
        assert.equal(record.narrative.injected, gotCommand);
        assert.equal(record.passiveSkill.injected, gotCue);
        assert.equal(record.block, delivered.slice(source.length));
        const display = record.display;
        h.input.value = '离开此地';
        await h.commit();
        assert.equal(first.mes, source);
        const calls = rng.mock.callCount();
        h.ctx.chat = JSON.parse(JSON.stringify([first]));
        await emit('chat');
        for (const type of ['regenerate', 'swipe', 'continue']) await emit('before', type);
        const restored = h.ctx.chat[0];
        assert.equal(restored.mes, delivered);
        assert.equal(restored.extra[SETTINGS_KEY].display, display);
        assert.equal(rng.mock.callCount(), calls);
    });
}

test('disabling all features after a passive success cleans the old cue and restores exactly the delivered mixture on rollback', async t => {
    for (const keepOnlyCue of [false, true]) {
        const h = fixture({});
        const cfg = h.ctx.chatMetadata[SKILL_SETTINGS_KEY];
        Object.assign(cfg, { enabled: false, passiveEnabled: true, passiveChance: 100, passiveTopCount: 1 });
        const random = h.ctx.extensionSettings[SETTINGS_KEY];
        random.enabled = true;
        const rule = random.groups[0].rules[0];
        rule.diceSides = 1; rule.commands[0] = '留意门后的脚步';
        await h.install();
        const rng = t.mock.method(Math, 'random', () => 0.8);
        await h.ctx.eventSource.emit('before', 'normal');
        const userText = '查看门锁';
        assert.match(h.input.value, /门后的脚步/);
        if (keepOnlyCue) h.input.value = userText + h.input.value.slice(h.input.value.lastIndexOf('\n\n<!--'));
        const delivered = h.input.value;
        const previous = await h.commit();
        assert.equal(previous.extra.auto_random_input.passiveSkill.injected, true);
        cfg.passiveEnabled = false; random.enabled = false;
        h.input.value = '已经离开';
        const next = await h.commit();
        assert.equal(next.extra.auto_random_input, undefined);
        assert.equal(previous.mes, userText);
        const calls = rng.mock.callCount();
        h.ctx.chat.pop();
        await h.ctx.eventSource.emit('before', 'regenerate');
        assert.equal(previous.mes, delivered);
        assert.equal(rng.mock.callCount(), calls);
        rng.mock.restore();
    }
});

test('skill-only sends, cancellation, duplicate events and regeneration never reroll persisted results', async t => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal');
    const initial = h.input.value;
    await h.ctx.eventSource.emit('before', 'normal');
    assert.equal(h.input.value, initial);
    const first = await h.commit();
    assert.equal(first.extra[SETTINGS_KEY].skills.results.length, 0);
    const { variables } = await h.parse(h.reply());
    await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(1, variables);
    const random = t.mock.method(Math, 'random', () => 0.5);
    h.input.value = '尝试撬锁并侦查';
    await h.ctx.eventSource.emit('before', 'normal');
    await h.ctx.eventSource.emit('before', 'normal');
    const second = await h.commit();
    assert.equal(random.mock.callCount(), 2);
    assert.deepEqual(second.extra[SETTINGS_KEY].skills.results.map(r => r.passed), [true, false]);
    await h.ctx.eventSource.emit('sent', 2);
    await h.ctx.eventSource.emit('before', 'regenerate');
    assert.equal(random.mock.callCount(), 2);
    assert.equal(second.extra[SETTINGS_KEY].skills.source.messageId, 1);
    assert.ok(!first.mes.includes('请求ID'));
    const snapshot = JSON.stringify(second.extra[SETTINGS_KEY].skills);
    h.ctx.chat = JSON.parse(JSON.stringify(h.ctx.chat));
    await h.ctx.eventSource.emit('chat');
    await h.ctx.eventSource.emit('sent', 2);
    assert.equal(JSON.stringify(h.ctx.chat[2].extra[SETTINGS_KEY].skills), snapshot);
    h.ctx.chat.splice(2);
    const olderRequest = h.ctx.chat[0].extra[SETTINGS_KEY].skills.request.id;
    await h.ctx.eventSource.emit('before', 'regenerate');
    assert.ok(h.ctx.chat[0].mes.includes(olderRequest));
    assert.equal(random.mock.callCount(), 2);
});

test('chat switch during MVU update cannot write the old frame to a different chat', async () => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    const { variables } = await h.parse(h.reply());
    h.ctx.chat = [];
    await h.ctx.eventSource.emit('mag_before_message_update', { variables });
    assert.equal(variables.stat_data.随机指令工作台, undefined);
});

test('loading another skill group refreshes the draft with current modifiers while keeping pending checks', async t => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    const { variables } = await h.parse(h.reply());
    await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(1, variables);
    const random = t.mock.method(Math, 'random', () => 0.5);
    h.input.value = '尝试行动';
    await h.ctx.eventSource.emit('before', 'normal');
    assert.equal(random.mock.callCount(), 2);
    const old = h.ctx.chatMetadata[SKILL_SETTINGS_KEY];
    h.ctx.chatMetadata[SKILL_SETTINGS_KEY] = loadSkillGroup(old, createSkillGroup('新技能表', old));
    h.service.resetSheet();
    await h.ctx.eventSource.emit('before', 'normal');
    const message = await h.commit();
    assert.equal(message.extra[SETTINGS_KEY].skills.results.length, 2);
    assert.equal(random.mock.callCount(), 4);
    assert.equal(message.mes.split('[随机指令工作台 · 技能检定协议 v2').length, 2);
});

test('an overspent point budget remains guidance and does not block skill requests', async t => {
    const h = fixture(); await h.install();
    h.ctx.chatMetadata[SKILL_SETTINGS_KEY].pointLimit = 0;
    const random = t.mock.method(Math, 'random', () => { throw new Error('must not roll'); });
    await h.ctx.eventSource.emit('before', 'normal');
    const message = await h.commit();
    assert.ok(message.mes.includes('技能检定协议'));
    assert.equal(message.extra[SETTINGS_KEY].skills.results.length, 0);
    assert.deepEqual(h.service.view().errors, []);
    assert.equal(random.mock.callCount(), 0);
});

test('open rolls use the chat style in active and passive instructions and freeze it for replay', async t => {
    const h = fixture(); await h.install();
    h.ctx.chatMetadata[NARRATIVE_KEY] = {showMechanics:true};
    Object.assign(h.ctx.chatMetadata[SKILL_SETTINGS_KEY], {passiveEnabled:true,passiveChance:100});
    t.mock.method(Math,'random',()=>0.99);
    await h.ctx.eventSource.emit('before','normal');
    const message = await h.commit(), record = message.extra[SETTINGS_KEY];
    assert.equal(record.skills.request.showMechanics, true);
    assert.equal(record.passiveSkill.showMechanics, true);
    assert.match(message.mes,/明骰/);
    assert.doesNotMatch(message.mes,/正文及角色对白不得出现|不要写“被动检定通过”|仅写入 MVU 的“本轮处理”/);
    h.ctx.chatMetadata[NARRATIVE_KEY].showMechanics = false;
    await h.ctx.eventSource.emit('before','regenerate');
    assert.match(message.mes,/明骰/);
});

test('JSON Patch is accepted; absent, malicious or partial commands do not produce dice', async () => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    const req = h.reply();
    for (const value of [undefined, '(()=>{throw Error()})()', { 请求ID: 'old', 待判定: [] }]) {
        const variables = { stat_data: { 场景: {} }, schema: {} };
        const commands = value === undefined ? [] : [{ op: 'replace', path: '/随机指令工作台/技能判定', value }];
        await h.ctx.eventSource.emit('mag_command_parsed', variables, commands, h.ctx.chat.at(-1).mes);
        await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(1, variables);
        assert.equal(h.service.view().selection.checks.length, 0);
    }
    const variables = { stat_data: { 场景: {} }, schema: {} };
    await h.ctx.eventSource.emit('mag_command_parsed', variables, [{ op: 'replace', path: '/随机指令工作台/技能判定', value: { 规则版本: 2, 本轮处理: [], 请求ID: req.id, 待判定: [{ 技能名: '撬锁', 对应事件: '开锁', 判定条件: '普通门锁与正常光照，无干扰', DC: 15 }] } }], h.ctx.chat.at(-1).mes);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(1, variables);
    assert.equal(h.service.view().selection.checks.length, 1);
    const translated = [{ type: 'insert', reason: 'json_patch', args: ['["随机指令工作台"]', '"技能判定"', JSON.stringify({ 规则版本: 2, 本轮处理: [], 请求ID: req.id, 待判定: [{ 技能名: '侦查', 对应事件: '观察走廊', 判定条件: '普通门锁与正常光照，无干扰', DC: 15 }] })] }];
    await h.ctx.eventSource.emit('mag_command_parsed', variables, translated, h.ctx.chat.at(-1).mes);
    assert.equal(translated.length, 0);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables });
    assert.equal(h.service.view().selection.checks[0].name, '侦查');
});

test('migration persists before first send even if the skill UI has never opened', () => {
    const h = fixture();
    const old = { version: 1, enabled: true, skills: [{ id: 'a', name: '观察', value: 20 }] };
    h.ctx.chatMetadata[SKILL_SETTINGS_KEY] = old;
    h.ctx.chat.push({ mes: '开场' });
    let saved = 0;
    h.ctx.saveMetadataDebounced = () => saved++;
    assert.equal(h.service.settings().skills[0].modifier, 3);
    assert.equal(h.ctx.chatMetadata[SKILL_SETTINGS_KEY].version, 2);
    h.ctx.chatMetadata[SKILL_SETTINGS_KEY].skills[0].modifier = -4;
    assert.equal(h.service.settings().skills[0].modifier, -4);
    assert.equal(saved, 1);
    assert.deepEqual(h.service.settings().migrationSnapshot, old);
});

test('recent adoption reports read the corresponding MVU data without reply-edit or swipe restrictions', async () => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    const first = await h.parse(h.reply());
    await h.ctx.eventSource.emit('mag_before_message_update', { variables: first.variables }); h.data.set(1, first.variables);
    h.input.value = '开锁并观察'; await h.ctx.eventSource.emit('before', 'normal');
    const user = await h.commit();
    const req = h.reply();
    const variables = { stat_data: { 场景: { 回合: 2 } }, schema: {} };
    const payload = { 规则版本: 2, 请求ID: req.id, 待判定: [], 本轮处理: req.checks.map((c, i) => ({ 检定ID: c.id, 处理: i ? '未执行' : '采用检定', 说明: '按本轮实际行动处理' })) };
    await h.ctx.eventSource.emit('mag_command_parsed', variables, [{ op: 'add', path: '/随机指令工作台/技能判定', value: payload }], h.ctx.chat.at(-1).mes);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(3, variables);
    assert.deepEqual(h.service.recent().reports.map(r => r.处理), ['采用检定', '未执行']);
    h.input.value = '离开'; await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    assert.equal(h.ctx.chat.at(-1).extra.auto_random_input.skills.results.length, 0);
    h.reply();
    assert.equal(h.service.recent().turn.request.id, user.extra.auto_random_input.skills.request.id);
    assert.equal(h.service.recent().reports.length, 2);
    assert.equal(h.service.statistics().reduce((sum, s) => sum + s.adopted, 0), 1);
    h.ctx.chat[3].swipe_id = 1;
    assert.equal(h.service.recent().reports.length, 0);
    assert.equal(h.service.statistics().reduce((sum, s) => sum + s.adopted, 0), 0);
    h.ctx.chat[3].swipe_id = 0; h.ctx.chat[3].mes += '修改';
    assert.equal(h.service.recent().reports.length, 2);
});

test('changing dice during a cancelled draft uses the new die with the existing DC selection', async t => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    const { variables } = await h.parse(h.reply());
    await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(1, variables);
    const random = t.mock.method(Math, 'random', () => 0.5);
    h.input.value = '行动'; await h.ctx.eventSource.emit('before', 'normal');
    assert.equal(random.mock.callCount(), 2);
    h.ctx.chatMetadata[SKILL_SETTINGS_KEY].diceSides = 100;
    await h.ctx.eventSource.emit('before', 'normal');
    const message = await h.commit();
    assert.equal(message.extra.auto_random_input.skills.results.length, 2);
    assert.equal(message.extra.auto_random_input.skills.results[0].sides, 100);
    assert.equal(message.extra.auto_random_input.skills.results[0].result, 51);
    assert.equal(random.mock.callCount(), 4);
    assert.equal(message.mes.split('[随机指令工作台 · 技能检定协议 v2').length, 2);
});

test('regenerating a historical threshold batch restores the old rule once without changing its snapshot', async t => {
    const h = fixture(); await h.install();
    const legacy = { request: { id: 'legacy-request', diceSides: 20, mode: 'challenge', maxChecks: 1,
        skills: [{ id: 'old-lock', name: '撬锁', value: 13 }] },
        results: [{ skillId: 'old-lock', name: '撬锁', action: '打开旧门锁', sides: 20, value: 13, result: 12, passed: true }],
        diceSides: 20, source: null, issues: [] };
    const snapshot = JSON.stringify(legacy);
    h.ctx.chat.push({ is_user: true, mes: '历史行动', extra: { auto_random_input: { block: '', display: '', rolls: [], skills: legacy } } }, { mes: '旧回复' });
    const random = t.mock.method(Math, 'random', () => { throw Error('Historical batches must not reroll'); });
    await h.ctx.eventSource.emit('before', 'regenerate');
    assert.match(h.ctx.chat[0].mes, /旧版技能检定历史批次/);
    assert.match(h.ctx.chat[0].mes, /骰点 ≤ 技能值/);
    assert.match(h.ctx.chat[0].mes, /旧技能值 13/);
    const restoredText = h.ctx.chat[0].mes;
    await h.ctx.eventSource.emit('before', 'regenerate');
    assert.equal(h.ctx.chat[0].mes, restoredText);
    assert.equal(JSON.stringify(h.ctx.chat[0].extra.auto_random_input.skills), snapshot);
    assert.equal(random.mock.callCount(), 0);
});

test('regenerating an existing user message notifies HTML renderers after restoring its saved skill contract', async () => {
    const h = fixture();
    h.ctx.eventTypes.MESSAGE_UPDATED = 'updated';
    const lifecycle = [];
    h.ctx.updateMessageBlock = id => lifecycle.push(`render:${id}`);
    h.ctx.eventSource.on('updated', id => lifecycle.push(`updated:${id}`));
    await installSendHooks(() => h.ctx, () => {}, () => h.input, () => true, h.service);
    await h.ctx.eventSource.emit('before', 'normal');
    const message = await h.commit();
    const record = message.extra[SETTINGS_KEY];
    message.mes = '继续'; record.block = ''; record.display = '';
    await h.ctx.eventSource.emit('before', 'regenerate');
    assert.deepEqual(lifecycle, ['render:0', 'updated:0']);
    await h.ctx.eventSource.emit('before', 'regenerate');
    assert.deepEqual(lifecycle, ['render:0', 'updated:0']);
});

test('regeneration reuses the protocol left inside recall after a regex edits its example tags', async () => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal');
    const message = await h.commit();
    const record = message.extra[SETTINGS_KEY];
    message.mes = `以下是用户的本轮输入：\n<本轮用户输入>\n${message.mes}\n</本轮用户输入>\n<recall>已有召回</recall>`
        .replace(/<UpdateVariable>[\s\S]*?<\/UpdateVariable>/g, '');
    record.block = ''; record.display = '';
    const original = message.mes;
    await h.ctx.eventSource.emit('before', 'regenerate');
    assert.equal(message.mes, original);
    assert.equal(message.mes.split('[随机指令工作台 · 技能检定协议 v2]').length, 2);
});

test('skill and narrative buffers survive strict-schema user updates and a following AI omission without copying story history', async () => {
    const h = fixture(); await h.install();
    const { NARRATIVE_KEY, foldNarrative } = await import('../narrative.js');
    const turn = { turnId: 'joint-turn', newThreadId: 'joint-thread', baseRevision: foldNarrative([]).revision, candidates: [] };
    h.ctx.chat.push({ is_user: true, mes: '查看蓝签', extra: { [SETTINGS_KEY]: { narrative: turn } } });
    const reply = { mes: '他发现一枚蓝签。', swipe_id: 0, extra: {} };
    h.ctx.chat.push(reply);
    const report = { version: 1, turnId: turn.turnId, baseRevision: turn.baseRevision, uses: [], updates: [],
        newThread: { title: '蓝签来历', cause: '发现蓝签', question: '谁留下的？', evidence: reply.mes } };
    for (const event of ['mag_command_parsed_for_zod', 'mag_variable_update_ended_for_zod']) {
        h.ctx.eventSource.on(event, variables => {
            assert.deepEqual(Object.keys(variables.stat_data), ['场景']);
            variables.stat_data = { 场景: { ...variables.stat_data.场景 } };
        });
    }
    const firstVariables = { stat_data: { 场景: { 回合: 1 } } };
    await runMvuUpdate(h, firstVariables, [{ op: 'replace', path: '/随机指令工作台', value: {
        技能判定: { 待判定: [{ 技能名: '撬锁', DC: 15 }] }, 剧情回报: report,
    } }], reply.mes, { assistant: true });
    h.data.set(1, firstVariables);
    assert.equal(skillPacket(firstVariables).待判定[0].DC, 15);
    assert.deepEqual(firstVariables.stat_data.随机指令工作台.剧情回报, report);
    assert.deepEqual(reply.extra[NARRATIVE_KEY].swipes[0].report, report);
    assert.equal(foldNarrative(h.ctx.chat).threads.length, 1);
    const sourceHistory = structuredClone(reply.extra[NARRATIVE_KEY]);

    h.ctx.eventSource.on('sent', async id => {
        const variables = structuredClone(h.data.get(id - 1));
        await runMvuUpdate(h, variables, [], h.ctx.chat[id].mes);
        h.data.set(id, variables);
    });
    h.input.value = '尝试撬锁';
    await h.ctx.eventSource.emit('before', 'normal');
    const user = await h.commit();
    assert.equal(user.extra[SETTINGS_KEY].skills.results[0].dc, 15);
    assert.deepEqual(h.data.get(2).stat_data.随机指令工作台.剧情回报, report);
    assert.equal(skillPacket(h.data.get(2)).待判定[0].DC, 15);
    assert.deepEqual(reply.extra[NARRATIVE_KEY], sourceHistory);

    const laterReply = { mes: '门依然关着。', swipe_id: 0, extra: {} };
    h.ctx.chat.push(laterReply);
    const laterVariables = structuredClone(h.data.get(2));
    await runMvuUpdate(h, laterVariables, [], laterReply.mes, { assistant: true });
    h.data.set(3, laterVariables);
    assert.equal(h.service.view().selection.checks[0].dc, 15);
    assert.deepEqual(laterVariables.stat_data.随机指令工作台.剧情回报, report);
    assert.equal(laterReply.extra[NARRATIVE_KEY], undefined, 'inherited MVU data is not a fresh report by this reply');
    assert.deepEqual(reply.extra[NARRATIVE_KEY], sourceHistory);
    assert.equal(foldNarrative(h.ctx.chat).threads.length, 1);
});

test('user and direct update content equal to an earlier AI reply cannot clear its narrative history', async () => {
    const h = fixture();
    const { NARRATIVE_KEY, foldNarrative } = await import('../narrative.js');
    const turn = { turnId: 'same-text-turn', newThreadId: 'thread', baseRevision: foldNarrative([]).revision, candidates: [] };
    h.ctx.chat.push({ is_user: true, mes: '查看蓝签', extra: { [SETTINGS_KEY]: { narrative: turn } } });
    const body = '他发现一枚蓝签。';
    const report = { version: 1, turnId: turn.turnId, baseRevision: turn.baseRevision, uses: [], updates: [],
        newThread: { title: '蓝签来历', cause: '发现蓝签', question: '谁留下的？', evidence: body } };
    const history = { uid: 'same-text-reply', swipes: { 0: { report, actions: [{ type: 'pause', threadId: 'thread' }] } } };
    const reply = { mes: body, swipe_id: 0, extra: { [NARRATIVE_KEY]: structuredClone(history) } };
    h.ctx.chat.push(reply, { is_user: true, mes: body, extra: {} });
    let saves = 0;
    h.ctx.saveChat = async () => { saves++; };
    const variables = { stat_data: { 场景: { 回合: 1 }, 随机指令工作台: {
        技能判定: { 待判定: [{ 技能名: '撬锁', DC: 15 }] }, 剧情回报: report,
    } } };
    await runMvuUpdate(h, variables, [], body);
    assert.deepEqual(reply.extra[NARRATIVE_KEY], history);
    assert.equal(skillPacket(variables).待判定[0].DC, 15);
    assert.deepEqual(variables.stat_data.随机指令工作台.剧情回报, report);
    await runMvuUpdate(h, variables, [], body); // Direct processing also lacks the assistant-only hook.
    assert.deepEqual(reply.extra[NARRATIVE_KEY], history);
    assert.equal(saves, 0);
});

test('fresh user and direct narrative reports matching an older AI body do not allocate metadata or change the branch revision', async () => {
    const { NARRATIVE_KEY, foldNarrative } = await import('../narrative.js');
    for (const source of ['user', 'direct']) {
        const h = fixture();
        const turn = { turnId: 'old-turn', newThreadId: 'thread', baseRevision: foldNarrative([]).revision, candidates: [] };
        h.ctx.chat.push({ is_user: true, mes: '查看蓝签', extra: { [SETTINGS_KEY]: { narrative: turn } } });
        const reply = { mes: '他发现一枚蓝签。', swipe_id: 0 };
        h.ctx.chat.push(reply);
        if (source === 'user') h.ctx.chat.push({ is_user: true, mes: reply.mes, extra: {} });
        const originalReply = structuredClone(reply);
        const revision = foldNarrative(h.ctx.chat).revision;
        const report = { version: 1, turnId: turn.turnId, baseRevision: turn.baseRevision, uses: [], updates: [],
            newThread: { title: '蓝签来历', cause: '发现蓝签', question: '谁留下的？', evidence: reply.mes } };
        const variables = { stat_data: { 场景: { 回合: 1 } } };
        let saves = 0;
        h.ctx.saveChat = async () => { saves++; };
        await runMvuUpdate(h, variables, [{ op: 'replace', path: '/随机指令工作台/剧情回报', value: report }], reply.mes);
        assert.equal(reply.extra?.[NARRATIVE_KEY], undefined, `${source} processing cannot allocate story metadata`);
        assert.deepEqual(reply, originalReply);
        assert.equal(foldNarrative(h.ctx.chat).revision, revision, `${source} processing cannot change the visible branch revision`);
        assert.equal(variables.stat_data.随机指令工作台?.剧情回报, undefined);
        assert.equal(saves, 0);
    }
});

test('a narrative-only report is attached once at the assistant hook, after all-role restoration', async () => {
    const h = fixture();
    const { NARRATIVE_KEY, foldNarrative } = await import('../narrative.js');
    const turn = { turnId: 'report-only-turn', newThreadId: 'thread', baseRevision: foldNarrative([]).revision, candidates: [] };
    h.ctx.chat.push({ is_user: true, mes: '查看蓝签', extra: { [SETTINGS_KEY]: { narrative: turn } } });
    const reply = { mes: '他发现一枚蓝签。', swipe_id: 0, extra: {} };
    h.ctx.chat.push(reply);
    const report = { version: 1, turnId: turn.turnId, baseRevision: turn.baseRevision, uses: [], updates: [], newThread: null };
    let saves = 0;
    h.ctx.saveChat = async () => { saves++; };
    const variables = { stat_data: { 场景: { 回合: 1 } } };
    await runMvuUpdate(h, variables, [{ op: 'replace', path: '/随机指令工作台/剧情回报', value: report }], reply.mes);
    assert.equal(variables.stat_data.随机指令工作台, undefined);
    assert.equal(reply.extra[NARRATIVE_KEY], undefined);
    assert.equal(saves, 0);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables });
    assert.deepEqual(variables.stat_data.随机指令工作台, { 剧情回报: report });
    assert.deepEqual(reply.extra[NARRATIVE_KEY].swipes[0].report, report);
    assert.equal(saves, 1);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables });
    assert.equal(saves, 1);
});

test('a parsed narrative report cannot attach to a different swipe after schema restoration but before MVU write', async () => {
    const h = fixture();
    const { NARRATIVE_KEY, foldNarrative } = await import('../narrative.js');
    const turn = { turnId: 'turn', newThreadId: 'thread', baseRevision: foldNarrative([]).revision, candidates: [] };
    h.ctx.chat.push({ is_user: true, mes: '查看蓝签', extra: { [SETTINGS_KEY]: { narrative: turn } } });
    const reply = { mes: '他发现一枚蓝签。', swipe_id: 0, extra: {} };
    h.ctx.chat.push(reply);
    const report = {
        version: 1, turnId: turn.turnId, baseRevision: turn.baseRevision, uses: [], updates: [],
        newThread: { title: '蓝签来历', cause: '发现蓝签', question: '谁留下的？', evidence: '他发现一枚蓝签。' },
    };
    const variables = { stat_data: { 场景: { 回合: 1 } }, schema: {} };
    const commands = [{ op: 'replace', path: '/随机指令工作台/剧情回报', value: report }];
    await h.ctx.eventSource.emit('mag_command_parsed', variables, commands, reply.mes);
    assert.equal(commands.length, 0);
    await h.ctx.eventSource.emit('mag_variable_update_ended', variables);
    await h.ctx.eventSource.emit('mag_variable_update_ended_for_zod', variables);
    reply.swipe_id = 1;
    await h.ctx.eventSource.emit('mag_before_message_update', { variables });
    assert.deepEqual(foldNarrative(h.ctx.chat).threads, []);
    assert.equal(reply.extra[NARRATIVE_KEY]?.swipes?.[1], undefined);
    assert.equal(variables.stat_data.随机指令工作台?.剧情回报, undefined);
});

test('reparsed narrative edits clear stale reports but preserve actions on the same swipe', async () => {
    const h = fixture();
    const { NARRATIVE_KEY, foldNarrative } = await import('../narrative.js');
    const turn = { turnId: 'edit-turn', newThreadId: 'thread', baseRevision: foldNarrative([]).revision, candidates: [] };
    h.ctx.chat.push({ is_user: true, mes: '查看蓝签', extra: { [SETTINGS_KEY]: { narrative: turn } } });
    const report = { version: 1, turnId: turn.turnId, baseRevision: turn.baseRevision, uses: [], updates: [],
        newThread: { title: '蓝签来历', cause: '发现蓝签', question: '谁留下的？', evidence: '他发现一枚蓝签。' } };
    const actions = [{ type: 'pause', threadId: 'thread' }];
    const data = { uid: 'edited-reply', swipes: { 0: { report, actions }, 1: { report } } };
    const message = { mes: '他发现一枚蓝签。', swipe_id: 0, extra: { [NARRATIVE_KEY]: data } };
    h.ctx.chat.push(message);
    const parse = async commands => {
        const variables = { stat_data: { 场景: { 回合: 1 } }, schema: {} };
        await h.ctx.eventSource.emit('mag_command_parsed', variables, commands, message.mes);
        return variables;
    };
    const absent = await parse([]);
    message.swipe_id = 1;
    await h.ctx.eventSource.emit('mag_before_message_update', { variables: absent });
    assert.deepEqual(data.swipes[1].report, report);
    message.swipe_id = 0;
    await h.ctx.eventSource.emit('mag_before_message_update', { variables: await parse([]) });
    assert.deepEqual(data.swipes[0], { actions });
    data.swipes[0].report = report;
    const wrongTurn = await parse([{ op: 'replace', path: '/随机指令工作台/剧情回报',
        value: { ...report, turnId: 'old-turn' } }]);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables: wrongTurn });
    assert.deepEqual(data.swipes[0], { actions });
    assert.equal(wrongTurn.stat_data.随机指令工作台?.剧情回报, undefined);
});

test('skill adoption is saved on its exact reply swipe and inherited packets cannot duplicate it', async () => {
    const h = fixture(); await h.install();
    await h.ctx.eventSource.emit('before', 'normal'); await h.commit();
    const { variables: initial } = await h.parse(h.reply());
    await h.ctx.eventSource.emit('mag_before_message_update', { variables: initial }); h.data.set(1, initial);
    h.input.value = '尝试开锁'; await h.ctx.eventSource.emit('before', 'normal');
    const user = await h.commit();
    const request = h.reply();
    const reply = h.ctx.chat.at(-1);
    const variables = { stat_data: { 场景: {} }, schema: {} };
    const packet = { 规则版本: 2, 请求ID: request.id, 待判定: [],
        本轮处理: [{ 检定ID: user.extra[SETTINGS_KEY].skills.results[0].id, 处理: '采用检定' }] };
    await h.ctx.eventSource.emit('mag_command_parsed', variables,
        [{ op: 'replace', path: '/随机指令工作台/技能判定', value: packet }], reply.mes);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables }); h.data.set(3, variables);
    const data = reply.extra.auto_random_input_skill_reports.swipes['0'];
    assert.equal(data.requestId, request.id);
    assert.equal(data.reports[0].处理, '采用检定');
    assert.equal(h.service.statistics().reduce((sum, s) => sum + s.adopted, 0), 1);
    reply.swipe_id = 1;
    assert.equal(h.service.statistics().reduce((sum, s) => sum + s.adopted, 0), 0);
    const inherited = structuredClone(variables);
    await h.ctx.eventSource.emit('mag_command_parsed', inherited, [], reply.mes);
    await h.ctx.eventSource.emit('mag_before_message_update', { variables: inherited });
    assert.equal(h.service.statistics().reduce((sum, s) => sum + s.adopted, 0), 0);
    reply.swipe_id = 0;
    assert.equal(h.service.statistics().reduce((sum, s) => sum + s.adopted, 0), 1);
});
