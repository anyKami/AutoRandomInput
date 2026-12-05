import assert from 'node:assert/strict';
import test from 'node:test';
import { SETTINGS_KEY, activeGroup, createRule, normalizeSettings, processMessage } from '../core.js';
import { installSendHooks } from '../send.js';
import { NARRATIVE_KEY, normalizeNarrativeConfig } from '../narrative.js';
import { AUTO_ORACLE_KEY, autoOracleOwner, autoScene } from '../oracle-auto-state.js';

const user = mes => ({ is_user: true, is_system: false, mes, extra: {} });

test('a sent user swipe owns its snapshot and a repeated send reuses it', () => {
    const prior = { [SETTINGS_KEY]: { block:'old' } }, current = {};
    const message = { ...user('选择'), swipe_id:1, extra:prior, swipe_info:[{extra:prior},{extra:current}] };
    const settings = normalizeSettings(); settings.enabled = true;
    const record = {rolls:[],block:'',display:'',skills:{results:[{id:'new'}]}};
    const sent = processMessage([message], 0, settings, Math.random, record);
    assert.equal(current[SETTINGS_KEY]?.skills.results[0].id, 'new');
    assert.equal(sent.record, current[SETTINGS_KEY]);
    assert.equal(prior[SETTINGS_KEY].block, 'old');
    message.extra = {};
    assert.equal(processMessage([message], 0, settings), null);
});

function host() {
    const settings = normalizeSettings();
    settings.enabled = true;
    settings.includeRollResult = true;
    const rule = activeGroup(settings).rules[0];
    rule.diceSides = 6;
    rule.commands = Array.from({ length: 10 }, (_, i) => `剧情命令 ${i + 1}`);
    activeGroup(settings).rules.push(createRule('情绪', { diceSides: 4, commands: ['情绪命令', '', '', '其他情绪'] }));
    const listeners = new Map();
    const input = { value: '用户输入', notifications: 0, dispatchEvent() { this.notifications++; } };
    const saved = [];
    const updated = [];
    const rendered = new Set();
    const prompts = new Map();
    const ctx = {
        chat: [], extensionSettings: { [SETTINGS_KEY]: settings },
        eventTypes: { GENERATION_AFTER_COMMANDS: 'before', MESSAGE_SENT: 'sent', CHAT_CHANGED: 'chat', MESSAGE_UPDATED: 'updated',
            GENERATION_ENDED: 'end', GENERATION_STOPPED: 'stop', GROUP_WRAPPER_STARTED: 'group-start', GROUP_WRAPPER_FINISHED: 'group-end',
            GROUP_MEMBER_DRAFTED: 'group-member' },
        setExtensionPrompt(key, value, ...options) { prompts.set(key, { value, options }); },
        eventSource: {
            on(type, fn) { const list = listeners.get(type) ?? []; list.push(fn); listeners.set(type, list); },
            makeFirst(type, fn) { const list = listeners.get(type) ?? []; list.unshift(fn); listeners.set(type, list); },
            async emit(type, ...args) { for (const fn of [...(listeners.get(type) ?? [])]) await fn(...args); },
        },
        updateMessageBlock(id, message) {
            // The real host accesses getAttribute on the message's DOM node.
            if (!rendered.has(id)) throw new TypeError("Cannot read properties of undefined (reading 'getAttribute')");
            assert.equal(message, this.chat[id]);
            updated.push(id);
        },
        async saveChat() { saved.push(JSON.stringify(this.chat)); },
    };
    return { ctx, input, settings, saved, updated, rendered, prompts,
        install: () => installSendHooks(() => ctx, () => {}, () => input, id => rendered.has(id)),
        before: (type = 'normal', params = {}, dryRun = false) => ctx.eventSource.emit('before', type, params, dryRun),
        async commit(text = input.value) {
            input.value = '';
            const id = ctx.chat.push(user(text)) - 1;
            await ctx.eventSource.emit('sent', id);
            rendered.add(id);
            return ctx.chat[id];
        },
    };
}

test('deck retries and same-floor generations reuse the prepared card; direct sends use visible history', async t => {
    const h = host();
    const group = activeGroup(h.settings);
    group.rules = [createRule('牌库', { drawMode: 'deck', diceSides: 2, commands: ['蓝签', '抵达码头'], commandMetadata: [{ once: true }] })];
    const random = t.mock.method(Math, 'random', () => 0);
    await h.install();
    await h.before();
    const original = h.input.value;
    h.input.value = '用户输入';
    await h.before();
    assert.equal(h.input.value, original);
    const first = await h.commit();
    const rolls = structuredClone(first.extra[SETTINGS_KEY].rolls);
    await h.ctx.eventSource.emit('sent', 0);
    assert.equal(random.mock.callCount(), 1);
    const second = await h.commit('宿主直接发送');
    assert.equal(second.extra[SETTINGS_KEY].rolls[0].slotKey, 'slot:1');
    assert.equal(first.mes, '用户输入');
    h.ctx.chat.pop();
    for (const type of ['regenerate', 'swipe', 'continue']) await h.before(type);
    assert.equal(first.mes, original);
    assert.deepEqual(first.extra[SETTINGS_KEY].rolls, rolls);
    assert.equal(random.mock.callCount(), 2);
});

test('a chat automatic group reaches the prepared input and saved roll without changing the shared selection', async () => {
    const h = host(), manualId = h.settings.activeGroupId;
    const group = { id: 'chat-auto-group', name: '聊天自动配置', rules: [createRule('当前阶段', { diceSides: 1, commands: ['自动剧情指令'] })] };
    h.settings.groups.push(group);
    h.ctx.chatMetadata = { [AUTO_ORACLE_KEY]: { groupId: group.id, useGroup: true, ownerKey: autoOracleOwner(h.ctx) } };
    await h.install(); await h.before();
    assert.ok(h.input.value.includes('自动剧情指令'));
    const message = await h.commit();
    assert.equal(message.extra[SETTINGS_KEY].groupId, group.id);
    assert.equal(h.settings.activeGroupId, manualId);
});

for (const appendMode of [false, true]) test(`first MVU reading keeps the scene and ${appendMode ? 'appended rules' : 'dedicated group'} through send`, async t => {
    const h = host();
    const scene = activeGroup(h.settings);
    const makeRule = name => createRule(name, { diceSides: 1, commands: [name] });
    scene.rules = [makeRule('场景指令')];
    const autoRule = makeRule('自动指令');
    h.ctx.chat.push({ mes: '开场白', extra: {} });
    const config = normalizeNarrativeConfig({ enabled: true, scenePath: 'stat_data.place', sceneGroupId: scene.id,
        sceneRevision: 'bound', sceneGroupRevision: 'bound', eventBudget: null });
    const automatic = appendMode ? { appendMode, appendGroupId: scene.id, appendRules: [autoRule], appendSceneRevision: 'bound' }
        : { useGroup: true, groupId: 'auto', dedicatedScope: autoScene(h.ctx, config).scope };
    if (!appendMode) h.settings.groups.push({ id: 'auto', name: '自动', rules: [autoRule] });
    h.ctx.chatMetadata = { [NARRATIVE_KEY]: config, [AUTO_ORACLE_KEY]: { ...automatic, ownerKey: autoOracleOwner(h.ctx) } };
    let place = '市集';
    const original = Object.getOwnPropertyDescriptor(globalThis, 'Mvu');
    Object.defineProperty(globalThis, 'Mvu', { configurable: true, value: { getMvuData: () => ({ stat_data: { place } }) } });
    t.after(() => original ? Object.defineProperty(globalThis, 'Mvu', original) : delete globalThis.Mvu);
    await h.install();
    await h.before();
    const first = (await h.commit()).extra[SETTINGS_KEY];
    assert.equal(first.narrative.snapshot.sceneValue, '市集');
    assert.equal(first.narrative.sceneRevision, 'bound');
    assert.deepEqual(first.rolls.map(roll => roll.command), ['场景指令', '自动指令']);
    assert.equal(first.narrative.injected, true);
    place = '城门';
    const next = (await h.commit('继续')).extra[SETTINGS_KEY];
    assert.equal(next.narrative.snapshot.sceneValue, '城门');
    assert.notEqual(next.narrative.sceneRevision, 'bound');
    assert.deepEqual(next.rolls, []);
});

test('narrative sends only candidate text to chat and reuses its system prompt across grouped replies and replacement generations', async t => {
    const h = host();
    const { NARRATIVE_KEY } = await import('../narrative.js');
    const group = activeGroup(h.settings);
    group.rules = [createRule('线索', { diceSides: 1, commands: ['港口浮起一枚蓝签'] })];
    h.ctx.groupId = 'test-group';
    h.ctx.chat.push({ mes: '开场白', extra: {} });
    h.ctx.chatMetadata = { [NARRATIVE_KEY]: { enabled: true, threadsEnabled: true, longGroupId: group.id } };
    const original = Object.getOwnPropertyDescriptor(globalThis, 'Mvu');
    Object.defineProperty(globalThis, 'Mvu', { configurable: true, value: { getMvuData: () => ({ stat_data: {} }) } });
    t.after(() => original ? Object.defineProperty(globalThis, 'Mvu', original) : delete globalThis.Mvu);
    await h.install();
    const emit = (name, ...args) => h.ctx.eventSource.emit(name, ...args);
    const prompt = () => h.prompts.get('auto_random_input_narrative');
    await h.before();
    await emit('group-start', { selected_group: h.ctx.groupId, type: 'normal' });
    await emit('group-member', 1);
    await h.before();
    assert.match(h.input.value, /港口浮起一枚蓝签/);
    const sent = await h.commit();
    const { narrative } = sent.extra[SETTINGS_KEY];
    assert.ok(narrative.candidates.length);
    for (const id of [...narrative.candidates, narrative.turnId, narrative.newThreadId]) {
        assert.ok(!sent.mes.includes(id));
        assert.ok(prompt().value.includes(id));
    }
    assert.doesNotMatch(sent.mes, /剧情记录协议/);
    const snapshot = structuredClone(prompt());
    assert.deepEqual(snapshot.options, [1, 0, false, 0]);
    h.ctx.chat.push({ mes: '第一位回应', extra: {} });
    await emit('end');
    await emit('group-member', 2);
    await h.before();
    assert.deepEqual(prompt(), snapshot);
    await emit('group-end', { selected_group: h.ctx.groupId, type: 'normal' });
    assert.equal(prompt().value, '');
    for (const type of ['swipe', 'continue', 'regenerate']) {
        await h.before(type);
        assert.deepEqual(prompt(), snapshot);
        await emit('end');
        assert.equal(prompt().value, '');
    }
    // The host deletes the current batch and calls its wrapper directly with type "normal".
    h.ctx.chat.pop();
    await emit('group-start', { selected_group: h.ctx.groupId, type: 'normal' });
    await emit('group-member', 1);
    await h.before();
    assert.deepEqual(prompt(), snapshot);
    await emit('group-end', { selected_group: h.ctx.groupId, type: 'normal' });
    await h.before('swipe');
    await emit('stop');
    assert.equal(prompt().value, '');
    await h.before('swipe');
    await h.before('normal', {}, true);
    assert.equal(prompt().value, '');
    await h.before('swipe');
    await h.before('normal', { automatic_trigger: true });
    assert.equal(prompt().value, '');
    await h.before('swipe');
    h.ctx.chat = [];
    await emit('chat');
    assert.equal(prompt().value, '');
});

for (const withCandidate of [false, true]) test(withCandidate
    ? 'a rewritten draft does not reintroduce its removed candidates through the hidden protocol'
    : 'a turn without candidate commands still injects and accepts a narrative report', async t => {
    const h = host();
    const { NARRATIVE_KEY, foldNarrative } = await import('../narrative.js');
    const group = activeGroup(h.settings);
    group.rules = [createRule('线索', { diceSides: 1, commands: ['港口浮起一枚蓝签'] })];
    h.ctx.chat.push({ mes: '开场白', extra: {} });
    h.ctx.chatMetadata = { [NARRATIVE_KEY]: { enabled: true, threadsEnabled: true, longGroupId: withCandidate ? group.id : null } };
    const original = Object.getOwnPropertyDescriptor(globalThis, 'Mvu');
    Object.defineProperty(globalThis, 'Mvu', { configurable: true, value: { getMvuData: () => ({ stat_data: {} }) } });
    t.after(() => original ? Object.defineProperty(globalThis, 'Mvu', original) : delete globalThis.Mvu);
    await h.install();
    const prompt = () => h.prompts.get('auto_random_input_narrative').value;
    await h.before();
    assert.match(prompt(), /剧情记录协议/);
    const sent = await h.commit('用户输入');
    const { narrative } = sent.extra[SETTINGS_KEY];
    assert.equal(sent.mes, '用户输入');
    if (withCandidate) {
        assert.equal(narrative.candidates.length, 1);
        assert.equal(prompt(), '');
        await h.before('swipe');
        assert.equal(prompt(), '');
        return;
    }
    assert.deepEqual(narrative.candidates, []);
    assert.match(prompt(), /"uses":\[\]/);
    const report = {
        version: 1, turnId: narrative.turnId, baseRevision: narrative.baseRevision, uses: [], updates: [],
        newThread: { title: '蓝签来源', cause: '发现蓝签', question: '蓝签是谁遗留的？', evidence: '他捡起蓝签。' },
    };
    h.ctx.chat.push({ mes: '他捡起蓝签。', swipe_id: 0, extra: { [NARRATIVE_KEY]: { uid: 'reply', swipes: { 0: { report } } } } });
    assert.equal(foldNarrative(h.ctx.chat).threads[0]?.title, '蓝签来源');
});

test('legacy saved narrative blocks are restored for a swipe without also registering an extension prompt', async () => {
    const h = host();
    const text = '\n\n> **本轮指令**\n> [候选 old-id] 历史指令\n> 剧情记录协议 v1';
    const message = user('用户输入');
    message.extra[SETTINGS_KEY] = { block: '', display: '', narrative: { injected: true, fullBlock: text, fullDisplay: text, prompt: text } };
    h.ctx.chat.push(message, { mes: '历史回复' });
    await h.install();
    await h.before('swipe');
    assert.equal(message.mes, '用户输入' + text);
    assert.equal(h.prompts.get('auto_random_input_narrative').value, '');
});

test('director tone survives discarded candidates and replays the original beat on the same user turn without MVU', async () => {
    const {createArcFromTemplate,setArcBeat} = await import('../story-arc.js');
    const {NARRATIVE_KEY} = await import('../narrative.js');
    const h = host(), arc = createArcFromTemplate('slow_romance'), group = activeGroup(h.settings);
    group.rules = [createRule('日常',{diceSides:1,commands:['留意熟悉的书签']})];
    h.ctx.chatMetadata = {[NARRATIVE_KEY]:{enabled:true,arcEnabled:true,arc,longGroupId:group.id}};
    await h.install(); await h.before();
    assert.match(h.input.value,/书签/);
    const sent = await h.commit('用户输入');
    assert.equal(sent.extra[SETTINGS_KEY].narrative.injected,false);
    const prompt = () => h.prompts.get('auto_random_input_narrative').value;
    assert.ok(prompt().includes(arc.beats[0].tone)); assert.doesNotMatch(prompt(),/书签/);
    setArcBeat(h.ctx.chat,1,arc.beats[1].title,arc);
    await h.before('regenerate'); assert.ok(prompt().includes(arc.beats[0].tone));
    h.input.value = '继续'; await h.before(); assert.ok(prompt().includes(arc.beats[1].tone));
});

test('d100 reaches recall once, reuses its range snapshot on retries, and saves the same result', async t => {
    const h = host();
    const rule = activeGroup(h.settings).rules[0];
    rule.diceSides = 100;
    rule.ranges = [{ range: '1-14', command: '范围事件' }, { range: '15-31', command: '另一个事件' }];
    activeGroup(h.settings).rules = [rule];
    const random = t.mock.method(Math, 'random', () => 0.135);
    let recallInput;
    h.ctx.eventSource.on('before', () => { recallInput = h.input.value; });
    await h.install();
    await h.before();
    assert.ok(recallInput.includes('范围事件\n> （投掷结果：d100 = 14）'));
    rule.ranges[0] = { range: '1-100', command: '编辑后的事件' };
    await h.before();
    const message = await h.commit();
    await h.ctx.eventSource.emit('sent', 0);
    await h.before('regenerate');
    assert.equal(random.mock.callCount(), 1);
    assert.equal(message.extra[SETTINGS_KEY].rolls[0].range, '1-14');
    assert.equal(message.extra[SETTINGS_KEY].rolls[0].result, 14);
    assert.ok(!message.mes.includes('编辑后的事件'));
    assert.equal(JSON.parse(h.saved[0])[0].extra[SETTINGS_KEY].rolls[0].range, '1-14');
});

test('d100 uncovered outcomes pass unchanged through recall and repeated generation events', async t => {
    const h = host();
    const rule = activeGroup(h.settings).rules[0];
    rule.diceSides = 100;
    rule.ranges = [{ range: '1-89', command: '范围事件' }];
    activeGroup(h.settings).rules = [rule];
    const random = t.mock.method(Math, 'random', () => 0.995);
    await h.install();
    await h.before();
    assert.equal(h.input.value, '用户输入');
    h.input.value = `<本轮用户输入>${h.input.value}</本轮用户输入>\n<recall>记忆</recall>`;
    await h.before();
    const message = await h.commit();
    assert.equal(random.mock.callCount(), 1);
    assert.equal(message.extra[SETTINGS_KEY].rolls[0].result, 100);
    assert.equal(message.extra[SETTINGS_KEY].rolls[0].uncovered, true);
    assert.ok(!message.mes.includes('本轮指令'));
});

test('new messages are saved before the host creates their DOM nodes', async t => {
    const h = host();
    const errors = t.mock.method(console, 'error', () => {});
    await h.install();
    await h.before();
    const message = await h.commit();
    assert.equal(errors.mock.callCount(), 0);
    assert.deepEqual(h.updated, []);
    assert.equal(h.saved.length, 1);
    assert.ok(JSON.parse(h.saved[0])[0].extra[SETTINGS_KEY]);
    assert.ok(message.mes.includes('本轮指令'));
});

test('recall reads all independently rolled commands before building its result, without a second roll on save', async t => {
    const h = host();
    const values = [0.999, 0];
    t.mock.method(Math, 'random', () => { assert.ok(values.length, 'unexpected extra roll'); return values.shift(); });
    let recallInput;
    let recordedBeforeOtherListeners = false;
    // Register recall first, as when the database has already loaded.
    h.ctx.eventSource.on('before', () => {
        recallInput = h.input.value;
        h.input.value = `<本轮用户输入>\n${recallInput}\n</本轮用户输入>\n<recall>模拟召回</recall>`;
    });
    h.ctx.eventSource.on('sent', id => { recordedBeforeOtherListeners = !!h.ctx.chat[id].extra[SETTINGS_KEY]; });
    await h.install();
    await h.before();
    assert.ok(recallInput.includes('剧情命令 6\n> （投掷结果：d6 = 6）'));
    assert.ok(recallInput.includes('情绪命令\n> （投掷结果：d4 = 1）'));
    const message = await h.commit();
    assert.deepEqual(message.extra[SETTINGS_KEY].rolls.map(roll => roll.result), [6, 1]);
    assert.equal(values.length, 0);
    assert.equal(message.mes.split('剧情命令 6').length, 2);
    assert.ok(message.mes.indexOf('情绪命令') < message.mes.indexOf('</本轮用户输入>'));
    assert.ok(message.mes.indexOf('</本轮用户输入>') < message.mes.indexOf('<recall>'));
    assert.ok(!message.mes.includes('ARI:'));
    assert.equal(recordedBeforeOtherListeners, true);
    assert.equal(h.saved.length, 1);
});

test('cancelled sends and nested group generation reuse a prepared roll; duplicate events do not roll', async t => {
    const h = host();
    const random = t.mock.method(Math, 'random', () => 0);
    await h.install();
    await h.before();
    const prepared = h.input.value;
    await h.before();
    assert.equal(h.input.value, prepared);
    assert.equal(random.mock.callCount(), 2);
    assert.equal(h.saved.length, 0);
    await h.commit();
    await h.ctx.eventSource.emit('sent', 0);
    await h.before();
    assert.equal(random.mock.callCount(), 2);
    assert.equal(h.saved.length, 1);
});

test('empty outcomes remain empty after recall wraps the input and nested generation runs', async t => {
    const h = host();
    for (const rule of activeGroup(h.settings).rules) rule.commands[0] = '';
    const random = t.mock.method(Math, 'random', () => 0);
    await h.install();
    await h.before();
    h.input.value = `<本轮用户输入>${h.input.value}</本轮用户输入>\n<recall>记忆</recall>`;
    await h.before();
    const message = await h.commit();
    assert.equal(random.mock.callCount(), 2);
    assert.ok(message.extra[SETTINGS_KEY].rolls.every(roll => roll.skipped));
    assert.ok(!message.mes.includes('本轮指令'));
    assert.ok(!message.mes.includes('投掷结果'));
});

test('dry runs, automatic generation, regeneration, continuation and disabled or blank drafts are not prepared', async t => {
    const h = host();
    t.mock.method(Math, 'random', () => { throw new Error('must not roll'); });
    await h.install();
    for (const type of ['regenerate', 'continue', 'swipe', 'quiet', 'impersonate']) await h.before(type);
    await h.before('normal', {}, true);
    await h.before('normal', { automatic_trigger: true });
    h.settings.enabled = false;
    await h.before();
    assert.equal(h.input.value, '用户输入');
    h.settings.enabled = true;
    h.input.value = ' \n ';
    await h.before();
    assert.equal(h.input.value, ' \n ');
    assert.equal(h.input.notifications, 0);
    assert.equal(h.saved.length, 0);
});

test('host text transformations and settings changes do not reroll or append commands after recall', async t => {
    const h = host();
    const random = t.mock.method(Math, 'random', () => 0);
    await h.install();
    await h.before();
    const transformed = `<本轮用户输入>${h.input.value.replace('剧情命令 1', '宿主改写的命令')}</本轮用户输入><recall>记忆</recall>`;
    h.settings.enabled = false;
    const message = await h.commit(transformed);
    assert.equal(message.mes, transformed);
    assert.equal(message.extra[SETTINGS_KEY].block, '');
    assert.deepEqual(message.extra[SETTINGS_KEY].rolls.map(roll => roll.result), [1, 1]);
    assert.equal(random.mock.callCount(), 2);
});

test('switching chats discards pending results and script-created user messages still get a fresh roll', async t => {
    const h = host();
    const values = [0, 0, 0.999, 0.999];
    t.mock.method(Math, 'random', () => { assert.ok(values.length); return values.shift(); });
    await h.install();
    await h.before();
    h.ctx.chat = [];
    await h.ctx.eventSource.emit('chat');
    const message = await h.commit('另一聊天的脚本输入');
    assert.deepEqual(message.extra[SETTINGS_KEY].rolls.map(roll => roll.result), [6, 4]);
    assert.ok(message.mes.includes('剧情命令 6'));
    assert.ok(!message.mes.includes('剧情命令 1'));
});

test('history cleanup waits for an actual new message and preserves recall text', async () => {
    const h = host();
    const old = user('旧用户输入');
    h.ctx.chat.push(old);
    h.rendered.add(0);
    processMessage(h.ctx.chat, 0, h.settings, () => 0);
    old.mes += '\n<recall>旧召回</recall>';
    const before = old.mes;
    const notifications = [];
    h.ctx.eventSource.on('updated', id => {
        assert.ok(h.updated.includes(id));
        notifications.push(id);
    });
    await h.install();
    await h.before();
    assert.equal(old.mes, before);
    await h.commit();
    assert.equal(old.mes, '旧用户输入\n<recall>旧召回</recall>');
    assert.deepEqual(h.updated, [0]);
    assert.deepEqual(notifications, [0]);
});

test('unrendered history is cleaned and saved without refreshing absent DOM nodes', async t => {
    const h = host();
    const errors = t.mock.method(console, 'error', () => {});
    h.ctx.chat.push(user('较早的用户输入'));
    processMessage(h.ctx.chat, 0, h.settings, () => 0);
    await h.install();
    await h.before();
    await h.commit();
    assert.equal(errors.mock.callCount(), 0);
    assert.deepEqual(h.updated, []);
    assert.equal(h.ctx.chat[0].mes, '较早的用户输入');
    assert.equal(JSON.parse(h.saved[0])[0].mes, '较早的用户输入');
});

test('chat loading removes tracked old ARI wrappers and saves the migrated metadata once', async () => {
    const h = host();
    const display = '\n\n> **随机指令**\n> 保留命令';
    const block = `\n\n<!-- ARI:legacy -->${display}\n<!-- /ARI:legacy -->`;
    const message = user('原文' + block);
    message.extra[SETTINGS_KEY] = { block, display };
    h.ctx.chat.push(message);
    await h.install();
    assert.equal(message.mes, '原文' + display);
    assert.equal(message.extra[SETTINGS_KEY].block, display);
    assert.equal(h.saved.length, 1);
    await h.ctx.eventSource.emit('chat');
    assert.equal(h.saved.length, 1);
});

test('legacy sends do not create or persist narrative configuration', async () => {
    const h = host();
    h.ctx.chatMetadata = {};
    let writes = 0;
    h.ctx.saveMetadataDebounced = () => { writes++; };
    await h.install();
    await h.before();
    await h.commit();
    assert.deepEqual(h.ctx.chatMetadata, {});
    assert.equal(writes, 0);
    assert.equal(h.saved.length, 1);
});

test('narrative preparation keeps one immutable roll through retries and restores its original block on regeneration', async () => {
    const h = host();
    const { NARRATIVE_KEY } = await import('../narrative.js');
    const group = activeGroup(h.settings);
    group.rules = [createRule('线索', { diceSides: 2, commands: ['原命令', '另一命令'] })];
    h.ctx.chatMetadata = { [NARRATIVE_KEY]: { enabled: true, longGroupId: group.id } };
    await h.install();
    const originalRandom = Math.random;
    try {
        Math.random = () => 0;
        await h.before();
        const prepared = h.input.value;
        assert.match(prepared, /原命令/);
        group.rules[0].commands[0] = '更新后的命令';
        Math.random = () => 0.99;
        await h.before();
        assert.equal(h.input.value, prepared);
        const sent = await h.commit();
        const first = structuredClone(sent.extra[SETTINGS_KEY]);
        await h.ctx.eventSource.emit('sent', 0);
        assert.deepEqual(sent.extra[SETTINGS_KEY], first);
        h.input.value = '后续操作';
        await h.before();
        await h.commit();
        assert.equal(sent.mes, '用户输入');
        h.ctx.chat.pop();
        await h.before('regenerate');
        assert.equal(sent.mes, prepared);
        assert.deepEqual(sent.extra[SETTINGS_KEY].rolls, first.rolls);
    } finally {
        Math.random = originalRandom;
    }
});

test('a failed chat save leaves quiet-next and topic blocking for the successful retry', async t => {
    const h = host();
    const { NARRATIVE_KEY } = await import('../narrative.js');
    const group = activeGroup(h.settings);
    group.rules = [createRule('港口细节', {
        diceSides: 1, commands: ['雨水打湿斗篷'], commandMetadata: [{ effect: 'detail' }],
    })];
    const original = { enabled: true, longGroupId: group.id, quietNext: true, blockedTopics: { clue: 2 } };
    h.ctx.chatMetadata = { [NARRATIVE_KEY]: structuredClone(original) };
    let metadataWrites = 0;
    h.ctx.saveMetadataDebounced = () => { metadataWrites++; };
    await h.install();
    const failed = t.mock.method(console, 'error', () => {});
    const save = h.ctx.saveChat;
    h.ctx.saveChat = async () => { throw new Error('fixture write failure'); };
    await h.before();
    const sent = await h.commit();
    assert.equal(failed.mock.callCount(), 1);
    assert.deepEqual(h.ctx.chatMetadata[NARRATIVE_KEY], original);
    assert.equal(metadataWrites, 0);
    const originalTurn = structuredClone(sent.extra[SETTINGS_KEY].narrative);
    h.ctx.saveChat = save;
    await h.ctx.eventSource.emit('sent', 0);
    assert.deepEqual(sent.extra[SETTINGS_KEY].narrative, originalTurn);
    assert.equal(h.ctx.chatMetadata[NARRATIVE_KEY].quietNext, false);
    assert.deepEqual(h.ctx.chatMetadata[NARRATIVE_KEY].blockedTopics, { clue: 1 });
    assert.equal(metadataWrites, 1);
    await h.ctx.eventSource.emit('sent', 0);
    assert.equal(metadataWrites, 1);
});

test('continuing a saved narrative reply restores the snapshot without consuming a new user turn', async t => {
    const h = host();
    const { NARRATIVE_KEY } = await import('../narrative.js');
    const group = activeGroup(h.settings);
    group.rules = [createRule('港口细节', { diceSides: 2, commands: ['雨水打湿斗篷', '茶杯泛起白雾'] })];
    h.ctx.chatMetadata = { [NARRATIVE_KEY]: { enabled: true, longGroupId: group.id, blockedTopics: { clue: 2 } } };
    await h.install();
    await h.before();
    const sent = await h.commit();
    h.ctx.chat.push({ mes: '他来到港口。', extra: {}, swipe_id: 0 });
    const record = sent.extra[SETTINGS_KEY];
    const block = record.block;
    const snapshot = structuredClone(record.narrative);
    const rolls = structuredClone(record.rolls);
    sent.mes = sent.mes.replace(block, '');
    record.block = '';
    const random = t.mock.method(Math, 'random', () => { throw new Error('continuation must not roll'); });
    await h.before('continue');
    await h.before('continue');
    assert.equal(random.mock.callCount(), 0);
    assert.equal(sent.mes.split(block).length, 2);
    assert.deepEqual(record.narrative, snapshot);
    assert.deepEqual(record.rolls, rolls);
    assert.equal(h.ctx.chatMetadata[NARRATIVE_KEY].blockedTopics.clue, 1);
});
