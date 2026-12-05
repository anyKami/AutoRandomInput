import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mountMetadataEditor, summarizeCommandMetadata } from '../narrative-ui.js';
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

function metadataFixture(t, metadata, threads, persistentAllowed = false, narrativeEnabled = true) {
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
        mountMetadataEditor(root, () => saved, value => { saved = value; }, { getThreads: () => threads, persistentAllowed, narrativeEnabled });
    };
    const find = (node, matches) => {
        if (matches(node)) return node;
        for (const child of node.children ?? []) { const found = find(child, matches); if (found) return found; }
    };
    const field = label => find(root, node => node.attrs?.['aria-label'] === label);
    reopen();
    return { reopen, field, saved: () => saved, find: matches => find(root, matches),
        warning: () => find(root, node => node.tag === 'p' && /重新.*绑定/.test(node.textContent ?? '')),
        edit(label, value) { const input = field(label); assert.ok(input, label); input.value = value; input.dispatchEvent(new Event('change')); },
    };
}

test('ordinary mode exposes once and conditions while preserving hidden narrative metadata', t => {
    const h = metadataFixture(t, { effect: 'detail', topic: 'clue', persistent: true, threadId: 'foreign',
        conditions: [{ type: 'label', value: '雨夜' }] }, [], true, false);
    for (const name of ['指令类型', '内容分类', '每轮必发，不占剧情名额', '仅在某条故事线进行中生效']) assert.equal(h.field(name), undefined);
    assert.equal(h.find(node => node.className === 'ari-meta-advanced'), undefined);
    assert.ok(h.find(node => node.textContent === '触发条件（全部满足才触发）'));
    const once = h.field('本聊天只触发一次'); once.checked = true; once.dispatchEvent(new Event('change'));
    assert.equal(h.field('条件 1 场景标签').value, '雨夜');
    h.find(node => node.textContent === '删除条件').dispatchEvent(new Event('click'));
    assert.deepEqual(h.saved(), { effect: 'detail', topic: 'clue', persistent: true, threadId: 'foreign', once: true, conditions: [] });
    h.find(node => node.textContent === '＋ 添加条件').dispatchEvent(new Event('click'));
    assert.ok(!h.field('条件 1 类型').children.some(option => option.value === 'label'));
    assert.equal(h.field('条件 1 类型').value, 'skill');
});

test('ordinary summaries filter inactive conditions before counting pills', t => {
    const h = metadataFixture(t, { once: true, effect: 'detail', topic: 'clue', persistent: true, needsBinding: true,
        conditions: [{ type: 'stat', path: 'stat_data.x', op: 'eq', value: 1 }, { type: 'label', value: '雨' },
            { type: 'thread', threadId: 'old', status: 'active' }, { type: 'skill', outcome: 'critical_failure' }] }, [], true, false);
    const pills = () => h.field('指令设置摘要').children.map(pill => pill.textContent);
    assert.deepEqual(pills(), ['一次性', '技能：大失败']);
    const once = h.field('本聊天只触发一次');
    once.checked = false; once.dispatchEvent(new Event('change'));
    assert.deepEqual(pills(), ['技能：大失败']);
});

test('narrative mode nests scheduling in advanced settings and shows story links only when relevant', t => {
    const h = metadataFixture(t, {}, [], false, true);
    const advanced = h.find(node => node.className === 'ari-meta-advanced');
    assert.ok(advanced);
    assert.equal(!!advanced.open, false);
    assert.equal(h.field('仅在某条故事线进行中生效'), undefined);
    assert.equal(h.field('每轮必发，不占剧情名额'), undefined);
    assert.deepEqual(h.field('指令类型').children.map(option => option.text), ['推进大事', '渲染氛围']);
    assert.ok(h.field('内容分类'));
    const rebind = metadataFixture(t, { needsBinding: true }, []);
    assert.equal(rebind.find(node => node.className === 'ari-meta-advanced').open, true);
    assert.equal(rebind.warning().hidden, false);
    const old = metadataFixture(t, { threadId: 'old-chat' }, []);
    const oldField = old.field('仅在某条故事线进行中生效');
    assert.equal(oldField.value, 'old-chat');
    old.edit('仅在某条故事线进行中生效', '');
    assert.equal(old.find(node => node.children?.includes(oldField)).hidden, true);
});

test('summaries ignore malformed draft fields and safely describe detailed conditions', () => {
    for (const raw of [null, undefined, [], 10, 'bad', {}, { topic: 'constructor', once: 'yes', persistent: true, conditions: {} }]) {
        assert.deepEqual(summarizeCommandMetadata(raw), []);
    }
    const details = conditions => summarizeCommandMetadata({ conditions }, { detailed: true }).map(tag => tag.text);
    assert.deepEqual(details([null, 42, { type: 'bad' }, { type: 'skill', skillName: '潜行', outcome: 'critical_failure' },
        { type: 'stat', path: 'stat_data.场景.警戒度' }, { type: 'label' }, { type: 'thread' }]), ['技能：潜行·大失败', 'MVU：警戒度', '+2 条条件']);
    assert.deepEqual(details([{ type: 'label', value: '一二三四五六七八九' }, { type: 'thread' }]), ['标签：一二三四五六七…', '剧情线条件']);
    assert.deepEqual(details([{ type: 'skill', outcome: {} }, { type: 'stat', path: 'stat_data.constructor' }]), ['技能条件', 'MVU条件']);
    assert.deepEqual(details([{ type: 'skill', outcome: 'custom' }, { type: 'label', value: 3 }]), ['技能：custom', '标签条件']);
    assert.deepEqual(summarizeCommandMetadata({ threadId: 'foreign', needsBinding: true }), [{ text: '需重新绑定', kind: 'warn' }]);
});

test('the collapsed editor updates metadata pills in place and retains its independent fired badge', t => {
    const h = metadataFixture(t, {}, [{ id: 'here', title: '第一二三四五六七八九十' }], true);
    const summary = h.field('指令设置摘要');
    const badge = h.find(node => node.className === 'ari-once-badge');
    const pills = () => summary.children.map(pill => [pill.attrs['data-kind'], pill.textContent]);
    assert.deepEqual(pills(), []);
    assert.equal(badge.textContent, '已触发');
    assert.equal(badge.hidden, true);
    badge.hidden = false;
    h.edit('指令类型', 'detail');
    h.edit('内容分类', 'conflict');
    for (const label of ['本聊天只触发一次', '每轮必发，不占剧情名额']) {
        const checkbox = h.field(label);
        checkbox.checked = true;
        checkbox.dispatchEvent(new Event('change'));
    }
    h.edit('仅在某条故事线进行中生效', 'here');
    const add = h.find(node => node.textContent === '＋ 添加条件');
    add.dispatchEvent(new Event('click'));
    h.edit('条件 1 类型', 'skill');
    add.dispatchEvent(new Event('click'));
    h.edit('条件 2 类型', 'thread');
    h.edit('条件 2 剧情线', 'here');
    add.dispatchEvent(new Event('click'));
    assert.deepEqual(pills(), [['effect', '渲染氛围'], ['topic', '冲突'], ['once', '一次性'], ['persistent', '每轮必发'],
        ['thread', '剧情线：第一二三四五六七八…'], ['condition', '技能：大失败'], ['condition', '剧情线条件'], ['condition', '+1 条条件']]);
    h.find(node => node.textContent === '删除条件').dispatchEvent(new Event('click'));
    assert.deepEqual(pills().slice(-2), [['condition', '剧情线条件'], ['condition', 'MVU条件']]);
    h.edit('条件 2 类型', 'thread');
    assert.ok(pills().some(([kind, text]) => kind === 'warn' && text === '需重新绑定'));
    assert.equal(pills().at(-1)[1], '剧情线条件');
    h.edit('条件 2 剧情线', 'here');
    h.edit('仅在某条故事线进行中生效', 'foreign');
    assert.ok(pills().some(([kind, text]) => kind === 'warn' && text === '跨聊天剧情线'));
    assert.equal(h.find(node => node.className === 'ari-once-badge'), badge);
    assert.equal(badge.hidden, false);
});

for (const replacement of ['', 'local']) test(`a shared thread link stays visible until replaced by ${replacement || 'no association'}`, t => {
    const h = metadataFixture(t, { threadId: 'foreign' }, [{ id: 'local', title: '本地故事线' }]);
    const association = h.field('仅在某条故事线进行中生效');
    assert.equal(association.value, 'foreign');
    const foreign = association.children.find(option => option.value === 'foreign');
    assert.equal(foreign.text, '其他聊天的剧情线（当前不可用）');
    assert.equal(foreign.disabled, true);
    h.edit('内容分类', 'clue');
    assert.equal(h.saved().threadId, 'foreign');
    h.edit('仅在某条故事线进行中生效', replacement);
    h.reopen();
    assert.equal(h.saved().threadId, replacement || undefined);
    assert.equal(h.field('仅在某条故事线进行中生效').value, replacement);
    assert.ok(!h.field('仅在某条故事线进行中生效').children.some(option => option.value === 'foreign'));
});

test('a missing thread condition stays selected until the user chooses a local thread', t => {
    const h = metadataFixture(t, { conditions: [{ type: 'thread', threadId: 'foreign', status: 'paused' }] },
        [{ id: 'local', title: '当前剧情线' }]);
    const select = h.field('条件 1 剧情线');
    const placeholder = select.children.find(option => option.value === 'foreign');
    assert.ok(placeholder);
    assert.equal(placeholder.text, '其他聊天的剧情线（当前不可用）');
    assert.equal(placeholder.disabled, true);
    assert.equal(select.value, placeholder.value);
    h.edit('内容分类', 'clue');
    assert.equal(h.saved().conditions[0].threadId, 'foreign');
    h.edit('条件 1 剧情线', 'local');
    h.reopen();
    assert.deepEqual(h.saved().conditions[0], { type: 'thread', threadId: 'local', status: 'paused' });
    assert.equal(h.field('条件 1 剧情线').value, 'local');
    assert.ok(!h.field('条件 1 剧情线').children.some(option => option.value === 'foreign'));
});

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
        assert.notEqual(h.field('仅在某条故事线进行中生效').value, '', 'Unresolved imports must not look already unlinked.');
        const chooseAssociation = () => h.edit('仅在某条故事线进行中生效', '');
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
    h.edit('仅在某条故事线进行中生效', 'active');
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
    h.edit('仅在某条故事线进行中生效', 'active');
    assert.equal(h.saved().conditions[0].threadId, undefined);
    assert.equal(h.saved().needsBinding, true);
    h.reopen();
    assert.notEqual(h.field('仅在某条故事线进行中生效').value, 'active');
    h.edit('条件 1 剧情线', 'active');
    assert.equal(h.saved().needsBinding, true);
    h.edit('仅在某条故事线进行中生效', 'active');
    assert.equal(h.saved().needsBinding, undefined);
});

function panelFixture(t, options = {}) {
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
    const api = mountNarrativePanel({ querySelector: () => panel }, () => ctx, () => {}, {openAutoSettings: () => { opened++; }, ...options});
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

test('beat topic chips cycle in place and keep focus and unsaved changes in sync', t => {
    const h = panelFixture(t);
    h.action('剧情设置'); h.action('载入选中模板');
    const chips = h.field('第 1 幕主题倾向');
    assert.equal(chips.attrs.role, 'group');
    assert.equal(chips.children.length, 8);
    const chip = chips.children.find(node => node.dataset.topic === 'clue');
    const dirty = h.panel.all(node => node.className?.includes('ari-arc-dirty-badge'))[0];
    assert.equal(chip.dataset.state, 'neutral');
    assert.equal(chip.type, 'button');
    assert.equal(chip.textContent, '线索');
    chip.focus();
    h.api.refresh();
    for (const [state, text, label] of [['prefer', '✦ 线索', '推荐'], ['reduce', '✕ 线索', '压低'], ['neutral', '线索', '平常']]) {
        chip.dispatchEvent(new Event('click'));
        assert.equal(chip.dataset.state, state);
        assert.equal(chip.textContent, text);
        assert.equal(chip.attrs['aria-label'], '线索主题：' + label + '，点击切换');
        assert.equal(dirty.hidden, state === 'neutral');
        assert.equal(h.document.activeElement, chip);
        assert.ok(h.panel.contains(chip));
        assert.equal(h.cfg().arc.beats[0].preferTopics.includes('clue'), false);
    }
    chip.dispatchEvent(new Event('click'));
    h.action('保存弧线修改');
    const saved = h.cfg().arc.beats[0];
    assert.deepEqual(saved.preferTopics, ['daily', 'opportunity', 'clue']);
    assert.deepEqual(saved.reduceTopics, ['conflict']);
});

test('cycling an already weighted topic back to its initial state clears the dirty badge', t => {
    const h = panelFixture(t);
    h.action('剧情设置'); h.action('载入选中模板');
    const arc = structuredClone(h.cfg().arc);
    const initial = arc.beats[0];
    initial.preferTopics = ['daily', 'clue'];
    initial.reduceTopics = ['conflict', 'atmosphere'];
    h.setConfig({ ...h.cfg(), arc });
    const chips = h.field('第 1 幕主题倾向');
    const dirty = h.panel.all(node => node.className?.includes('ari-arc-dirty-badge'))[0];
    for (const [topic, original] of [['daily', 'prefer'], ['conflict', 'reduce']]) {
        const chip = chips.children.find(node => node.dataset.topic === topic);
        assert.equal(chip.dataset.state, original);
        for (const hidden of [false, false, true]) {
            chip.dispatchEvent(new Event('click'));
            assert.equal(dirty.hidden, hidden);
        }
        assert.equal(chip.dataset.state, original);
    }
    assert.deepEqual(h.cfg().arc.beats[0], initial);
});

test('story and beat group selectors keep placeholders and correctly group chat-owned selections', t => {
    const h = panelFixture(t);
    h.ctx.chatMetadata[AUTO_ORACLE_KEY] = { ownedGroupId: 'B' };
    h.setConfig({ longGroupId: 'B', sceneGroupId: 'missing' });
    h.action('剧情设置'); h.action('载入选中模板');
    for (const [label, leading, selected] of [
        ['平时使用的随机指令', '请选择', 'B'],
        ['当前场景追加的随机指令（可选）', '不绑定', 'missing'],
        ['本幕场景组', '沿用聊天场景组', ''],
    ]) {
        const field = h.field(label);
        assert.equal(field.children[0].text, leading);
        const grouped = field.children.filter(child => child.tagName === 'OPTGROUP');
        assert.deepEqual(grouped.map(node => node.label), ['手动配置组', '聊天自动专用组']);
        assert.deepEqual(grouped.map(node => node.children.map(option => option.value)), [['A'], ['B']]);
        assert.equal(field.value, selected);
        if (selected === 'missing') assert.equal(field.children.at(-1).text, '已删除的配置组（暂停）');
    }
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
    assert.equal(h.button('停用当前场景指令'), undefined);
    assert.equal(h.button('继续沿用旧场景指令'), undefined);
    h.set('当前场景追加的随机指令（可选）', '');
    assert.equal(h.cfg().sceneGroupId, null);
    h.set('当前场景追加的随机指令（可选）', 'B');
    h.setConfig({ ...h.cfg(), sceneRevision: 'next-scene' });
    assert.ok(h.panel.all(node => node.textContent?.includes('当前场景已切换，旧场景指令已自动暂停')).length);
    h.action('继续沿用旧场景指令');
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
    h.action('关系');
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
    for (const [label,value] of [['每轮同一主题只选一条',false],['每轮同一故事线只选一条',false],['允许正文公开骰点、DC、故事线与幕次术语（当前聊天，与技能检定同步）',true]]) {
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
    assert.ok(lines().some(line => line.includes('纸张 ·') && line.includes('等待 AI 下一轮回复确认')));
    assert.ok(!lines().some(line => /candidate|adopted/.test(line)));
    h.chat[2].swipe_id = 1;
    h.api.refresh();
    assert.equal(visibleTurnReports(h.chat,0).length,1);
    assert.ok(lines().some(line => line.includes('已收到 1 条有效 AI 回报')));
    h.chat.unshift({mes:'不同分支的前序回复'});
    h.api.refresh();
    assert.equal(visibleTurnReports(h.chat,1).length,0);
    assert.ok(lines().some(line => line.includes('等待 AI 下一轮回复确认')));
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

test('generation preference chips cycle without losing focus or rewriting historical labels', t => {
    const h = panelFixture(t);
    h.setConfig({ labels: ['旧港'], topicPreferences: { clue: 'reduce', obstacle: 'unknown' } });
    h.action('剧情设置');
    assert.equal(h.field('人工场景标签'), undefined);
    const chips = h.field('生成新指令的主题偏好');
    const container = h.panel.all(node => node.children?.includes(chips))[0];
    const heading = container.children[container.children.indexOf(chips) - 1];
    assert.deepEqual(heading.children.map(child => child.textContent), ['主题偏好', '点击切换：平常 → ✦ 多一些 → ✕ 少一些']);
    assert.equal(chips.children.length, 8);
    assert.equal(chips.children.find(node => node.dataset.topic === 'obstacle').dataset.state, 'neutral');
    const chip = chips.children.find(node => node.dataset.topic === 'conflict');
    assert.equal(chip.dataset.state, 'neutral');
    chip.focus();
    for (const [state, label] of [['prefer','多一些'], ['reduce','少一些'], ['neutral','平常']]) {
        chip.dispatchEvent(new Event('click'));
        assert.equal(chip.dataset.state, state);
        assert.equal(chip.attrs['aria-label'], '冲突主题：' + label + '，点击切换');
        assert.equal(h.field('生成新指令的主题偏好'), chips);
        assert.equal(h.document.activeElement, chip);
        assert.ok(h.panel.contains(chip));
        assert.equal(h.cfg().topicPreferences.conflict, state === 'neutral' ? undefined : state);
        assert.equal(h.cfg().topicPreferences.clue, 'reduce');
        assert.deepEqual(h.cfg().labels, ['旧港']);
    }
});

test('empty tracking collapses when unavailable and archived stories remain accessible', t => {
    let ready = false;
    const h = panelFixture(t, { mvuState: () => ({ready}) });
    const line = text => h.panel.all(node => node.textContent?.includes(text)).length > 0;
    const tracking = '记录故事后续（需角色卡支持 MVU）';
    h.setConfig({ enabled: true, threadsEnabled: false });
    h.action('结束');
    assert.ok(line('暂停或已结束'));
    h.chat.length = 0;
    h.api.refresh();
    assert.ok(line('故事后续追踪未开启或当前角色卡未启用 MVU'));
    assert.ok(!line('活跃故事（'));
    h.action('剧情设置');
    const toggle = h.field(tracking);
    toggle.checked = true; toggle.dispatchEvent(new Event('change'));
    h.action('返回剧情');
    assert.equal(h.field(tracking).checked, true);
    assert.ok(!line('活跃故事（'));
    ready = true; h.api.refresh();
    assert.ok(line('暂无活跃故事。'));
});

test('scene preview keeps a newly bound group active until a known location actually changes', t => {
    let location = '港口';
    const h = panelFixture(t, { mvuState: () => ({ ready: true, data: { stat_data: { location } } }) });
    const cfg = { enabled:true, sceneRevision:'harbor', sceneGroupRevision:'harbor', sceneGroupId:'A', scenePath:'stat_data.location', sceneValue:null };
    h.setConfig(cfg);
    const text = value => h.panel.all(node => node.textContent === value).length > 0;
    assert.ok(text('场景：当前场景有效'));
    h.action('剧情设置');
    assert.equal(h.button('继续沿用旧场景指令'), undefined);
    h.action('返回剧情');
    location = '山谷';
    h.setConfig({ ...cfg, sceneValue:'港口' });
    assert.ok(text('场景：场景已变化，发送时暂停'));
});

test('automation summary describes the active triggers and the scene wake setting', t => {
    const h = panelFixture(t);
    h.action('剧情设置');
    for (const [triggerMode, floor, deck, wake] of [['floor',true,false,false],['deck',false,true,true],['both',true,true,true]]) {
        h.ctx.chatMetadata[AUTO_ORACLE_KEY] = { enabled:true, interval:4, triggerMode, deckThreshold:2, triggerOnSceneChange:wake };
        h.api.refresh();
        const text = h.panel.all(node => node.textContent?.startsWith('自动生成：'))[0].textContent;
        assert.equal(text.includes('每 4 条 AI 回复自动生成一次'), floor);
        assert.equal(text.includes('自动牌库剩余 ≤ 2 张时自动补货'), deck);
        assert.equal(text.includes('换场'), wake);
    }
});

test('master and narrative shortcuts enable their own switches and refresh the current view', t => {
    const h = panelFixture(t, { setMasterEnabled(value) { h.store.enabled = value; } });
    h.store.enabled = false;
    h.api.refresh();
    h.action('立即开启');
    assert.equal(h.store.enabled, true);
    assert.equal(h.button('立即开启'), undefined);
    h.action('剧情设置');
    assert.equal(h.button('开启剧情增强'), undefined);
    for (const label of ['启用剧作弧线（按幕次自动调节基调、张力与主题）','启用动态张力曲线（自动调节高潮与喘息节奏）']) {
        const input = h.field(label);
        input.checked = true; input.dispatchEvent(new Event('change'));
        assert.ok(h.button('开启剧情增强'));
        const changed = h.field(label);
        changed.checked = false; changed.dispatchEvent(new Event('change'));
        assert.equal(h.button('开启剧情增强'), undefined);
    }
    h.setConfig({ pacingEnabled:true });
    h.action('开启剧情增强');
    assert.equal(h.cfg().enabled,true);
    assert.equal(h.cfg().pacingEnabled,true);
    assert.equal(h.button('开启剧情增强'), undefined);
});

test('arc drafts show pending edits, persist only on save, and protect all three return choices', t => {
    const h = panelFixture(t);
    h.action('剧情设置'); h.action('载入选中模板');
    const dirty = () => h.panel.all(node => node.textContent === '有未保存修改' && !node.hidden).length > 0;
    const original = h.cfg().arc.beats[0].title;
    h.set('幕次标题','新的开幕','input');
    assert.equal(dirty(),true);
    h.set('幕次标题',original,'input');
    assert.equal(dirty(),false);
    h.set('幕次标题','新的开幕','input');
    h.action('返回剧情');
    h.action('继续编辑');
    assert.equal(h.field('幕次标题').value,'新的开幕');
    assert.equal(h.cfg().arc.beats[0].title,original);
    h.api.refresh();
    assert.equal(dirty(),true);
    h.action('返回剧情'); h.action('放弃修改并返回'); h.action('剧情设置');
    assert.equal(h.field('幕次标题').value,original);
    assert.equal(dirty(),false);
    h.set('幕次标题','','input');
    h.action('返回剧情'); h.action('保存并返回');
    assert.ok(h.field('幕次标题'));
    assert.equal(h.cfg().arc.beats[0].title,original);
    h.set('幕次标题','新的开幕','input');
    h.action('保存并返回');
    assert.equal(h.cfg().arc.beats[0].title,'新的开幕');
    h.action('剧情设置');
    assert.equal(dirty(),false);
    h.action('＋ 添加幕次');
    assert.equal(dirty(),true);
    h.action('载入选中模板');
    assert.equal(dirty(),false);
    h.action('删除此幕');
    assert.equal(dirty(),true);
    h.action('保存弧线修改');
    assert.equal(dirty(),false);
});

test('restoring the saved beat dismisses the exit confirmation while editing', t => {
    const h = panelFixture(t);
    h.action('剧情设置'); h.action('载入选中模板');
    const original = h.field('幕次标题').value;
    h.set('幕次标题', '改写第一幕', 'input');
    h.action('返回剧情');
    const notice = () => h.panel.all(node => node.className?.includes('ari-arc-exit-confirm') && !node.hidden)[0];
    assert.ok(notice());
    const field = h.set('幕次标题', original, 'input');
    assert.equal(notice(), undefined);
    assert.equal(h.field('幕次标题'), field);
    h.set('幕次标题', '另一个开头', 'input');
    h.api.refresh();
    assert.equal(notice(), undefined);
    h.action('返回剧情');
    assert.equal(notice().tagName, 'DIV');
});

test('changing the scene path clears a baseline that arrived while the input was focused', t => {
    const h = panelFixture(t);
    h.setConfig({ scenePath:'stat_data.old', sceneValue:null, sceneRevision:'original' });
    h.action('剧情设置');
    const path = h.field('MVU 场景路径（可留空）');
    path.focus();
    h.ctx.chatMetadata[NARRATIVE_KEY].sceneValue = '旧地点';
    h.api.refresh();
    h.set('MVU 场景路径（可留空）','stat_data.new','input');
    assert.equal(h.cfg().sceneValue,null);
    assert.equal(h.cfg().sceneRevision,'original');
});
