import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mountMetadataEditor } from '../narrative-ui.js';
import { SETTINGS_KEY, createGroup, normalizeSettings } from '../core.js';
import { NARRATIVE_KEY, foldNarrative, normalizeNarrativeConfig, prepareNarrativeTurn } from '../narrative.js';
import { mountNarrativePanel, visibleTurnReports } from '../narrative-panel.js';
import { AUTO_ORACLE_KEY, autoOracleOwner, autoScene, effectiveRandomSettings, selectRandomGroup } from '../oracle-auto-state.js';
import { inspectAutoDeck } from '../oracle-auto.js';
import { importConfigBundle, parseConfigFile, serializeConfigFile } from '../config-transfer.js';

test('editing an MVU comparison saves the current path and typed value without blur', t => {
    class Element extends EventTarget {
        constructor(tag) {
            super();
            this.tag = tag;
            this.children = [];
            this.attrs = {};
        }
        append(...children) { this.children.push(...children); }
        replaceChildren(...children) { this.children = children; }
        setAttribute(name, value) { this.attrs[name] = value; }
        setCustomValidity(value) { this.validationMessage = value; }
    }
    globalThis.document = { createElement: tag => new Element(tag) };
    globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
    t.after(() => { delete globalThis.document; delete globalThis.Option; });
    const root = new Element('div');
    let saved;
    mountMetadataEditor(root, () => ({ conditions: [{ type: 'stat', path: 'stat_data.', op: 'eq', value: '' }] }),
        metadata => { saved = metadata; });
    function find(node, label) {
        if (node.attrs?.['aria-label'] === label) return node;
        for (const child of node.children ?? []) {
            const item = find(child, label);
            if (item) return item;
        }
    }
    function edit(label, value, event) {
        const field = find(root, '条件 1 ' + label);
        assert.ok(field, label);
        field.value = value;
        field.dispatchEvent(new Event(event));
        return field;
    }
    edit('stat_data.路径', 'stat_data.场景.回合', 'input');
    edit('运算符', 'gte', 'change');
    edit('值类型', 'number', 'change');
    const value = edit('比较值', '0', 'input');
    assert.deepEqual(saved.conditions[0], { type: 'stat', path: 'stat_data.场景.回合', op: 'gte', value: 0 });
    assert.equal(value.validationMessage, '');
    edit('比较值', '', 'input');
    assert.equal(saved.conditions[0].value, '');
    assert.ok(value.validationMessage);
});

function metadataFixture(t, metadata, threads) {
    class Element extends EventTarget {
        constructor(tag) { super(); this.tag = tag; this.children = []; this.attrs = {}; }
        append(...children) { this.children.push(...children); }
        replaceChildren(...children) { this.children = children; }
        setAttribute(name, value) { this.attrs[name] = value; }
        setCustomValidity(value) { this.validationMessage = value; }
    }
    globalThis.document = { createElement: tag => new Element(tag) };
    globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
    t.after(() => { delete globalThis.document; delete globalThis.Option; });
    let root, saved = structuredClone(metadata);
    const reopen = () => {
        root = new Element('div');
        mountMetadataEditor(root, () => saved, value => { saved = value; }, { getThreads: () => threads });
    };
    const find = (node, matches) => {
        if (matches(node)) return node;
        for (const child of node.children ?? []) { const found = find(child, matches); if (found) return found; }
    };
    const field = label => find(root, node => node.attrs?.['aria-label'] === label);
    reopen();
    return { reopen, field, saved: () => saved,
        warning: () => find(root, node => node.tag === 'p' && /重新.*绑定/.test(node.textContent ?? '')),
        edit(label, value) { const input = field(label); assert.ok(input, label); input.value = value; input.dispatchEvent(new Event('change')); },
    };
}

test('the metadata editor saves the outcome, optional skill name and passive opt-in', t => {
    const h = metadataFixture(t, { conditions: [{ type: 'label', value: '港口' }] }, []);
    assert.ok(h.field('条件 1 类型').children.some(option => option.value === 'skill'));
    h.edit('条件 1 类型', 'skill');
    h.edit('条件 1 检定结果', 'failure');
    const name = h.field('条件 1 留空匹配任意技能');
    name.value = '侦查'; name.dispatchEvent(new Event('input'));
    const passive = h.field('条件 1 包含被动暗骰');
    passive.checked = true; passive.dispatchEvent(new Event('change'));
    h.reopen();
    assert.deepEqual(h.saved().conditions, [{ type: 'skill', outcome: 'failure', skillName: '侦查', includePassive: true }]);
    assert.equal(h.field('条件 1 包含被动暗骰').checked, true);
});

for (const status of ['paused', 'completed']) for (const topFirst of [true, false]) {
    test(`imported ${status} condition can be rebound without adding an active-thread link (${topFirst ? 'association first' : 'condition first'})`, t => {
        const source = createGroup('仅有剧情线条件');
        const rule = source.rules[0]; rule.diceSides = 1; rule.commands[0] = '按条件描写后续气氛';
        rule.commandMetadata[0] = { effect: 'detail', conditions: [{ type: 'thread', threadId: 'old-thread', status }] };
        const settings = normalizeSettings({enabled:true});
        const imported = importConfigBundle(parseConfigFile(serializeConfigFile([source])), settings, { groups: [] }).randomGroups[0];
        const threads = [{ id: 'current-thread', title: '当前剧情线', status, cause: '起因', question: '问题', facts: [] }];
        const h = metadataFixture(t, imported.rules[0].commandMetadata[0], threads);
        assert.notEqual(h.field('剧情线').value, '', 'Unresolved imports must not look already unlinked.');
        const chooseAssociation = () => h.edit('剧情线', '');
        const chooseCondition = () => h.edit('条件 1 剧情线', 'current-thread');
        (topFirst ? chooseAssociation : chooseCondition)();
        assert.equal(h.saved().needsBinding, true);
        (topFirst ? chooseCondition : chooseAssociation)();
        assert.equal(h.saved().needsBinding, undefined);
        assert.equal(h.saved().threadId, undefined);
        assert.equal(h.saved().conditions[0].threadId, 'current-thread');
        assert.equal(h.warning().hidden, true);
        imported.rules[0].commandMetadata[0] = h.saved();
        const result = prepareNarrativeTurn(settings, normalizeNarrativeConfig({ enabled: true, longGroupId: imported.id }),
            { ...foldNarrative([]), ready: true, stat: {}, threads }, () => 0);
        assert.equal(result.rolls[0].reason, 'selected');
    });
}

test('top-level rebinding preserves independent condition targets and subsequent edits', t => {
    const threads = [{ id: 'active', title: '正在推进', status: 'active' }, { id: 'other', title: '另一条线', status: 'completed' }];
    const h = metadataFixture(t, { needsBinding: true, conditions: [{ type: 'thread', status: 'active' }] }, threads);
    h.edit('剧情线', 'active');
    h.edit('条件 1 剧情线', 'other');
    h.edit('条件 1 剧情线状态', 'completed');
    assert.equal(h.saved().threadId, 'active');
    assert.deepEqual(h.saved().conditions, [{ type: 'thread', threadId: 'other', status: 'completed' }]);
    assert.equal(h.saved().needsBinding, undefined);
    assert.equal(h.warning().hidden, true);
});

test('reopening incomplete rebinding requires an explicit association choice and never autofills conditions', t => {
    const threads = [{ id: 'active', title: '正在推进', status: 'active' }];
    const h = metadataFixture(t, { needsBinding: true, conditions: [{ type: 'thread', status: 'active' }] }, threads);
    h.edit('剧情线', 'active');
    assert.equal(h.saved().conditions[0].threadId, undefined);
    assert.equal(h.saved().needsBinding, true);
    h.reopen();
    assert.notEqual(h.field('剧情线').value, 'active');
    h.edit('条件 1 剧情线', 'active');
    assert.equal(h.saved().needsBinding, true);
    h.edit('剧情线', 'active');
    assert.equal(h.saved().needsBinding, undefined);
});

function panelFixture(t) {
    const document = Object.assign(new EventTarget(), { activeElement: null, createTextNode: textContent => ({ textContent }) });
    class Element extends EventTarget {
        constructor(tag) {
            super();
            this.tagName = tag.toUpperCase();
            this.children = [];
            this.attrs = {};
            this.dataset = {};
            this.scrollTop = 0;
            this.classList = { add() {} };
        }
        append(...children) { this.children.push(...children); }
        replaceChildren(...children) { this.children = children; }
        setAttribute(name, value) { this.attrs[name] = value; }
        querySelectorAll() { return this.all(node => node.dataset?.storyDetails); }
        all(filter) { return this.children.flatMap(node => [ ...(filter(node) ? [node] : []), ...(node.all?.(filter) ?? []) ]); }
        contains(node) { return node === this || this.all(child => child === node).length > 0; }
        focus() { document.activeElement = this; }
    }
    document.createElement = tag => new Element(tag);
    globalThis.document = document;
    globalThis.Option = class { constructor(text, value) { Object.assign(this, { text, value }); } };
    t.after(() => { delete globalThis.document; delete globalThis.Option; });
    const panel = new Element('div');
    const groups = ['A','B'].map(id => ({ id, name: id === 'B' ? '完整场景配置组名称·隔离验证' : id, rules: [
        { name: '线索', diceSides: 1, commands: ['蓝签 ' + id], enabled: true },
    ] }));
    const store = { groups, activeGroupId: 'A', enabled: true };
    const chat = [];
    const turn = { turnId:'turn', baseRevision:foldNarrative(chat).revision, newThreadId:'thread', candidates:['candidate'], injected:true };
    const report = { version:1, turnId:turn.turnId, baseRevision:turn.baseRevision, uses:[{candidateId:'candidate',status:'adopted'}],
        updates:[], newThread:{ title:'蓝签', cause:'发现蓝签', question:'谁留下的？', evidence:'他捡起蓝签。' } };
    chat.push({is_user:true, extra:{[SETTINGS_KEY]:{narrative:turn,rolls:[
        {candidateId:'candidate',ruleName:'回访',result:1,sides:1,reason:'selected',command:'追查蓝签'},
        {candidateId:'unconfirmed',ruleName:'纸张',result:1,sides:1,reason:'selected',command:'追查蓝签'},
    ]}}}, ...[1,2].map(uid => ({mes:'他捡起蓝签。',swipe_id:0,extra:{[NARRATIVE_KEY]:{uid,swipes:{0:{report},1:{report:{...report,turnId:'stale'}}}}}})));
    let ctx = { chatId:'chat-a', groupId:'group', characterId:1, chat, chatMetadata:{}, extensionSettings:{[SETTINGS_KEY]:store}, saveChat() { saved++; } };
    let saved = 0, opened = 0;
    const api = mountNarrativePanel({ querySelector: () => panel }, () => ctx, () => {}, {openAutoSettings: () => { opened++; }});
    const button = text => panel.all(node => node.tagName === 'BUTTON' && node.textContent === text)[0];
    const field = name => panel.all(node => node.attrs?.['aria-label'] === name)[0];
    const action = text => { const item = button(text); assert.ok(item, text); item.dispatchEvent(new Event('click')); };
    const set = (name, value, event = 'change') => {
        const item = field(name); assert.ok(item, name); item.value = value; item.dispatchEvent(new Event(event)); return item;
    };
    return { ctx, panel, api, chat, report, store, field, set, action, button, document, saved: () => saved, opened: () => opened,
        cfg: () => ctx.chatMetadata[NARRATIVE_KEY], setConfig: values => { ctx.chatMetadata[NARRATIVE_KEY] = values; api.refresh(); }, changeSpeaker: () => { ctx.characterId++; api.refresh(); }, swap: () => { ctx = {...ctx,chatId:'chat-b',chatMetadata:{}}; api.refresh(); }};
}

test('selecting a random-tab group keeps the dedicated narrative deck and its home badge', t => {
    const h = panelFixture(t);
    h.setConfig({ enabled: true, sceneRevision: 'market' });
    const deck = createGroup('自动专用组', { rules: [{ name: '神谕牌', drawMode: 'deck', diceSides: 1, commands: ['发现印记'] }] });
    h.store.groups.push(deck);
    h.ctx.chatMetadata[AUTO_ORACLE_KEY] = {
        enabled: true, useGroup: true, ownerKey: autoOracleOwner(h.ctx), groupId: deck.id, ownedGroupId: deck.id,
        dedicatedScope: autoScene(h.ctx, h.cfg()).scope,
    };
    const sceneBadge = () => h.panel.all(node => node.textContent?.startsWith('场景：'))[0]?.textContent;
    for (const id of ['B', 'A', deck.id, 'B']) {
        selectRandomGroup(h.ctx, id);
        const settings = effectiveRandomSettings(h.ctx);
        assert.equal(settings.activeGroupId, id);
        assert.equal(h.store.activeGroupId, id);
        assert.equal(h.ctx.chatMetadata[AUTO_ORACLE_KEY].useGroup, true);
        assert.equal(settings.autoNarrativeGroupId, deck.id);
        assert.deepEqual(inspectAutoDeck(h.ctx).decks.map(rule => rule.id), [deck.rules[0].id]);
        const turn = prepareNarrativeTurn(settings, normalizeNarrativeConfig(h.cfg()), foldNarrative(h.chat), () => 0);
        assert.deepEqual(turn.rolls.map(roll => roll.groupId), [deck.id]);
    }
    h.api.refresh();
    assert.equal(sceneBadge(), '场景：自动专用组有效');
    h.ctx.chatMetadata[AUTO_ORACLE_KEY].useGroup = false; // Saved by older random-tab selections.
    assert.equal(effectiveRandomSettings(h.ctx).autoNarrativeGroupId, deck.id);
    h.setConfig({ ...h.cfg(), sceneGroupId: 'A', sceneGroupRevision: 'market' });
    assert.equal(sceneBadge(), '场景：当前场景有效');
    h.setConfig({ enabled: true, sceneRevision: 'new-market' });
    assert.equal(effectiveRandomSettings(h.ctx).autoNarrativeGroupId, undefined);
    assert.equal(sceneBadge(), '场景：未绑定');
});

test('README uses the chronicle export button label in both instructions', t => {
    const h = panelFixture(t);
    const label = '\u{1F4DC} 导出冒险大事记';
    assert.ok(h.button(label));
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const occurrences = readme.match(/「[^」\n]*?导出冒险大事记」/gu) ?? [];
    assert.ok(occurrences.length >= 2);
    assert.deepEqual([...new Set(occurrences)], [`「${label}」`]);
});

test('story settings load, edit and bind a beat; changing beats updates the progress card and journal', t => {
    const h = panelFixture(t);
    h.setConfig({enabled:true});
    h.action('剧情设置');
    h.set('内置弧线模板','mystery');
    h.action('载入选中模板');
    const enabled = h.field('启用剧作弧线（按幕次自动调节基调、张力与主题）');
    enabled.checked = true; enabled.dispatchEvent(new Event('change'));
    h.set('导演基调','让一处指纹留下可验证的破绽','input');
    h.set('本幕场景组','B');
    h.action('保存弧线修改');
    assert.equal(h.cfg().arc.beats[0].sceneGroupId,'B');
    h.action('返回剧情');
    assert.ok(h.panel.all(node => node.textContent === '让一处指纹留下可验证的破绽').length);
    h.action('下一幕');
    assert.equal(h.saved(),2, 'starting the arc and changing beat both persist an anchor');
    assert.ok(h.panel.all(node => node.attrs?.['aria-current'] === 'step' && node.textContent.includes('现场勘查')).length);
    h.action('📜 导出冒险大事记'); assert.match(h.field('Markdown 预览').value,/剧作幕次.*现场勘查/);
});

test('the beat editor offers the long group, saves it as an override and shows it on the progress card', t => {
    const h = panelFixture(t);
    h.setConfig({enabled:true,arcEnabled:true,longGroupId:'A',sceneGroupId:'B',sceneRevision:'current',sceneGroupRevision:'current'});
    h.action('剧情设置');
    h.action('载入选中模板');
    assert.ok(h.field('本幕场景组').children.some(option => option.value === 'A' && option.text === 'A'));
    h.set('本幕场景组','A');
    h.action('保存弧线修改');
    assert.equal(h.cfg().arc.beats[0].sceneGroupId,'A');
    h.action('返回剧情');
    assert.ok(h.panel.all(node => node.textContent?.startsWith('本幕已进行') && node.textContent.endsWith(' · A')).length);
});

test('settings allow shared or distinct groups and limits without editing the library or starting generation', t => {
    const h = panelFixture(t), original = structuredClone(h.store);
    h.action('剧情设置');
    h.set('平时使用的随机指令','A');
    h.set('当前场景追加的随机指令（可选）','A');
    assert.equal(h.cfg().sceneGroupId, 'A');
    h.set('当前场景追加的随机指令（可选）','B');
    assert.equal(h.cfg().sceneGroupId, 'B');
    assert.ok(h.panel.all(node => node.textContent === '当前选择：完整场景配置组名称·隔离验证').length);
    assert.equal(h.cfg().sceneGroupRevision, h.cfg().sceneRevision);
    h.action('停用当前场景指令');
    assert.equal(h.cfg().sceneGroupId,'B');
    assert.notEqual(h.cfg().sceneGroupRevision,h.cfg().sceneRevision);
    h.action('重新启用本场景指令');
    assert.equal(h.cfg().sceneGroupId,'B');
    assert.equal(h.cfg().sceneGroupRevision,h.cfg().sceneRevision);
    assert.equal(h.panel.all(node => node.dataset?.storyDetails === 'group:longGroupId')[0].all(node => node.textContent === '蓝签 A').length,1);
    assert.deepEqual(h.store, original);
    for (const value of ['0','1','2','3']) {
        h.set('剧情推动指令上限',value);
        h.set('氛围描写指令上限',value);
        assert.equal(h.cfg().eventBudget,Number(value));
        assert.equal(h.cfg().detailBudget,Number(value));
    }
    h.set('关系','prefer');
    h.action('前往自动生成设置');
    assert.equal(h.opened(),1);
    h.action('返回剧情');
    h.action('下一次暂停随机剧情推动');
    assert.equal(h.cfg().quietNext,true);
    h.action('取消下一次暂停');
    assert.equal(h.cfg().quietNext,false);
    h.action('屏蔽关系');
    assert.deepEqual(h.cfg().blockedTopics,{relationship:5});
    assert.deepEqual(h.cfg().topicPreferences,{relationship:'prefer'});
    h.action('关系 · 剩余 5 次 · 撤销');
    assert.deepEqual(h.cfg().blockedTopics,{});
    assert.deepEqual(h.cfg().topicPreferences,{relationship:'prefer'});
    assert.equal(h.saved(),0);
});

test('correction keeps focus, draft and expansion across refresh and resets them on chat switch', async t => {
    const h = panelFixture(t);
    const expanded = () => h.panel.all(node => node.dataset?.storyDetails === 'correct:thread')[0];
    expanded().open = true;
    h.set('纠正对象','question');
    const input = h.set('纠正后的内容','新问题？','input');
    input.focus();
    h.api.refresh();
    assert.equal(h.document.activeElement,input);
    assert.equal(h.field('纠正后的内容'),input);
    h.document.activeElement = null;
    h.panel.dispatchEvent(new Event('focusout'));
    await new Promise(queueMicrotask);
    assert.equal(expanded().open,true);
    assert.equal(h.field('纠正后的内容').value,'新问题？');
    h.action('保存纠正');
    assert.equal(foldNarrative(h.chat).threads[0].question,'新问题？');
    assert.equal(h.saved(),1);
    h.set('纠正后的内容','未提交','input');
    h.action('剧情设置');
    h.swap();
    assert.equal(expanded().open,false);
    assert.equal(h.field('纠正后的内容').value,'');
    assert.equal(h.cfg(),undefined);
});

test('chat capacity, cooldown, duplicate and mechanics controls persist, and a paused line uses the limit at resume', t => {
    const h = panelFixture(t), hasText = text => h.panel.all(node => node.textContent?.includes(text)).length > 0;
    h.action('暂停');
    h.action('剧情设置');
    h.set('活跃故事线上限','0');
    h.set('剧情推动指令上限','');
    h.set('氛围描写指令上限','12');
    h.set('主题冷却轮数','0');
    for (const [label,value] of [['每轮同一主题只选一条',false],['每轮同一故事线只选一条',false],['允许正文写出骰点、DC、故事线状态和幕次术语',true]]) {
        const input = h.field(label);
        assert.ok(input,label); input.checked = value; input.dispatchEvent(new Event('change'));
    }
    assert.equal(h.cfg().eventBudget,null);
    assert.equal(h.cfg().detailBudget,12);
    assert.equal(h.cfg().topicCooldownTurns,0);
    assert.equal(h.cfg().dedupeTopics,false);
    assert.equal(h.cfg().dedupeThreads,false);
    assert.equal(h.cfg().showMechanics,true);
    h.action('返回剧情');
    assert.ok(hasText('剧情推动不限'));
    h.action('恢复');
    assert.equal(foldNarrative(h.chat).threads[0].status,'paused');
    h.action('剧情设置'); h.set('活跃故事线上限',''); h.action('返回剧情'); h.action('恢复');
    assert.equal(foldNarrative(h.chat).threads[0].status,'active');
    assert.ok(hasText('活跃故事（1/不限）'));
    const actions = h.chat.at(-1).extra[NARRATIVE_KEY].swipes[0].actions;
    assert.equal(actions.at(-1).activeThreadLimit,null);
    h.setConfig({activeThreadLimit:0});
    assert.ok(hasText('活跃故事（1/0）'));
});

test('the last-turn display uses only current valid reports, keeps candidate IDs private and deduplicates statuses', t => {
    const h = panelFixture(t);
    const lines = () => h.panel.all(node => typeof node.textContent === 'string').map(node => node.textContent);
    assert.equal(visibleTurnReports(h.chat,0).length,2);
    assert.ok(lines().some(line => line.includes('已收到 2 条有效 AI 回报')));
    assert.ok(lines().some(line => line.includes('追查蓝签')));
    assert.equal(lines().find(line => line.includes('回访 ·')).match(/AI 报告采用/g).length,1);
    assert.ok(lines().some(line => line.includes('纸张 ·') && line.includes('未确认')));
    assert.ok(!lines().some(line => /candidate|adopted/.test(line)));
    h.chat[2].swipe_id = 1;
    h.api.refresh();
    assert.equal(visibleTurnReports(h.chat,0).length,1);
    assert.ok(lines().some(line => line.includes('已收到 1 条有效 AI 回报')));
    h.chat.unshift({mes:'不同分支的前序回复'});
    h.api.refresh();
    assert.equal(visibleTurnReports(h.chat,1).length,0);
    assert.ok(lines().some(line => line.includes('未确认采用情况')));
});

test('same group speaker changes preserve in-progress correction and current view', t => {
    const h = panelFixture(t);
    const correction = () => h.panel.all(node => node.dataset?.storyDetails === 'correct:thread')[0];
    correction().open = true;
    h.set('纠正后的内容','保存前草稿','input');
    h.panel.scrollTop = 81;
    h.changeSpeaker();
    assert.equal(h.panel.scrollTop,81);
    assert.equal(correction().open,true);
    assert.equal(h.field('纠正后的内容').value,'保存前草稿');
    h.swap();
    assert.equal(h.panel.scrollTop,0);
    assert.equal(correction().open,false);
    assert.equal(h.field('纠正后的内容').value,'');
});

test('the next-send status distinguishes disabled scheduling, disabled random and disabled recording', t => {
    const h = panelFixture(t);
    const shows = text => h.panel.all(node => typeof node.textContent === 'string' && node.textContent.includes(text)).length > 0;
    assert.ok(shows('剧情增强已关闭，当前不使用剧情增强调度'));
    assert.ok(shows('剧情增强关闭，记录不运行'));
    h.setConfig({ enabled:true, threadsEnabled:false, eventBudget:2, detailBudget:0 });
    assert.ok(shows('故事记录已关闭'));
    assert.ok(!shows('当前不使用剧情增强调度'));
    h.store.enabled = false;
    h.api.refresh();
    assert.ok(shows('随机指令总开关已关闭，本次不发送随机指令'));
    assert.ok(shows('开启后的上限'));
    h.setConfig({ enabled:true, threadsEnabled:true });
    assert.ok(shows('剧情记录等待 MVU'));
});

test('pending refresh leaves the original click target attached through blur and pointerup', async t => {
    const h = panelFixture(t);
    const transition = async (input, target, click) => {
        input.focus();
        h.api.refresh();
        h.panel.dispatchEvent(new Event('pointerdown'));
        h.document.activeElement = target;
        h.panel.dispatchEvent(new Event('focusout'));
        await new Promise(queueMicrotask);
        const up = new Event('pointerup');
        Object.defineProperty(up,'target',{value:target});
        h.document.dispatchEvent(up);
        await new Promise(queueMicrotask);
        assert.ok(h.panel.contains(target));
        click();
        h.panel.dispatchEvent(new Event('click'));
        await new Promise(queueMicrotask);
    };
    const draft = h.set('纠正后的内容','点一次就保存','input');
    const save = h.button('保存纠正');
    await transition(draft, save, () => save.dispatchEvent(new Event('click')));
    assert.equal(h.saved(),1);
    assert.equal(foldNarrative(h.chat).threads[0].cause,'点一次就保存');
    const correction = h.panel.all(node => node.dataset?.storyDetails === 'correct:thread')[0];
    const summary = correction.children[0];
    await transition(h.field('纠正后的内容'),summary,() => { correction.open = true; });
    assert.equal(h.panel.all(node => node.dataset?.storyDetails === 'correct:thread')[0].open,true);
    h.action('剧情设置');
    const back = h.button('返回剧情');
    await transition(h.field('内容要求'),back,() => back.dispatchEvent(new Event('click')));
    assert.ok(h.button('剧情设置'));
    assert.equal(h.saved(),1);
});

test('chronicle renders with the master switch off, previews filters live, and forgets discarded swipes', t => {
    const h = panelFixture(t);
    h.action('📜 导出冒险大事记');
    assert.match(h.field('Markdown 预览').value, /发现蓝签/);
    assert.equal(h.field('Markdown 预览').readOnly, true);
    h.set('版式','compact');
    assert.match(h.field('Markdown 预览').value,/前情提要/);
    h.chat[1].swipe_id = h.chat[2].swipe_id = 1;
    h.api.refresh();
    assert.doesNotMatch(h.field('Markdown 预览').value,/蓝签/);
    assert.ok(h.button('下载 .md 文件') && h.button('复制 Markdown'));
    h.action('返回剧情'); h.action('剧情设置');
    const toggle = h.field('启用动态张力曲线（自动调节高潮与喘息节奏）');
    toggle.checked = true; toggle.dispatchEvent(new Event('change'));
    h.action('返回剧情');
    assert.equal(h.field('当前剧情张力').value,47);
});

for (const label of ['版式', 'Markdown 预览']) test(`chronicle defers background updates while interacting with ${label}`, async t => {
    const h = panelFixture(t);
    h.action('📜 导出冒险大事记');
    const control = h.field(label), preview = h.field('Markdown 预览');
    control.focus();
    if (control === preview) { preview.selectionStart = 2; preview.selectionEnd = 7; }
    h.chat[1].swipe_id = h.chat[2].swipe_id = 1;
    h.api.refresh();
    assert.equal(h.field(label), control);
    assert.match(preview.value, /发现蓝签/);
    if (control === preview) assert.deepEqual([preview.selectionStart, preview.selectionEnd], [2, 7]);
    h.document.activeElement = null;
    h.panel.dispatchEvent(new Event('focusout'));
    await new Promise(queueMicrotask);
    assert.doesNotMatch(h.field('Markdown 预览').value, /蓝签/);
});
