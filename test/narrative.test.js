import assert from 'node:assert/strict';
import test from 'node:test';
import { SETTINGS_KEY } from '../core.js';
import { parseConfigFile, serializeConfigFile } from '../config-transfer.js';
import {
    NARRATIVE_KEY, checkConditions, foldNarrative, normalizeNarrativeConfig, prepareNarrativeTurn,
    effectiveNarrativeGroups, hasNarrativeSceneChanged, isRollHit, refreshNarrativeScene, rollOutcomeText, summarizeThreads, validateNarrativeReport,
} from '../narrative.js';

const rule = (id, commands, metadata, diceSides = 1) => ({
    id, name: id, enabled: true, diceSides, commands, commandMetadata: [metadata],
});
const state = () => ({ ...foldNarrative([]), ready: true, stat: {} });
const group = (id, rules) => ({ id, name: id, rules });
const settings = (...groups) => ({ enabled: true, stealthMode: false, groups });
const cfg = (extra = {}) => normalizeNarrativeConfig({
    enabled: true, threadsEnabled: true, longGroupId: 'long', sceneGroupId: 'scene',
    sceneRevision: 'market', sceneGroupRevision: 'market', ...extra,
});
const chosen = result => result.rolls.filter(roll => result.narrative.candidates.includes(roll.candidateId));

test('initial scene readings preserve bindings, and only a later valid change expires the scene group', () => {
    const ctx = { chatMetadata: {} };
    const config = cfg({ scenePath: 'stat_data.place' });
    const lists = settings(group('long', []), group('scene', []));
    const read = place => refreshNarrativeScene(ctx, config, { stat_data: { place } });
    const active = () => effectiveNarrativeGroups(lists, config).map(item => item.id);
    for (const unavailable of [null, undefined]) {
        assert.equal(hasNarrativeSceneChanged(unavailable, '市集'), false);
        read(unavailable);
        assert.equal(ctx.chatMetadata[NARRATIVE_KEY], undefined);
    }
    read('市集');
    assert.equal(ctx.chatMetadata[NARRATIVE_KEY].sceneValue, '市集');
    assert.equal(config.sceneRevision, 'market');
    assert.deepEqual(active(), ['long', 'scene']);
    config.scenePath = 'stat_data.location';
    config.sceneValue = null;
    const readLocation = location => refreshNarrativeScene(ctx, config, { stat_data: { location } });
    readLocation(0);
    readLocation(null);
    assert.equal(config.sceneValue, 0);
    assert.equal(config.sceneRevision, 'market');
    assert.deepEqual(active(), ['long', 'scene']);
    readLocation(1);
    assert.notEqual(config.sceneRevision, 'market');
    assert.deepEqual(active(), ['long']);
    const newRevision = config.sceneRevision;
    readLocation(1);
    assert.equal(config.sceneRevision, newRevision);
});

test('recent hits belong to the rolled group and retain the reasons for rejected narrative candidates', () => {
    const record = { groupId: 'long', narrative: {} };
    for (const groupId of ['scene', 'automatic', 'beat']) {
        for (const reason of ['selected', 'persistent']) {
            const roll = { groupId, reason, skipped: false };
            assert.equal(isRollHit(record, roll, groupId), true);
            assert.equal(isRollHit(record, roll, 'long'), false);
        }
    }
    const outcomes = { budget: '预算不足', conditions: '条件不满足或 MVU 未就绪', muted: '主题已屏蔽', blocked_topic: '主题已屏蔽',
        cooldown: '主题冷却中', duplicate_topic: '本轮主题重复', duplicate_thread: '本轮剧情线重复' };
    for (const [reason, label] of Object.entries(outcomes)) {
        const roll = { reason, skipped: false };
        assert.equal(isRollHit(record, roll, 'long'), false);
        assert.equal(rollOutcomeText(record, roll), label);
    }
    const selected = { reason: 'selected' };
    assert.equal(isRollHit(record, selected, 'long'), true);
    const suppressed = { ...record, narrative: { injected: false } };
    assert.equal(isRollHit(suppressed, selected, 'long'), false);
    assert.equal(rollOutcomeText(suppressed, selected), '已入选，发送时未注入');
    const plain = { groupId: 'long' };
    assert.equal(isRollHit(plain, { result: 2 }, 'long'), true);
    assert.equal(rollOutcomeText(plain, { result: 2 }), '命中第 2 条');
    assert.equal(isRollHit(plain, { skipped: true }, 'long'), false);
});

test('skill conditions match local outcomes, optional exact names and explicitly included passive checks', () => {
    const context = { ready: false, skills: { results: [
        { name: ' 交涉 ', passed: true, critical: 'success' }, { name: '侦查', passed: false, critical: null },
    ] }, passiveSkill: { name: '洞悉', passed: false, critical: 'failure', injected: false } };
    const match = (outcome, name, extra) => checkConditions([{ type: 'skill', outcome, skillName: name, ...extra }], context);
    assert.equal(match('critical_success', ''), true);
    assert.equal(match('pass', ' 交涉'), true);
    assert.equal(match('failure', '侦查'), true);
    assert.equal(match('critical_failure', ''), false);
    assert.equal(match('critical_failure', '洞悉', { includePassive: true }), true);
    assert.equal(match('failure', '洞悉', { includePassive: true }), true);
    assert.equal(match('pass', '涉'), false);
    assert.equal(checkConditions([{ type: 'skill', outcome: 'failure', includePassive: true }], {}), false);
});

test('long and scene groups share one event and detail slot, with only explicitly marked d1 persistent', () => {
    const lists = settings(
        group('long', [
            rule('rumor', ['码头传来脚步声。'], { effect: 'event', topic: 'clue' }),
            rule('coat', ['衣角有雨水。'], { effect: 'detail' }),
            rule('weather', ['今晚一直下雨。'], { persistent: true }),
        ]),
        group('scene', [
            rule('arrival', ['巡逻队到场。'], { effect: 'event' }),
            rule('lamp', ['灯影昏暗。'], { effect: 'detail', persistent: true }, 2),
        ]),
    );
    const result = prepareNarrativeTurn(lists, cfg(), state(), () => 0);
    assert.equal(result.rolls.length, 5);
    assert.equal(result.rolls.find(roll => roll.ruleId === 'weather').reason, 'persistent');
    assert.notEqual(result.rolls.find(roll => roll.ruleId === 'lamp').reason, 'persistent');
    assert.equal(chosen(result).filter(roll => roll.reason === 'selected' && roll.metadata.effect === 'event').length, 1);
    assert.equal(chosen(result).filter(roll => roll.reason === 'selected' && roll.metadata.effect === 'detail').length, 1);
    assert.equal(chosen(result).length, 3);
    assert.equal(prepareNarrativeTurn(lists, cfg({ sceneRevision: 'alley' }), state(), () => 0).rolls.length, 3);
});

test('blank, blocked, cooldown and failed conditions preserve original rolls without replacement', () => {
    const lists = settings(group('long', [
        rule('blank', ['', '不应补抽'], {}, 2),
        rule('blocked', ['屏蔽的线索', '不应补抽'], { topic: 'clue' }, 2),
        rule('cooldown', ['冲突', '不应补抽'], { topic: 'conflict' }, 2),
        rule('condition', ['城门打开', '不应补抽'], { conditions: [{ type: 'label', value: '城门' }] }, 2),
    ]));
    let calls = 0;
    const result = prepareNarrativeTurn(lists, cfg({ blockedTopics: { clue: 1 } }), {
        ...state(), cooldowns: { conflict: 1 },
    }, () => {
        calls++;
        return 0;
    });
    assert.equal(calls, 4);
    assert.deepEqual(result.rolls.map(({ result, reason }) => [result, reason]), [
        [1, 'blank'], [1, 'blocked_topic'], [1, 'cooldown'], [1, 'conditions'],
    ]);
    assert.deepEqual(chosen(result), []);
});

test('conditions read only typed MVU values, scene labels and matching thread status', () => {
    const context = {
        stat: { 场景: { 回合: [2, '说明'] } },
        ready: true, labels: ['码头'], threads: [{ id: 'ferry', status: 'active' }],
    };
    const comparison = { type: 'stat', path: 'stat_data.场景.回合', op: 'gte', value: 2 };
    assert.equal(checkConditions([
        comparison, { type: 'label', value: '码头' }, { type: 'thread', threadId: 'ferry', status: 'active' },
    ], context), true);
    assert.equal(checkConditions([comparison], { ...context, ready: false }), false);
    assert.equal(checkConditions([{ ...comparison, value: '2' }], context), false);
    assert.equal(checkConditions([{ ...comparison, op: 'ne', path: 'stat_data.场景.缺失' }], context), false);
    assert.equal(checkConditions([{ ...comparison, path: 'stat_data.场景.constructor' }], context), false);
    assert.equal(checkConditions([{ type: 'thread', threadId: 'ferry', status: 'paused' }], context), false);
});

const turnAt = (chat, id) => ({
    turnId: id, newThreadId: 'thread-' + id, baseRevision: foldNarrative(chat).revision, candidates: [],
});
const user = narrative => ({ is_user: true, extra: { [SETTINGS_KEY]: { narrative, rolls: [] } } });
const report = (turn, extra = {}) => ({
    version: 1, turnId: turn.turnId, baseRevision: turn.baseRevision, uses: [], updates: [], ...extra,
});
const newThread = title => ({ title, cause: '发现异常', question: '谁留下的？', evidence: '他捡起蓝签。' });
const reply = (uid, swipes, swipe_id = 0, mes = '他捡起蓝签。') => ({
    mes, swipe_id, extra: { [NARRATIVE_KEY]: { uid, swipes } },
});

test('group speakers share the new-thread cap, swipes and reload rebuild the visible branch', () => {
    const chat = [];
    const first = turnAt(chat, 'first');
    chat.push(user(first));
    const a = reply('speaker-a', { 0: { report: report(first, { newThread: newThread('蓝签') }) }, 1: {} });
    const b = reply('speaker-b', { 0: { report: report(first, { newThread: newThread('密函') }) } });
    chat.push(a, b);
    const original = foldNarrative(chat);
    assert.deepEqual(original.threads.map(thread => thread.title), ['蓝签']);
    a.swipe_id = 1;
    assert.deepEqual(foldNarrative(chat).threads.map(thread => thread.title), ['密函']);
    a.swipe_id = 0;
    assert.deepEqual(foldNarrative(JSON.parse(JSON.stringify(chat))), original);
    assert.deepEqual(foldNarrative([chat[0], reply('replacement', {}, 0)]).threads, []);
});

test('three active threads is a cap, and stale later turns cannot recreate a removed branch', () => {
    const chat = [];
    for (const name of ['a', 'b', 'c', 'd']) {
        const turn = turnAt(chat, name);
        chat.push(user(turn), reply('reply-' + name, { 0: { report: report(turn, { newThread: newThread(name) }) }, 1: {} }));
    }
    assert.deepEqual(foldNarrative(chat).threads.map(thread => thread.title), ['a', 'b', 'c']);
    chat[1].swipe_id = 1;
    assert.deepEqual(foldNarrative(chat).threads, []);
});

test('turn snapshots admit extra storylines and preserve them when the current cap is lowered', () => {
    const chat = [];
    for (const [i, cap] of [3, 3, 3, 4, null, 0].entries()) {
        const turn = {...turnAt(chat, String(i)), snapshot:cfg({activeThreadLimit:cap})};
        chat.push(user(turn), reply(String(i), {0:{report:report(turn,{newThread:newThread('线索' + i)})}}));
    }
    const s = {...state(), ...foldNarrative(chat, chat.length, {arcConfig:cfg({activeThreadLimit:1})})};
    assert.equal(s.threads.length, 5);
    const {narrative} = prepareNarrativeTurn(settings(),cfg({activeThreadLimit:1}),s);
    for (const thread of s.threads) assert.ok(narrative.prompt.includes(thread.id + '：' + thread.title));
    assert.deepEqual(foldNarrative(JSON.parse(JSON.stringify(chat))).threads,s.threads);
});

test('event and detail budgets allow unlimited and custom values, with independent topic and thread deduplication', () => {
    const rules = Array.from({length:14}, (_, i) => rule(String(i), ['行动'], {effect:i < 7 ? 'event' : 'detail', topic:'clue', threadId:'t'}));
    const s = {...state(), threads:[{id:'t',title:'旧线',status:'active',facts:[]}]};
    const select = config => prepareNarrativeTurn(settings(group('long',rules)), cfg(config), s, () => 0);
    const options = {eventBudget:null, detailBudget:5, dedupeTopics:false, dedupeThreads:false};
    assert.equal(chosen(select(options)).length,12);
    assert.equal(chosen(select({...options, detailBudget:null})).length,14);
    assert.equal(chosen(select({...options, quietNext:true})).length,5);
    for (const [key, reason] of [['dedupeTopics','duplicate_topic'],['dedupeThreads','duplicate_thread']]) {
        const result = select({...options,[key]:true});
        assert.equal(chosen(result).length,1);
        assert.ok(result.rolls.some(roll => roll.reason === reason));
    }
});

test('a long title cannot consume the entire thread summary or hide a later active line', () => {
    const threads = Array.from({length:3}, (_, i) => ({
        id:'thread-' + i, status:'active', title:i ? '调查' + i : '长'.repeat(4000),
        cause:'原因', question:'问题', facts:[],
    }));
    const summary = summarizeThreads(threads);
    assert.ok(summary.length <= 1500);
    assert.match(summary,/thread-2：调查2/);
    assert.match(summary,/thread-0：长/);
});

test('topic cooldown follows player-selected user turns and can be disabled during an existing cooldown', () => {
    const lists = settings(group('long',[rule('first', ['脚印'], {topic:'clue'})]));
    const config = cfg({topicCooldownTurns:4});
    const result = prepareNarrativeTurn(lists,config,state(),() => 0);
    const chat = [{is_user:true,extra:{[SETTINGS_KEY]:result}},{is_user:true}];
    const s = foldNarrative(chat);
    assert.equal(s.cooldowns.clue,3);
    assert.equal(prepareNarrativeTurn(lists,cfg({topicCooldownTurns:0}),s,() => 0).rolls[0].reason,'selected');
    assert.equal(foldNarrative(chat,chat.length,{arcConfig:cfg({topicCooldownTurns:1})}).cooldowns.clue,0);
});

test('currently effective scene, long-term and private auto groups are drawn once, gated by the master switch', () => {
    const lists = settings(...['long','scene','beat','auto'].map(id => group(id,[rule(id,[id],{})])));
    const config = cfg({arcEnabled:true});
    const s = {...state(), arcState:{beat:{sceneGroupId:'beat',preferTopics:[],reduceTopics:[]}}};
    const ids = (store, conf = config) => prepareNarrativeTurn(store,conf,s,() => 0).rolls.map(r => r.groupId);
    assert.deepEqual(ids({...lists,autoNarrativeGroupId:'auto'}),['long','beat','auto']);
    assert.deepEqual(ids({...lists,autoNarrativeGroupId:'beat'}),['long','beat']);
    assert.deepEqual(ids({...lists,autoNarrativeGroupId:'auto',enabled:false}),[]);
    assert.deepEqual(ids(lists,{...config,longGroupId:null,sceneGroupId:null}),['beat']);
    s.arcState.beat.sceneGroupId = 'long';
    assert.deepEqual(ids(lists),['long'], 'an explicit beat binding overrides the ordinary scene even when it reuses the long group');
    assert.deepEqual(ids(lists,{...config,arcEnabled:false,sceneGroupId:'long'}),['long']);
    s.arcState.beat.sceneGroupId = 'removed';
    assert.deepEqual(ids(lists),['long','scene']);
});

test('showing game mechanics removes backstage-only wording and supplies the requested beat title', () => {
    const s = {...state(),arcState:{beat:{id:'b',title:'第四幕',tone:'寻找旧证据',preferTopics:[],reduceTopics:[]}}};
    const prompt = value => prepareNarrativeTurn(settings(),cfg({arcEnabled:true, showMechanics:value}),s).narrative.prompt;
    assert.match(prompt(false),/正文不要播报骰点/);
    assert.match(prompt(false),/严禁在正文中提及幕次名称/);
    assert.doesNotMatch(prompt(true),/不要播报骰点|严禁在正文中提及|仅作幕后叙事参考/);
    assert.match(prompt(true),/第四幕/);
    assert.match(prompt(true),/寻找旧证据/);
});

test('wrong revisions reject reports and evidence must be in narrative text outside the MVU packet', () => {
    const turn = turnAt([], 'first');
    const claim = report(turn, { newThread: newThread('蓝签') });
    assert.equal(validateNarrativeReport({ ...claim, baseRevision: 'stale' }, turn, '他捡起蓝签。').valid, false);
    assert.equal(validateNarrativeReport(claim, turn, '他直接离开了。').newThread, null);
    const raw = '他直接离开了。\n<UpdateVariable>\n<JSONPatch>' +
        JSON.stringify([{ op: 'replace', path: '/随机指令工作台/剧情回报', value: claim }]) +
        '</JSONPatch>\n</UpdateVariable>';
    const chat = [user(turn), reply('unsupported-claim', { 0: { report: claim } }, 0, raw)];
    assert.deepEqual(foldNarrative(chat).threads, []);
});

const reportPackets = {
    'raw _.set': claim => `_.set('随机指令工作台.剧情回报', ${JSON.stringify(claim)});`,
    'raw _.assign': claim => `_.assign('随机指令工作台', ${JSON.stringify({ 剧情回报: claim })});`,
    'standalone JSONPatch': claim => `<JSONPatch>${JSON.stringify([
        { op: 'replace', path: '/随机指令工作台/剧情回报', value: claim },
    ])}</JSONPatch>`,
    'standalone JSON_Patch': claim => `<JSON_Patch>${JSON.stringify([
        { op: 'add', path: '/随机指令工作台/剧情回报', value: claim },
    ])}</JSON_Patch>`,
    'VariableUpdate wrapper': claim => `<VariableUpdate>_.set('随机指令工作台.剧情回报', ${JSON.stringify(claim)});</VariableUpdate>`,
};
for (const [format, encode] of Object.entries(reportPackets)) {
    test(`${format} cannot use its own report as narrative evidence`, () => {
        const turn = turnAt([], 'first');
        const claim = report(turn, { newThread: newThread('蓝签'), updates: [{
            threadId: 'existing', action: 'advance', fact: '蓝签已经登记。', evidence: '他捡起蓝签。',
        }] });
        const packet = encode(claim);
        const body = '他直接离开了。\n' + packet;
        const checked = validateNarrativeReport(claim, turn, body);
        assert.equal(checked.newThread, null);
        assert.deepEqual(checked.updates, []);
        assert.deepEqual(foldNarrative([user(turn), reply('self-evidence', { 0: { report: claim } }, 0, body)]).threads, []);
        for (const text of ['他捡起蓝签。\n' + packet, packet + '\n他捡起蓝签。']) {
            const supported = validateNarrativeReport(claim, turn, text);
            assert.deepEqual(supported.newThread, claim.newThread);
            assert.deepEqual(supported.updates, claim.updates);
        }
    });
}

test('raw MVU commands keep escaped strings and nested parentheses inside the command boundary', () => {
    const turn = turnAt([], 'escaped');
    const claim = report(turn, { newThread: {
        ...newThread('蓝签'), title: '他说 "停下 );"，又写下 \\ 和 _.set(。', cause: '反斜杠结尾\\',
    } });
    const packet = reportPackets['raw _.set'](claim);
    const comment = '// 他捡起蓝签。';
    const body = `他直接离开了。\n_.set('场景.计数', (1 + (2)));\n${packet}${comment}`;
    assert.equal(validateNarrativeReport(claim, turn, body).newThread, null);
    assert.deepEqual(validateNarrativeReport(claim, turn, body + '\n他捡起蓝签。').newThread, claim.newThread);
});

test('XML update boundaries ignore closing tags inside structured strings', () => {
    const turn = turnAt([], 'quoted-markup');
    const claim = report(turn, { newThread: {
        ...newThread('蓝签'), title: '字面量 </JSONPatch> 和 </UpdateVariable>，以及转义引号 "。',
    } });
    const patch = reportPackets['standalone JSONPatch'](claim);
    for (const packet of [patch, `<UpdateVariable><Analysis>Don't add a second update.</Analysis>${patch}</UpdateVariable>`]) {
        assert.equal(validateNarrativeReport(claim, turn, packet).newThread, null);
        assert.deepEqual(validateNarrativeReport(claim, turn, packet + '\n他捡起蓝签。').newThread, claim.newThread);
    }
});

const yamlTagText = '便条上写着 </JSONPatch> 和 </UpdateVariable>';
for (const [format, title, titleYaml, comment = ''] of [
    ['plain scalar', yamlTagText, `      title: ${yamlTagText}`],
    ['literal block scalar', yamlTagText, `      title: |-\n        ${yamlTagText}`],
    ['folded block scalar', yamlTagText, `      title: >-\n        ${yamlTagText}`],
    ['comments', '蓝签', `      title: 蓝签 # ${yamlTagText}`, `# ${yamlTagText}\n`],
    ['single-quoted scalar', "Don't " + yamlTagText + '\\', `      title: 'Don''t ${yamlTagText}\\'`],
]) {
    test(`YAML ${format} cannot end an update with a literal closing tag`, () => {
        const turn = turnAt([], 'yaml');
        const claim = report(turn, { newThread: { ...newThread(title), cause: '发现蓝签' } });
        const yaml = `${comment}- op: replace\n  path: /随机指令工作台/剧情回报\n  value:\n` +
            `    version: 1\n    turnId: ${turn.turnId}\n    baseRevision: ${turn.baseRevision}\n` +
            `    uses: []\n    updates: []\n    newThread:\n${titleYaml}\n` +
            '      cause: 发现蓝签\n      question: 谁留下的？\n      evidence: 他捡起蓝签。\n';
        for (const fenced of [false, true]) for (const wrapped of [false, true]) {
            const patch = '<JSONPatch>\n' + (fenced ? '```yaml\n' + yaml + '```\n' : yaml) + '</JSONPatch>';
            const packet = wrapped ? '<UpdateVariable>\n' + patch + '\n</UpdateVariable>' : patch;
            assert.equal(validateNarrativeReport(claim, turn, '他直接离开了。\n' + packet).newThread, null);
            assert.deepEqual(validateNarrativeReport(claim, turn, packet + '\n他捡起蓝签。').newThread, claim.newThread);
        }
    });
}

test('evidence remains exact prose without deleting ordinary JSON or joining across update commands', () => {
    const turn = turnAt([], 'prose');
    const claim = report(turn, { newThread: newThread('蓝签') });
    const ordinary = '纸上写着 {"记录":"他捡起蓝签。"}，旁边还有 _.settings(1) 和 obj.set(2)。';
    assert.deepEqual(validateNarrativeReport(claim, turn, ordinary).newThread, claim.newThread);
    for (const packet of [reportPackets['raw _.set'](claim), `<UpdateVariable>${JSON.stringify(claim)}</UpdateVariable>`]) {
        assert.equal(validateNarrativeReport(claim, turn, '他捡起' + packet + '蓝签。').newThread, null);
    }
});

test('portable v2 preserves slot and d100 metadata without carrying either form of thread reference', () => {
    const id = 'isolated-old-thread';
    const long = group('long', [
        rule('weather', ['小雨'], { effect: 'detail', topic: 'clue', threadId: id }),
        { ...rule('range', [], null, 100), ranges: [{
            range: '1-20', command: '送来电报',
            metadata: { conditions: [{ type: 'thread', threadId: id, status: 'active' }] },
        }] },
    ]);
    const portable = serializeConfigFile([long]);
    assert.ok(!portable.includes(id));
    const { randomGroups: [saved], formatVersion } = parseConfigFile(portable);
    assert.equal(formatVersion, 2);
    assert.equal(saved.rules[0].commandMetadata[0].effect, 'detail');
    assert.equal(saved.rules[0].commandMetadata[0].needsBinding, true);
    assert.equal(saved.rules[1].ranges[0].metadata.needsBinding, true);
    assert.equal(saved.rules[1].ranges[0].metadata.conditions[0].status, 'active');
});

test('an old scene candidate linked to a paused thread is filtered while its unrelated detail still applies', () => {
    const chat = [];
    const turn = turnAt(chat, 'first');
    chat.push(user(turn), reply('speaker', { 0: {
        report: report(turn, { newThread: newThread('蓝签') }),

    } }));
    chat[1].extra[NARRATIVE_KEY].swipes[0].actions = [{ type: 'pause', threadId: turn.newThreadId, baseRevision: foldNarrative(chat).revision }];
    const paused = { ...state(), ...foldNarrative(chat) };
    assert.equal(paused.threads[0].status, 'paused');
    const lists = settings(group('scene', [
        rule('thread-event', ['追查蓝签'], { threadId: turn.newThreadId, topic: 'clue' }),
        rule('detail', ['湿透的伞面'], { effect: 'detail' }),
    ]));
    const result = prepareNarrativeTurn(lists, cfg(), paused, () => 0);
    assert.equal(result.rolls[0].reason, 'thread_inactive');
    assert.deepEqual(chosen(result).map(item => item.command), ['湿透的伞面']);
});

test('manual corrections and pauses remain attached to their original reply and branch prefix', () => {
    const chat = [];
    const origin = turnAt(chat, 'origin');
    chat.push(user(origin), reply('origin-reply', { 0: {
        report: report(origin, { newThread: newThread('蓝签') }),
    } }));
    const followup = turnAt(chat, 'followup');
    const anchored = reply('followup-reply', { 0: {}, 1: {} });
    chat.push(user(followup), anchored);
    const actions = anchored.extra[NARRATIVE_KEY].swipes[0].actions = [];
    actions.push({ type: 'correct', target: 'question', fact: '蓝签应交给谁？',
        threadId: origin.newThreadId, baseRevision: foldNarrative(chat).revision });
    actions.push({ type: 'pause', threadId: origin.newThreadId, baseRevision: foldNarrative(chat).revision });
    const original = foldNarrative(chat);
    assert.equal(original.threads[0].question, '蓝签应交给谁？');
    assert.equal(original.threads[0].status, 'paused');
    assert.deepEqual(foldNarrative(JSON.parse(JSON.stringify(chat))), original);
    anchored.swipe_id = 1;
    assert.equal(foldNarrative(chat).threads[0].status, 'active');
    anchored.swipe_id = 0;
    assert.deepEqual(foldNarrative(chat), original);
    chat[1].mes += ' 门外下着雨。';
    const edited = foldNarrative(chat).threads[0];
    assert.equal(edited.status, 'active');
    assert.equal(edited.question, '谁留下的？');
});

test('the prepared narrative prompt gives a valid JSON Patch for the actual turn and candidates', () => {
    const lists = settings(group('long', [rule('clue', ['观察蓝签'], { topic: 'clue' })]));
    const result = prepareNarrativeTurn(lists, cfg(), state(), () => 0);
    const encoded = /数组示例[^：]*：(\[.*?\])。本插件的剧情回报操作/.exec(result.narrative.prompt)?.[1];
    assert.ok(encoded);
    const [operation] = JSON.parse(encoded);
    assert.equal(operation.op, 'add');
    assert.equal(operation.path, '/随机指令工作台/剧情回报');
    assert.equal(operation.value.turnId, result.narrative.turnId);
    assert.equal(operation.value.baseRevision, result.narrative.baseRevision);
    assert.deepEqual(operation.value.uses, result.narrative.candidates.map(candidateId => ({ candidateId, status: 'ignored' })));
    assert.match(result.narrative.prompt, /继续沿用卡的 _\.set 原语法/);
    assert.match(result.narrative.prompt, /本插件的剧情回报操作必须有 op、path、value 三个键，op 的值使用 add 或 replace[^。]*角色卡其他变量操作沿用原协议/);
    assert.match(result.narrative.prompt, /群聊中后续角色也必须单独回报/);
    assert.match(result.narrative.prompt, /不能引用其他角色的回复；前面角色已记录的新线不要重复提议/);
    assert.match(result.narrative.prompt, /不输出协议解释、自检、修正草稿或重复正文/);
    assert.match(result.narrative.prompt, /没有剧情变化时，uses 仍逐项填写，updates 为 \[\]，newThread 为 null/);
    assert.match(result.narrative.prompt, /<UpdateVariable><JSONPatch>合法 JSON 数组<\/JSONPatch><\/UpdateVariable>/);
});

test('deleting an earlier reply and reusing its index cannot resurrect dependent facts', () => {
    const chat = [];
    const origin = turnAt(chat, 'origin');
    chat.push(user(origin), reply('old-origin', { 0: {
        report: report(origin, { newThread: newThread('蓝签') }),
    } }));
    const followup = turnAt(chat, 'followup');
    chat.push(user(followup), reply('dependent', { 0: {
        report: report(followup, { updates: [{
            threadId: origin.newThreadId, action: 'advance', fact: '蓝签已经登记。', evidence: '他捡起蓝签。',
        }] }),
    } }));
    assert.equal(foldNarrative(chat).threads[0].facts.length, 1);
    chat.splice(1, 1);
    assert.deepEqual(foldNarrative(chat).threads, []);
    chat.splice(1, 0, reply('new-occupant', {}, 0, '他捡起蓝签。'));
    assert.deepEqual(foldNarrative(chat).threads, []);
    assert.deepEqual(foldNarrative(JSON.parse(JSON.stringify(chat))), foldNarrative(chat));
});
