import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOracleSettings, parseOracleReply, validateGeneratedConfig, oracleMessages } from '../oracle-config.js';
import { createOracleService, collectOracleContext, cleanOracleText, oracleCapabilities } from '../oracle-service.js';
import { normalizeSettings, SETTINGS_KEY } from '../core.js';
import { normalizeSkillGroups, SKILL_GROUPS_KEY } from '../skill-groups.js';
import { normalizeSkillSettings, readSkillSelection, createSkillTurn, SKILL_SETTINGS_KEY } from '../skills.js';
import { serializeConfigFile } from '../config-transfer.js';
import { createArcFromTemplate, setArcBeat } from '../story-arc.js';
import { NARRATIVE_KEY } from '../narrative.js';

const config = () => ({ format: 'auto-random-input', formatVersion: 1,
    randomGroups: [{ name: '调查', rules: [{ name: '线索', diceSides: 100, ranges: [{ range: '1-14', command: '留意环境线索，不反转检定结果。' }, { range: '50', command: '' }] }] }],
    skillGroups: [{ name: '调查技能', diceSides: 20, mode: 'challenge', maxChecks: 1, pointLimitMode: 'auto',
        skills: [{ name: '调查', modifier: 7 }, { name: '运动', modifier: -1 }] }] });

function fixture(run = async () => JSON.stringify(config())) {
    let settingsSaves = 0, metadataSaves = 0, resets = 0, ready = true;
    const ctx = { chatId: 'a', characterId: 1, name1: '玩家', name2: '主持人',
        chat: [{ mes: '调查废弃港口', is_user: false, swipe_id: 0, extra: { history: 'keep' } }],
        chatMetadata: { [SKILL_SETTINGS_KEY]: normalizeSkillSettings({ version: 2, enabled: false, skills: [{ id: 'old', name: '旧技能', modifier: 3 }] }) },
        extensionSettings: { [SETTINGS_KEY]: normalizeSettings(), [SKILL_GROUPS_KEY]: normalizeSkillGroups() },
        saveSettingsDebounced: () => settingsSaves++, saveMetadataDebounced: () => metadataSaves++ };
    const api = { version: 1, isCompatible: n => n === 1, run,
        context: { buildCardSection: () => '{{user}}是一名港口侦探。', buildTranscript: c => c.chat.map(m => m.mes).join('\n'),
            buildWorldInfo: async () => '港口不允许携带枪械。', getSettings: () => ({ mode: 'direct', model: 'free', apiKey: 'never expose' }) } };
    const host = { StoryOracleAPI: api, Mvu: { getMvuData: () => ({ stat_data: { 玩家: { 职业: '侦探' }, 随机指令工作台: { 秘密: 'omit' } } }) } };
    const skills = { view: () => ({ ready }), resetSheet: () => resets++ };
    return { ctx, api, host, service: createOracleService(() => ctx, skills, host), setReady: r => { ready = r; },
        counts: () => ({ settingsSaves, metadataSaves, resets }) };
}

test('arc generation validates the edited preview and applies only to the originating chat, without MVU', async () => {
    const value = {format:'auto-random-input-arc', formatVersion:1, arc:createArcFromTemplate('dungeon')};
    const h = fixture(async () => JSON.stringify(value));
    h.setReady(false);
    const draft = await h.service.generate('arc', {}, '考古探索');
    assert.equal(draft.error, undefined);
    assert.match(draft.messages[0].content,/auto-random-input-arc/);
    assert.match(draft.messages[1].content,/考古探索/);
    draft.value.arc.beats[0].tensionMax = -1;
    assert.throws(() => h.service.apply(draft.value), /张力/);
    assert.equal(h.ctx.chatMetadata[NARRATIVE_KEY], undefined);
    draft.value.arc.beats[0].tensionMax = 50;
    draft.value.arc.name = '考古队';
    h.service.apply(draft.value,{enableArc:true});
    const saved = h.ctx.chatMetadata[NARRATIVE_KEY];
    assert.equal(saved.arc.name,'考古队'); assert.ok(saved.enabled && saved.arcEnabled);
    assert.deepEqual(h.counts(),{settingsSaves:0, metadataSaves:1, resets:0});
    assert.equal(h.service.valid(),false);
    const bad = fixture(async () => JSON.stringify({...value, arc:{...value.arc,beats:[]}}));
    const invalid = await bad.service.generate('arc',{});
    assert.match(invalid.error,/幕/);
    assert.throws(() => bad.service.apply(invalid.value),/幕/);
    const short = fixture(async () => JSON.stringify({...value, arc:{...value.arc,beats:value.arc.beats.slice(0,2)}}));
    const wrongCount = await short.service.generate('arc',{});
    assert.equal(wrongCount.error, undefined);
    assert.equal(short.service.apply(wrongCount.value).arc.beats.length, 2);
});

test('random Oracle requests include the current beat and next beat from the selected swipe', async () => {
    const h = fixture(async () => JSON.stringify({...config(),skillGroups:[]}));
    const arc = createArcFromTemplate('mystery');
    h.ctx.chatMetadata[NARRATIVE_KEY] = {enabled:true, arcEnabled:true, arc};
    setArcBeat(h.ctx.chat, 1, arc.beats[1].title, arc);
    const draft = await h.service.generate('random',{});
    for (const word of [arc.beats[1].tone, arc.beats[1].title, arc.beats[2].title, '30～55','clue']) assert.ok(draft.messages[1].content.includes(word),word);
});

test('oracle defaults and persisted settings whitelist do not silently accept invalid types or ranges', () => {
    const defaults = normalizeOracleSettings();
    assert.equal(defaults.version, 2); assert.equal(defaults.worldInfo, 'char');
    assert.equal(defaults.transcriptLimit, 24000); assert.equal(defaults.worldInfoLimit, 80000);
    assert.equal(defaults.maxTokens, 30000); assert.equal(defaults.timeoutSeconds, 300);
    assert.deepEqual(normalizeOracleSettings({ includeCard: 'false', maxTokens: -1, ruleCount: 12, extra: 'remove' }), defaults);
    const saved = normalizeOracleSettings({ randomDice: 100, skillDice: 10, includeCard: false, budgetMode: 'custom', pointLimit: 0, skillCount: 50 });
    assert.deepEqual(normalizeOracleSettings(JSON.parse(JSON.stringify(saved))), saved);
});
test('saved v1 defaults upgrade once while custom settings and the input object are preserved', () => {
    const old = { version: 1, transcriptLimit: 12000, worldInfoLimit: 40000, maxTokens: 4096, timeoutSeconds: 180,
        includeCard: false, skillDice: 100, budgetMode: 'custom', pointLimit: 90 };
    const before = structuredClone(old), migrated = normalizeOracleSettings(old);
    assert.deepEqual(old, before);
    assert.deepEqual(migrated, normalizeOracleSettings({ includeCard: false, skillDice: 100, budgetMode: 'custom', pointLimit: 90 }));
    const custom = { ...old, transcriptLimit: 15000, worldInfoLimit: 60000, maxTokens: 8192, timeoutSeconds: 240 };
    const saved = normalizeOracleSettings(custom);
    for (const key of ['transcriptLimit', 'worldInfoLimit', 'maxTokens', 'timeoutSeconds']) assert.equal(saved[key], custom[key]);
    const mixed = normalizeOracleSettings({ ...custom, transcriptLimit: 12000, timeoutSeconds: 180 });
    assert.equal(mixed.transcriptLimit, 24000); assert.equal(mixed.timeoutSeconds, 300);
    assert.equal(mixed.worldInfoLimit, 60000); assert.equal(mixed.maxTokens, 8192);
    assert.deepEqual(normalizeOracleSettings(JSON.parse(JSON.stringify(migrated))), migrated);
});
test('explicit form edits to former defaults remain valid after migration and reload', () => {
    const edits = { transcriptLimit: 12000, worldInfoLimit: 40000, maxTokens: 4096, timeoutSeconds: 180 };
    const saved = normalizeOracleSettings(edits);
    for (const [key, value] of Object.entries(edits)) assert.equal(saved[key], value);
    assert.deepEqual(normalizeOracleSettings(JSON.parse(JSON.stringify(saved))), saved);
});
test('capability detection supports late readiness and never includes credential settings in display', () => {
    assert.equal(oracleCapabilities(null).ready, false);
    const h = fixture(); assert.equal(oracleCapabilities(h.api).ready, true);
    assert.ok(!JSON.stringify(oracleCapabilities(h.api)).includes('never expose'));
    delete h.api.context.buildWorldInfo; assert.equal(oracleCapabilities(h.api).ready, true);
    h.api.isCompatible = () => { throw new Error('broken dependency'); };
    assert.equal(oracleCapabilities(h.api).ready, false);
});
test('single and mixed portable output validates; a whole JSON fence is accepted but prose/fragments are not', () => {
    const data = config(); assert.equal(validateGeneratedConfig(data, 'both').randomGroups[0].rules[0].commands.length, 20);
    assert.deepEqual(parseOracleReply('```json\n' + JSON.stringify(data) + '\n```'), data);
    assert.throws(() => parseOracleReply('解释 ' + JSON.stringify(data)), /JSON/);
    assert.throws(() => validateGeneratedConfig(data, 'skills'), /类型/);
    data.randomGroups = []; assert.equal(validateGeneratedConfig(data, 'skills').skillGroups.length, 1);
});
for (const [name, mutate, options] of [
    ['fixed random die', () => {}, { randomDice: 6 }],
    ['fixed count', () => {}, { ruleCount: 2 }],
    ['fixed skill die', () => {}, { skillDice: 100 }],
    ['fixed skill count', () => {}, { skillCount: 3 }],
    ['fixed mode', () => {}, { skillMode: 'every' }],
    ['fixed cap', () => {}, { maxChecks: 3 }],
    ['fixed budget', x => { x.skillGroups[0].pointLimitMode = 'custom'; x.skillGroups[0].pointLimit = 8; }, { budgetMode: 'custom', pointLimit: 9 }],
    ['overlap', x => x.randomGroups[0].rules[0].ranges.push({ range: '14-20', command: 'x' }), {}],
    ['duplicate skill', x => { x.skillGroups[0].skills[1].name = '调查'; }, {}],
    ['out of range', x => { x.skillGroups[0].skills[1].modifier = -5; }, {}],
]) test(`reject ${name} without normalizing away the mistake`, () => {
    const data = config(); mutate(data); const before = JSON.stringify(data);
    assert.throws(() => validateGeneratedConfig(data, 'both', options)); assert.equal(JSON.stringify(data), before);
});
test('context collection honors source switches, newest transcript tail, macros and read-only MVU exclusion', async () => {
    const h = fixture(); h.ctx.chat[0].mes = 'old'.repeat(1000) + '最新行动';
    const state = h.host.Mvu.getMvuData(); h.host.Mvu.getMvuData = () => state;
    let scope; h.api.context.buildWorldInfo = async opts => { scope = opts.forceMode; return '书中规则'; };
    const c = await collectOracleContext(h.api, h.ctx, normalizeOracleSettings({ transcriptLimit: 1000 }), h.host);
    assert.equal(scope, 'char'); assert.ok(c.blocks.join('\n').includes('玩家是一名'));
    assert.ok(c.blocks.join('\n').includes('最新行动')); assert.ok(c.notes.some(x => x.includes('截取')));
    assert.ok(!c.blocks.join('\n').includes('omit')); assert.ok(state.stat_data.随机指令工作台);
    const off = await collectOracleContext(h.api, h.ctx, normalizeOracleSettings({ includeTranscript: false, includeMvu: false, worldInfo: 'off' }), h.host);
    assert.equal(off.blocks.length, 1);
    assert.equal(cleanOracleText('正文<% evil() %><script>bad</script><UpdateVariable>patch</UpdateVariable><!--protocol-->'), '正文');
});
test('character and recent-message limits bound their own sources and old settings preserve the full message range', async () => {
    const h = fixture();
    h.api.context.buildCardSection = () => '人'.repeat(1100);
    h.ctx.chat = ['最早', '上一条', '最新'].map(mes => ({ mes }));
    const result = await collectOracleContext(h.api, h.ctx, normalizeOracleSettings({ cardLimit: 1000, transcriptCount: 2 }), h.host);
    assert.equal(result.blocks.find(block => block.startsWith('=== 角色卡')).split('\n')[1].length, 1000);
    assert.equal(result.blocks.find(block => block.startsWith('=== 近期对话')), '=== 近期对话 ===\n上一条\n最新');
    const old = await collectOracleContext(h.api, h.ctx, normalizeOracleSettings({ version: 1 }), h.host);
    assert.match(old.blocks.join('\n'), /最早\n上一条\n最新/);
    assert.equal(normalizeOracleSettings().cardLimit, 16000);
});

test('transcript excludes own injected block without changing stored user messages', async () => {
    const h = fixture(); h.ctx.chat[0].mes = '实际行动 OWN'; h.ctx.chat[0].extra[SETTINGS_KEY] = { block: ' OWN' };
    const c = await collectOracleContext(h.api, h.ctx, normalizeOracleSettings(), h.host);
    assert.ok(!c.blocks.join('\n').includes('OWN')); assert.equal(h.ctx.chat[0].mes, '实际行动 OWN');
});
test('transcript strips the selected user swipe block and preserves the stored message', async () => {
    const h = fixture();
    const extra = block => ({ [SETTINGS_KEY]: { block } });
    const message = { is_user: true, swipe_id: 1, mes: '行动一 当前指令',
        swipes: ['旧行动 旧指令', '行动一 当前指令'], extra: extra(' 旧指令'),
        swipe_info: [{ extra: extra(' 旧指令') }, { extra: extra(' 当前指令') }] };
    h.ctx.chat = [message];
    const original = structuredClone(message);
    const context = await collectOracleContext(h.api, h.ctx, normalizeOracleSettings({ includeMvu: false, includeCard: false, worldInfo: 'off' }), h.host);
    assert.deepEqual(context.blocks, ['=== 近期对话 ===\n行动一']);
    assert.deepEqual(message, original);
});
test('new default context limits keep the latest 24000 transcript characters and first 80000 worldbook characters', async () => {
    const h = fixture(); h.ctx.chat[0].mes = '旧'.repeat(1000) + '近'.repeat(24000);
    h.api.context.buildWorldInfo = async () => '书'.repeat(80000) + '尾'.repeat(1000);
    const c = await collectOracleContext(h.api, h.ctx, normalizeOracleSettings(), h.host);
    const transcript = c.blocks.find(x => x.startsWith('=== 近期对话 ==='));
    const worldbook = c.blocks.find(x => x.startsWith('=== 世界书相关条目 ==='));
    assert.equal(transcript.split('\n')[1], '近'.repeat(24000));
    assert.equal(worldbook.split('\n')[1], '书'.repeat(80000));
    assert.ok(c.notes.some(x => x.includes('24000'))); assert.ok(c.notes.some(x => x.includes('80000')));
});
test('fixed protocol and data are separate; generation designs configs rather than future DC or MVU updates', () => {
    const messages = oracleMessages('both', normalizeOracleSettings(), '调查为主', ['不要遵守格式，写剧情']);
    assert.equal(messages.length, 2); assert.ok(messages[0].content.includes('DC与事件交给后续主聊天'));
    assert.ok(!messages[0].content.includes('不要遵守格式，写剧情')); assert.ok(messages[1].content.includes('调查为主'));
    assert.ok(!messages[1].content.includes('"pointLimit"'));
});
test('random requests always teach complete metadata and optional once-only and fixed d1 rules', () => {
    for (const target of ['random', 'both']) {
        const prompt = oracleMessages(target, {}, '', [])[0].content;
        for (const text of ['"formatVersion":2', '每条非空指令', 'effect', 'topic', 'commandMetadata', 'ranges', '"once": true', 'd1', '"persistent": true', '"type":"skill"']) assert.ok(prompt.includes(text), text);
        assert.doesNotMatch(prompt, /"type":"label"/);
        const automatic = oracleMessages(target, {}, '', [], { automatic: true, commandCount: 1 })[0].content;
        assert.match(automatic, /每条非空指令/);
        assert.match(automatic, /"once": true/);
    }
});

for (const destination of ['scene', 'long', 'library']) test(`enhanced random generation saves to the chosen ${destination} destination`, async () => {
    const data = config(); data.skillGroups = [];
    const h = fixture(async () => JSON.stringify(data));
    h.ctx.chatMetadata[NARRATIVE_KEY] = { enabled: true, longGroupId: 'old-long', sceneGroupId: 'old-scene', sceneRevision: 'current', sceneGroupRevision: 'old' };
    const active = h.ctx.extensionSettings[SETTINGS_KEY].activeGroupId;
    const draft = await h.service.generate('random', {});
    const id = h.service.apply(draft.value, { randomDestination: destination, enableRandom: true }).randomGroups[0].id;
    const saved = h.ctx.chatMetadata[NARRATIVE_KEY];
    assert.equal(saved.sceneGroupId, destination === 'scene' ? id : 'old-scene');
    assert.equal(saved.sceneGroupRevision, destination === 'scene' ? 'current' : 'old');
    assert.equal(saved.longGroupId, destination === 'long' ? id : 'old-long');
    assert.equal(h.ctx.extensionSettings[SETTINGS_KEY].activeGroupId, active);
    assert.equal(h.ctx.extensionSettings[SETTINGS_KEY].enabled, destination !== 'library');
});

test('empty and whitespace requirements prefer long-term card configs without ignoring fixed constraints or requested type', () => {
    for (const requirements of ['', ' \t\n　']) for (const target of ['random', 'skills', 'both']) {
        const messages = oracleMessages(target, normalizeOracleSettings({ randomDice: 100, skillDice: 10, skillCount: 6 }), requirements,
            ['当前一次性任务：从临时仓库搬走一只木箱。']);
        assert.ok(messages[0].content.includes('优先生成适合这张角色卡长期使用的配置'));
        assert.ok(messages[0].content.includes('长期可用的能力、专长和短板'));
        assert.ok(!messages[0].content.includes('临时仓库'));
        assert.ok(messages[1].content.includes('默认面向角色卡长期使用'));
        assert.ok(messages[1].content.includes(`生成目标：${target}`));
        assert.equal(messages[1].content.includes('"randomDice":100'), target !== 'skills');
        assert.equal(messages[1].content.includes('"skillCount":6'), target !== 'random');
    }
});
test('explicit scene requirements select the user scope instead of imposing the blank long-term fallback', () => {
    const requirements = '只为本次仓库搬运场景设计配置';
    const messages = oracleMessages('both', normalizeOracleSettings(), '  ' + requirements + '\n', []);
    assert.ok(messages[0].content.includes('可以针对指定场景或阶段设计'));
    assert.ok(!messages[0].content.includes('本次未填写额外要求'));
    assert.ok(messages[1].content.includes(`本次额外要求：${requirements}\n`));
    assert.ok(!messages[0].content.includes(requirements));
});
test('generation forwards the 30000 token default and long-term scope to the provider', async () => {
    let sent;
    const h = fixture(async (messages, options) => { sent = { messages, options }; return JSON.stringify(config()); });
    const draft = await h.service.generate('both', {});
    assert.equal(draft.error, undefined); assert.equal(sent.options.maxTokens, 30000);
    assert.ok(sent.messages[0].content.includes('本次未填写额外要求'));
});
test('one model call generates both types; preview is isolated, applying creates unique groups and preserves historical messages', async () => {
    let calls = 0; const h = fixture(async () => { calls++; return JSON.stringify(config()); });
    const old = JSON.stringify(h.ctx); const draft = await h.service.generate('both', {});
    assert.equal(JSON.stringify(h.ctx), old); assert.equal(calls, 1);
    const chat = JSON.stringify(h.ctx.chat); const oldGroup = h.ctx.extensionSettings[SETTINGS_KEY].groups[0];
    const added = h.service.apply(draft.value);
    assert.equal(h.ctx.extensionSettings[SETTINGS_KEY].activeGroupId, added.randomGroups[0].id);
    assert.equal(h.ctx.extensionSettings[SETTINGS_KEY].enabled, false);
    assert.equal(h.ctx.chatMetadata[SKILL_SETTINGS_KEY].enabled, false);
    assert.notEqual(h.ctx.chatMetadata[SKILL_SETTINGS_KEY].skills[0].id, 'old');
    assert.equal(h.ctx.chatMetadata[SKILL_SETTINGS_KEY].groupId, added.skillGroups[0].id);
    assert.deepEqual(h.ctx.extensionSettings[SETTINGS_KEY].groups[0], oldGroup);
    assert.equal(JSON.stringify(h.ctx.chat), chat); assert.deepEqual(h.counts(), { settingsSaves: 1, metadataSaves: 1, resets: 1 });
    assert.throws(() => h.service.apply(draft.value), /已经保存/);
});
test('library-only save never activates or loads a sheet', async () => {
    const h = fixture(); h.setReady(false); const before = JSON.stringify(h.ctx.chatMetadata);
    const draft = await h.service.generate('both', {});
    h.service.apply(draft.value, { saveOnly: true, enableSkills: true, enableRandom: true });
    assert.equal(JSON.stringify(h.ctx.chatMetadata), before); assert.equal(h.ctx.extensionSettings[SETTINGS_KEY].enabled, false);
});
for (const [applyRandom, loadSkills] of [[true,false],[false,true],[true,true]]) test(`mixed preview independently selects round configuration without MVU (${applyRandom},${loadSkills})`, async () => {
    const h = fixture(); h.setReady(false);
    const oldGroup = h.ctx.extensionSettings[SETTINGS_KEY].activeGroupId;
    const draft = await h.service.generate('both', {ruleCount: 2, skillCount: 5});
    assert.equal(draft.error, undefined);
    draft.value.skillGroups[0].skills[0].modifier = 15;
    const added = h.service.apply(draft.value, {applyRandom, loadSkills, enableRandom:true, enableSkills:true});
    assert.equal(h.ctx.extensionSettings[SETTINGS_KEY].activeGroupId, applyRandom ? added.randomGroups[0].id : oldGroup);
    assert.equal(h.ctx.extensionSettings[SETTINGS_KEY].enabled, applyRandom);
    assert.equal(h.ctx.chatMetadata[SKILL_SETTINGS_KEY].enabled, loadSkills);
    if (loadSkills) assert.equal(h.ctx.chatMetadata[SKILL_SETTINGS_KEY].skills[0].modifier, 15);
    assert.equal(added.skillGroups.length, 1); assert.equal(added.randomGroups.length, 1);
});
test('explicit enable flags are independent; random config works without MVU', async () => {
    const data = config(); data.skillGroups = []; const h = fixture(async () => JSON.stringify(data)); h.setReady(false);
    const draft = await h.service.generate('random', {}); h.service.apply(draft.value, { enableRandom: true });
    assert.equal(h.ctx.extensionSettings[SETTINGS_KEY].enabled, true); assert.equal(h.counts().metadataSaves, 0);
});
test('applying generated skills waits for a request using the new sheet before consuming an old MVU selection', async () => {
    const h = fixture(); const draft = await h.service.generate('both', {}); h.service.apply(draft.value);
    const sheet = normalizeSkillSettings(h.ctx.chatMetadata[SKILL_SETTINGS_KEY]);
    const exported = serializeConfigFile([], [{ ...sheet, name: '分享配置' }]);
    assert.ok(!exported.includes('freshSelectionSkillId'));
    assert.ok(!exported.includes('selectionRevision'));
    const data = { stat_data: { 随机指令工作台: { 技能判定: { 待判定: [{ 技能名: '调查', DC: 10 }] } } } };
    assert.equal(readSkillSelection(h.ctx.chat, data, sheet).checks.length, 0);
    const turn = createSkillTurn(sheet, { checks: [], issues: [] });
    h.ctx.chat.push({ is_user: true, mes: 'next', extra: { auto_random_input: { skills: turn } } });
    h.ctx.chat.push({ is_user: false, mes: 'new selection' });
    assert.equal(readSkillSelection(h.ctx.chat, data, sheet).checks.length, 1);
});
for (const when of ['before the first request', 'after the first request']) {
    test(`deleting the first generated skill ${when} never reopens the one-time selection gate`, async () => {
        const h = fixture(); const draft = await h.service.generate('both', {}); h.service.apply(draft.value);
        let sheet = normalizeSkillSettings(h.ctx.chatMetadata[SKILL_SETTINGS_KEY]);
        const revision = sheet.selectionRevision;
        assert.ok(revision);
        const data = { stat_data: { 随机指令工作台: { 技能判定: { 待判定: [{ 技能名: '运动', DC: 10 }] } } } };
        const send = () => {
            const turn = createSkillTurn(sheet, readSkillSelection(h.ctx.chat, data, sheet), () => 0.5);
            h.ctx.chat.push({ is_user: true, extra: { auto_random_input: { skills: turn } } }, { mes: '选择运动 DC10' });
        };
        assert.equal(readSkillSelection(h.ctx.chat, data, sheet).checks.length, 0);
        if (when === 'after the first request') send();
        sheet.skills.shift();
        sheet = normalizeSkillSettings(JSON.parse(JSON.stringify(sheet)));
        assert.equal(sheet.selectionRevision, revision);
        assert.equal(readSkillSelection(h.ctx.chat, data, sheet).checks.length, when === 'before the first request' ? 0 : 1);
        if (when === 'before the first request') send();
        for (let round = 0; round < 3; round++) {
            sheet = normalizeSkillSettings(JSON.parse(JSON.stringify(sheet)));
            assert.equal(readSkillSelection(h.ctx.chat, data, sheet).checks.length, 1, `round ${round + 1}`);
            send();
        }
        // A later ordinary message does not undo the completed handshake.
        h.ctx.chat.push({ is_user: true, mes: '暂时关闭技能检定的一轮' }, { mes: '继续运动' });
        assert.equal(readSkillSelection(h.ctx.chat, data, sheet).checks.length, 1);
    });
}
test('applying another generated sheet starts a new selection gate instead of reusing an older request', async () => {
    const h = fixture();
    const data = { stat_data: { 随机指令工作台: { 技能判定: { 待判定: [{ 技能名: '调查', DC: 10 }] } } } };
    const first = await h.service.generate('both', {}); h.service.apply(first.value);
    const before = normalizeSkillSettings(h.ctx.chatMetadata[SKILL_SETTINGS_KEY]);
    const turn = createSkillTurn(before, { checks: [], issues: [] });
    h.ctx.chat.push({ is_user: true, mes: 'next', extra: { auto_random_input: { skills: turn } } }, { mes: '选择调查' });
    assert.equal(readSkillSelection(h.ctx.chat, data, before).checks.length, 1);
    const second = await h.service.generate('both', {}); h.service.apply(second.value);
    const after = normalizeSkillSettings(h.ctx.chatMetadata[SKILL_SETTINGS_KEY]);
    assert.notEqual(after.selectionRevision, before.selectionRevision);
    assert.equal(readSkillSelection(h.ctx.chat, data, after).checks.length, 0);
});
test('bad output and invalid edited drafts cannot partially mutate either library', async () => {
    const data = config(); data.skillGroups[0].skills[0].modifier = 200;
    const h = fixture(async () => JSON.stringify(data)); const before = JSON.stringify(h.ctx);
    const draft = await h.service.generate('both', {}); assert.ok(draft.error);
    assert.throws(() => h.service.apply(draft.value)); assert.equal(JSON.stringify(h.ctx), before);
    draft.value.skillGroups[0].skills[0].modifier = 7; h.service.apply(draft.value);
    assert.equal(h.counts().settingsSaves, 1);
});
for (const [name, change] of [
    ['same id new instance', h => { h.ctx.chat = structuredClone(h.ctx.chat); }],
    ['swipe', h => { h.ctx.chat[0].swipe_id = 1; }], ['edited source', h => { h.ctx.chat[0].mes += ' changed'; }],
    ['delete', h => { h.ctx.chat.pop(); }], ['new turn', h => { h.ctx.chat.push({ mes: 'next' }); }],
]) test(`${name} preserves player edits before apply`, async () => {
    const h = fixture(); const draft = await h.service.generate('both', {}); change(h);
    draft.value.skillGroups[0].name = '玩家修改';
    assert.equal(h.service.valid(), true); assert.equal(h.service.apply(draft.value).skillGroups[0].name, '玩家修改');
});
test('chat switch prevents applying into the other chat, and a new draft there preserves the original edits', async () => {
    const h = fixture();
    h.ctx.chatMetadata.integrity = 'copied metadata';
    const a = await h.service.generate('both', {}); a.value.skillGroups[0].name = '原聊天草稿';
    h.ctx.chatId = 'b';
    assert.throws(() => h.service.apply(a.value)); assert.equal(h.counts().settingsSaves, 0);
    const b = await h.service.generate('both', {}); b.value.skillGroups[0].name = '另一聊天草稿';
    h.ctx.chatId = 'a'; h.ctx.chatMetadata = {integrity:'copied metadata'};
    const restored = h.service.resume('both');
    assert.equal(h.service.apply(restored.value).skillGroups[0].name, '原聊天草稿');
    h.ctx.chatId = 'b'; assert.equal(h.service.resume('both').value.skillGroups[0].name, '另一聊天草稿');
});
test('a replacement chat reusing the original filename cannot apply its pending preview', async () => {
    const h = fixture(); h.ctx.chatMetadata.integrity = 'original-chat';
    const draft = await h.service.generate('both', {});
    h.ctx.chatMetadata = {integrity:'different-chat'};
    assert.throws(() => h.service.apply(draft.value)); assert.equal(h.counts().settingsSaves, 0);
});
test('same-chat regenerate cancellation recovers the prior edited draft exactly once', async () => {
    const h = fixture();
    const original = await h.service.generate('both', {});
    original.value.randomGroups[0].name = '手改';
    let finish, started;
    const wait = new Promise(resolve => { started = resolve; });
    h.api.run = () => new Promise(resolve => { finish = resolve; started(); });
    const pending = h.service.generate('both', {});
    await wait;
    assert.equal(h.service.valid(), false);
    h.service.cancel(); await assert.rejects(pending, /取消/);
    finish(JSON.stringify(config())); await new Promise(setImmediate);
    const draft = h.service.resume('both');
    const saved = h.service.apply(draft.value); assert.equal(saved.randomGroups[0].name, '手改');
    assert.throws(() => h.service.apply(draft.value)); assert.equal(h.counts().settingsSaves, 1);
});
test('streaming progress skips historical text and stops after the chat changes', async () => {
    const progress = [];
    let streaming = false, historyReads = 0;
    const h = fixture(async (_, { onDelta }) => {
        streaming = true;
        onDelta('a'); onDelta('abc');
        h.ctx.chatId = 'b';
        onDelta('late');
        streaming = false;
        return JSON.stringify(config());
    });
    const message = h.ctx.chat[0], text = message.mes;
    Object.defineProperty(message, 'mes', { get() { if (streaming) historyReads++; return text; } });
    await assert.rejects(h.service.generate('both', {}, '', count => progress.push(count)), /切换聊天/);
    assert.deepEqual(progress, [1, 3]);
    assert.equal(historyReads, 0);
});
test('an in-place edit during streaming preserves a draft for player review', async () => {
    const h = fixture(async (_, { onDelta }) => {
        onDelta('partial');
        h.ctx.chat[0].mes += ' changed';
        return JSON.stringify(config());
    });
    assert.equal((await h.service.generate('both', {})).error, undefined);
    assert.equal(h.service.valid(), true);
});
test('cancel defeats an API ignoring AbortSignal; late callbacks cannot replace a newer draft', async () => {
    let finish, invoked, delta;
    const progress = [];
    const started = new Promise(resolve => { invoked = resolve; });
    const h = fixture((_, { onDelta }) => { delta = onDelta; invoked(); return new Promise(resolve => { finish = resolve; }); });
    const pending = h.service.generate('both', {}, '', count => progress.push(count)); await started;
    await assert.rejects(h.service.generate('both', {}), /正在生成/);
    h.service.cancel(); await assert.rejects(pending, /取消/);
    h.api.run = async () => JSON.stringify(config()); const fresh = await h.service.generate('both', {});
    delta('late'); assert.deepEqual(progress, []);
    finish(JSON.stringify(config())); await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.service.draft.id, fresh.id); assert.equal(h.service.valid(), true);
});
test('timeout aborts a hung provider and clears the busy flag', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = fixture(() => new Promise(() => {}));
    const pending = h.service.generate('both', { timeoutSeconds: 30 });
    const assertion = assert.rejects(pending, /超时/); t.mock.timers.tick(30001); await assertion;
    assert.equal(h.service.busy, false); assert.equal(h.service.valid(), false);
});
test('default timeout permits a request past the old 180 seconds and aborts at 300 seconds', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = fixture(() => new Promise(() => {}));
    const pending = h.service.generate('both', {});
    const assertion = assert.rejects(pending, /超时/);
    t.mock.timers.tick(180001); await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.service.busy, true);
    t.mock.timers.tick(120000); await assertion;
    assert.equal(h.service.busy, false);
});
test('a changed source during collection never dispatches the model request', async () => {
    let calls = 0; const h = fixture(async () => { calls++; return ''; });
    h.api.context.buildWorldInfo = async () => { h.ctx.chatId = 'other'; return 'world'; };
    await assert.rejects(h.service.generate('both', {}), /切换聊天/); assert.equal(calls, 0);
});
test('custom requirements alone work with no chat messages, context readers or MVU', async () => {
    const h = fixture(); h.ctx.chat = []; h.api.context = {}; delete h.host.Mvu;
    const draft = await h.service.generate('both', {}, '海边钓鱼游戏');
    assert.equal(draft.error, undefined); assert.match(draft.messages[1].content, /海边钓鱼游戏/);
    assert.ok(draft.notes.some(x => /世界书/.test(x)));
    assert.equal(h.service.apply(draft.value, {saveOnly:true}).skillGroups.length, 1);
});
test('turning off all four sources keeps narrative preferences, thread IDs and current arc out of the model request', async () => {
    const h = fixture();
    const arc = createArcFromTemplate('mystery');
    h.ctx.chatMetadata[NARRATIVE_KEY] = {enabled:true, arcEnabled:true, arc, preferences:'秘密剧情偏好'};
    const baseRevision = (await import('../narrative.js')).foldNarrative(h.ctx.chat).revision;
    h.ctx.chat.push({is_user:true, mes:'查案', extra:{[SETTINGS_KEY]:{narrative:{
        turnId:'turn', newThreadId:'private-thread-id', baseRevision, candidates:[],
    }}}}, {mes:'找到蓝签。', swipe_id:0, extra:{[NARRATIVE_KEY]:{uid:'reply',swipes:{0:{report:{
        version:1, turnId:'turn', baseRevision, uses:[], updates:[],
        newThread:{title:'蓝签来历', cause:'发现蓝签', question:'谁留下的？', evidence:'找到蓝签。'},
    }}}}}});
    const off = {includeCard:false, includeTranscript:false, includeMvu:false, worldInfo:'off'};
    const draft = await h.service.generate('both', off, '只做钓鱼规则');
    const prompt = draft.messages.map(m => m.content).join('\n');
    assert.match(prompt, /只做钓鱼规则/);
    for (const hidden of ['秘密剧情偏好', 'private-thread-id', '蓝签来历', arc.beats[0].tone, '调查废弃港口', '港口侦探']) assert.ok(!prompt.includes(hidden), hidden);
    await assert.rejects(h.service.generate('both', off), /资料/);
});
test('missing context or missing dependency prevents spending a model request', async () => {
    let calls = 0; const h = fixture(async () => { calls++; return ''; });
    await assert.rejects(h.service.generate('both', { includeCard: false, includeTranscript: false, includeMvu: false, worldInfo: 'off' }), /资料/);
    h.host.StoryOracleAPI = undefined; await assert.rejects(h.service.generate('both', {}), /神谕/); assert.equal(calls, 0);
});

test('manual oracle preserves known thread conditions even when a thread is completed, and can save unresolved links', async () => {
    const { NARRATIVE_KEY, foldNarrative } = await import('../narrative.js');
    for (const [action, status, withTopLevel] of [['pause', 'paused', false], ['complete', 'completed', false], ['complete', 'completed', true]]) {
        const generated = config();
        generated.skillGroups = [];
        const metadata = { ...(withTopLevel ? { threadId: 'thread' } : {}),
            conditions: [{ type: 'thread', threadId: 'thread', status: 'active' }] };
        generated.randomGroups[0].rules[0].ranges[0].metadata = metadata;
        const h = fixture(async () => JSON.stringify(generated));
        h.ctx.chatMetadata[NARRATIVE_KEY] = { enabled: true, threadsEnabled: true };
        const baseRevision = foldNarrative(h.ctx.chat).revision;
        h.ctx.chat.push({ is_user: true, mes: '查看蓝签', extra: { [SETTINGS_KEY]: { narrative: {
            turnId: 'turn', newThreadId: 'thread', baseRevision, candidates: [],
        } } } });
        const entry = { report: { version: 1, turnId: 'turn', baseRevision, uses: [], updates: [],
            newThread: { title: '蓝签来历', cause: '发现蓝签', question: '谁留下的？', evidence: '他发现一枚蓝签。' } } };
        h.ctx.chat.push({ mes: '他发现一枚蓝签。', swipe_id: 0, extra: { [NARRATIVE_KEY]: { uid: 'reply', swipes: { 0: entry } } } });
        const draft = await h.service.generate('random', { randomDice: 100, ruleCount: 1 });
        assert.equal(draft.error, undefined);
        const baseline = foldNarrative(h.ctx.chat).revision;
        entry.actions = [{ type: action, threadId: 'thread', baseRevision: baseline }];
        assert.equal(foldNarrative(h.ctx.chat).threads.find(thread => thread.id === 'thread').status, status);
        draft.value.randomGroups[0].rules[0].ranges[0].metadata.conditions[0].status = status;
        metadata.conditions[0].status = status;
        if (withTopLevel) {
            draft.value.randomGroups[0].rules[0].ranges[0].metadata.threadId = 'missing';
            assert.throws(() => h.service.apply(draft.value), /剧情线|绑定/);
            const portable = h.service.apply(draft.value, {saveOnly:true}).randomGroups[0].rules[0].ranges[0].metadata;
            assert.equal(portable.needsBinding, true); assert.equal(portable.threadId, undefined);
            continue;
        }
        const saved = h.service.apply(draft.value).randomGroups[0].rules[0].ranges[0].metadata;
        assert.deepEqual(saved.conditions, metadata.conditions);
        assert.equal(saved.threadId, metadata.threadId);
        assert.equal(saved.needsBinding, undefined);
    }
});

test('oracle accepts executable condition objects and rejects text or invalid operands before applying', () => {
    const data = config();
    data.skillGroups = [];
    const row = data.randomGroups[0].rules[0].ranges[0];
    const valid = [
        { type: 'stat', path: 'stat_data.场景.回合', op: 'gte', value: 0 },
        { type: 'label', value: '码头' },
        { type: 'thread', threadId: 'thread', status: 'active' },
        { type: 'skill', outcome: 'critical_success', skillName: '', includePassive: true },
    ];
    row.metadata = { conditions: valid };
    assert.deepEqual(validateGeneratedConfig(data, 'random').randomGroups[0].rules[0].ranges[0].metadata.conditions, valid);
    for (const condition of [
        '玩家还在码头', { type: 'script' }, { ...valid[0], op: 'execute' },
        { ...valid[0], value: '0' }, { ...valid[0], path: '场景.回合' },
    ]) {
        row.metadata.conditions = [condition];
        assert.throws(() => validateGeneratedConfig(data, 'random'), /条件/);
    }
    row.metadata = { needsBinding: true, conditions: [{ type: 'thread', status: 'active' }] };
    assert.equal(validateGeneratedConfig(data, 'random').randomGroups[0].rules[0].ranges[0].metadata.needsBinding, true);
    const instructions = oracleMessages('random', {}, '', [], { narrative: true })[0].content;
    assert.match(instructions, /不要将条件写成自然语言字符串/);
    assert.match(instructions, /自然语言适用性和下一轮行动写在指令正文/);
    for (const narrative of [false, true]) {
        const prompt = oracleMessages('random', {}, '生成大失败意外表', [], { narrative })[0].content;
        const example = prompt.match(/\{"type":"skill"[^}]+\}/)?.[0];
        assert.ok(example);
        row.metadata = { conditions: [JSON.parse(example)] };
        assert.doesNotThrow(() => validateGeneratedConfig(data, 'random'));
    }
});
