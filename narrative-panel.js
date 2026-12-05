import { SETTINGS_KEY, NARRATIVE_TOPICS } from './core.js';
import { selectedExtra } from './draw-state.js';
import { foldNarrative, hasNarrativeSceneChanged, hasThreadCapacity, narrativeConfig, narrativeId, NARRATIVE_KEY, readStatPath, saveNarrativeConfig, validateNarrativeReport } from './narrative.js';
import { autoOracleState, effectiveRandomSettings, populateGroupSelect } from './oracle-auto-state.js';

import { buildAdventureChronicle } from './chronicle.js';
import { createArcFromTemplate, setArcBeat, STORY_ARC_TEMPLATES, validateStoryArc, visibleArcEvents } from './story-arc.js';
import { createArcDraft, mountArcEditor, topicChip } from './story-arc-editor.js';

const PHASES = {
    calm: ['平稳铺垫','日常、线索和关系略有优先。'],
    rising: ['蓄势升温','线索、机会与旧事回访更容易入选。'],
    peak: ['高潮临界','冲突和阻碍更容易入选。'],
    breathing: ['喘息缓冲','日常、关系和氛围更容易入选。'],
};
const TOPICS = { daily:'日常', relationship:'关系', clue:'线索', opportunity:'机会', obstacle:'阻碍', conflict:'冲突', callback:'旧事回访', atmosphere:'氛围', general:'未分类' };
const REASONS = { once_used:'一次性事件已触发，已跳过', deck_exhausted:'牌库已全部耗尽', blank:'空白', invalid_ranges:'范围错误', conditions:'条件不满足或 MVU 未就绪', needs_binding:'需要绑定', thread_inactive:'剧情线未活跃', blocked_topic:'主题屏蔽', cooldown:'主题冷却', budget:'达到上限', duplicate_topic:'主题重复', duplicate_thread:'故事线重复', selected:'已选中', persistent:'固定要求' };
const el = (tag, text, className) => { const node = document.createElement(tag); if (text != null) node.textContent = text; if (className) node.className = className; return node; };
const button = (text, click, cls) => { const node = el('button', text, cls); node.type = 'button'; node.addEventListener('click', click); return node; };
const card = (title, text) => { const node = el('section', null, 'ari-story-card'); node.append(el('h4', title)); if (text) node.append(el('p', text, 'ari-story-help')); return node; };
const details = (title, key, open) => { const node = el('details', null, 'ari-story-details'); node.dataset.storyDetails = key; node.open = !!open; node.append(el('summary', title)); return node; };
const named = (name, control, help) => { const wrapper = el('label', null, control.type === 'checkbox' ? 'ari-story-field ari-story-check' : 'ari-story-field'); wrapper.append(el('span', name)); if (help) wrapper.append(el('small', help)); control.setAttribute('aria-label', name); wrapper.append(control); return wrapper; };

function autoTriggerSummary(auto) {
    if (!auto.enabled) return '自动生成：已关闭';
    const triggers = [];
    if (auto.triggerMode !== 'deck') triggers.push(`每 ${auto.interval} 条 AI 回复自动生成一次`);
    if (auto.triggerMode !== 'floor') triggers.push(`自动牌库剩余 ≤ ${auto.deckThreshold} 张时自动补货`);
    if (auto.triggerOnSceneChange) triggers.push('换场时自动唤醒');
    return '自动生成：已开启，' + triggers.join('；');
}

function renderChronicle(panel, ctx, choices, legacyReport) {
    const title = ctx.chatId || ctx.name2 || '当前聊天';
    const filters = el('div', null, 'ari-story-topic-grid');
    const preview = el('textarea'); preview.readOnly = true; preview.rows = 14;
    preview.className = 'ari-chronicle-preview';
    const count = el('small'), notice = el('p');
    notice.setAttribute('role','status');
    const update = () => {
        preview.value = buildAdventureChronicle(ctx.chat, { title, legacyReport, ...choices });
        count.textContent = Array.from(preview.value).length + ' 字符';
        notice.textContent = '';
    };
    for (const [key, label, values] of [
        ['format','版式',[['full','完整日志'],['compact','前情提要精简版']]],
        ['skillScope','技能检定',[['critical','仅大成功与大失败'],['adopted','全部已采用'],['none','不包含']]],
    ]) {
        const select = el('select');
        values.forEach(([v,t]) => select.append(new Option(t,v)));
        select.value = choices[key] ?? values[0][0];
        select.addEventListener('change', () => { choices[key] = select.value; update(); });
        filters.append(named(label, select));
    }
    for (const [key, label] of [['includePassiveChecks','包含被动直觉'],['includePausedThreads','包含已暂停线'],
        ['includeCompletedThreads','包含已完结线'],['includeSceneChanges','包含场景变迁']]) {
        const check = el('input'); check.type = 'checkbox'; check.checked = choices[key] ?? true;
        check.addEventListener('change', () => { choices[key] = check.checked; update(); });
        filters.append(named(label, check));
    }
    const actions = el('div', null, 'ari-story-actions');
    actions.append(button('复制 Markdown', async () => {
        try { await navigator.clipboard.writeText(preview.value); notice.textContent = '已复制 Markdown。'; }
        catch {
            preview.focus(); preview.select();
            let copied = false;
            try { copied = document.execCommand?.('copy'); } catch { /* selection remains available */ }
            notice.textContent = copied ? '已复制 Markdown。' : '已选中全文，请使用系统复制。';
        }
    }), button('下载 .md 文件', () => {
        const url = URL.createObjectURL(new Blob([preview.value], { type: 'text/markdown;charset=utf-8' }));
        const link = el('a'); link.href = url;
        link.download = '冒险大事记-' + String(title).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 72).trim() + '.md';
        document.body.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
    update();
    panel.append(filters, named('Markdown 预览', preview), count, actions, notice);
}

// Read only: the same branch gate and report validation used by the ledger.
export function visibleTurnReports(chat, turnIndex) {
    const turn = selectedExtra(chat[turnIndex])?.[SETTINGS_KEY]?.narrative;
    if (!turn || foldNarrative(chat, turnIndex).revision !== turn.baseRevision) return [];
    const reports = [];
    for (let i = turnIndex + 1; i < chat.length && !chat[i].is_user; i++) {
        const message = chat[i]; if (message.is_system) continue;
        const report = message.extra?.[NARRATIVE_KEY]?.swipes?.[String(message.swipe_id ?? 0)]?.report;
        if (!report) continue;
        const checked = validateNarrativeReport(report, turn, message.mes);
        if (checked.valid) reports.push(checked);
    }
    return reports;
}

export function mountNarrativePanel(dialog, getContext, onChange = () => {}, options = {}) {
    const panel = dialog.querySelector('#ari-narrative-panel');
    const trackingLabel = '记录故事后续（需角色卡支持 MVU）';
    let journalOptions = {}, arcDraft, confirmArcExit = false, templateId = 'three_act';
    let view = 'home', chatIdentity, chatKey, expanded = {}, pending = false, pointerInteraction = false, correctionDrafts = new Map(), scrollByView = { home: 0, settings: 0 };
    const editingControlFocused = () => {
        const active = document.activeElement;
        return panel.contains(active) && (/^(INPUT|TEXTAREA|SELECT)$/.test(active?.tagName) || active?.className === 'ari-topic-chip');
    };
    const snapshotOpen = () => { panel.querySelectorAll('[data-story-details]').forEach(node => { expanded[node.dataset.storyDetails] = node.open; }); };
    const changeView = next => { confirmArcExit = false; scrollByView[view] = panel.scrollTop; snapshotOpen(); view = next; refresh({ force:true, restoreView:true }); };
    const refresh = ({ force = false, restoreView = false } = {}) => {
        const ctx = getContext();
        const key = JSON.stringify([ctx.groupId != null ? null : ctx.characterId, ctx.groupId, ctx.chatId]);
        const changedChat = ctx.chatMetadata !== chatIdentity || key !== chatKey;
        if (changedChat) { arcDraft = undefined; confirmArcExit = false; templateId = 'three_act'; }
        if (changedChat) { journalOptions = {}; chatIdentity = ctx.chatMetadata; chatKey = key; view = 'home'; expanded = {}; correctionDrafts = new Map(); scrollByView = { home:0, settings:0 }; force = true; }
        if (!force && editingControlFocused()) { pending = true; return; }
        pending = false; if (!changedChat && !restoreView) snapshotOpen(); const scroll = changedChat ? 0 : restoreView ? scrollByView[view] : panel.scrollTop;
        const config = narrativeConfig(ctx), state = foldNarrative(ctx.chat, ctx.chat.length, { legacyReport: options.legacyReport, arcConfig: config }), store = ctx.extensionSettings[SETTINGS_KEY], auto = autoOracleState(ctx);
        let baseline = structuredClone(config);
        const active = state.threads.filter(t => t.status === 'active'), other = state.threads.filter(t => t.status !== 'active');
        const save = () => {
            const latest = narrativeConfig(ctx);
            for (const key of Object.keys(config)) {
                if (key === 'configVersion' || JSON.stringify(config[key]) === JSON.stringify(baseline[key])) continue;
                if (['blockedTopics', 'topicPreferences'].includes(key)) {
                    for (const name of new Set([...Object.keys(baseline[key]), ...Object.keys(config[key])])) {
                        if (baseline[key][name] === config[key][name]) continue;
                        if (Object.hasOwn(config[key], name)) latest[key][name] = config[key][name]; else delete latest[key][name];
                    }
                } else latest[key] = structuredClone(config[key]);
            }
            // A send can establish the old path's baseline while the field is focused.
            if (config.scenePath !== baseline.scenePath) latest.sceneValue = null;
            latest.configVersion++; saveNarrativeConfig(ctx, latest); Object.assign(config, latest); baseline = structuredClone(latest); onChange();
        };
        const section = (title, description) => card(title, description);
        const data = id => store.groups.find(group => group.id === id);
        const mvu = options.mvuState?.() ?? { ready: false }, mvuReady = !!mvu.ready;
        const sceneValue = mvuReady && config.scenePath ? readStatPath(mvu.data?.stat_data, config.scenePath) : undefined;
        const sceneChanged = hasNarrativeSceneChanged(config.sceneValue, sceneValue);
        panel.replaceChildren(); panel.classList.add('ari-story-panel');
        const header = el('div', null, 'ari-story-header'); header.append(el('h3', view === 'home' ? '剧情增强' : view === 'chronicle' ? '冒险大事记' : '剧情设置'));
        const back = button(view === 'home' ? '剧情设置' : '返回剧情', () => {
            if (view === 'settings' && arcDraft?.isDirty) {
                confirmArcExit = true;
                refresh({force:true});
                panel.querySelector?.('.ari-arc-exit-confirm button')?.focus();
            } else changeView(view === 'home' ? 'settings' : 'home');
        });
        header.append(back); panel.append(header);
        if (view === 'chronicle') {
            renderChronicle(panel, ctx, journalOptions, options.legacyReport);
        } else if (view === 'home') {
            const status = section('运行状态');
            const scene = !config.sceneGroupId
                ? (store.enabled && effectiveRandomSettings(ctx).autoNarrativeGroupId ? '自动专用组有效' : '未绑定')
                : !data(config.sceneGroupId) ? '配置组已删除，暂停' : config.sceneGroupRevision !== config.sceneRevision ? '已过期，暂停' : config.scenePath && sceneValue == null ? '场景变量未就绪，状态待确认' : sceneChanged ? '场景已变化，发送时暂停' : '当前场景有效';
            const toggles = el('div', null, 'ari-story-toggles');
            for (const [key, label] of [['enabled','启用剧情增强'],['threadsEnabled',trackingLabel]]) { const input = el('input'); input.type = 'checkbox'; input.checked = config[key]; input.setAttribute('aria-label', label); input.addEventListener('change', () => { config[key] = input.checked; save(); refresh({force:true}); }); const field = el('label'); field.append(input, document.createTextNode(label)); toggles.append(field); }
            status.append(toggles);
            const statuses = el('div', null, 'ari-story-status');
            const recording = !config.enabled ? '剧情增强关闭，记录不运行' : !config.threadsEnabled ? '故事记录已关闭' : mvuReady ? '剧情记录可用' : '剧情记录等待 MVU';
            statuses.append(el('span', `随机指令：${store.enabled ? '已开启' : '已关闭'}`, 'ari-story-badge'));
            if (!store.enabled && options.setMasterEnabled) statuses.append(button('立即开启', () => {
                options.setMasterEnabled(true);
                refresh({force:true});
            }));
            for (const text of [`场景：${scene}`, recording]) statuses.append(el('span', text, 'ari-story-badge'));
            status.append(statuses);
            status.append(button('\u{1F4DC} 导出冒险大事记', () => {
                journalOptions.exportedAt = new Date().toLocaleString('zh-CN');
                changeView('chronicle');
            }));
            panel.append(status);
            if (state.arcState) {
                const { beatIndex, beat, turnsInBeat, reminder } = state.arcState;
                const arc = config.arc, progress = section('剧作弧线', arc.name);
                const steps = el('ol', null, 'ari-arc-steps');
                for (const [i, item] of arc.beats.entries()) {
                    const step = el('li', item.title);
                    if (i === beatIndex) step.setAttribute('aria-current','step');
                    steps.append(step);
                }
                const scene = data(beat.sceneGroupId);
                progress.append(steps, el('p',beat.tone), el('p','本幕已进行 ' + turnsInBeat + ' / ' + beat.suggestedTurns + ' 轮 · 张力 ' + beat.tensionMin + '～' + beat.tensionMax + ' · ' + (scene?.name ?? '沿用聊天场景组')));
                if (reminder) progress.append(el('span',reminder,'ari-story-badge'));
                const controls = el('div',null,'ari-story-actions');
                for (const [offset,label] of [[-1,'上一幕'],[1,'下一幕']]) {
                    const next = beatIndex + offset;
                    const move = button(label,() => {
                        if (!arc.beats[next]) return;
                        if (setArcBeat(ctx.chat, next, arc.beats[next].title, arc)) void ctx.saveChat();
                        else { config.arcStartIndex = next; save(); }
                        refresh({force:true});
                    });
                    move.disabled = !arc.beats[next]; controls.append(move);
                }
                progress.append(controls); panel.append(progress);
            }
            if (config.pacingEnabled) {
                const { tension, phase } = state.pacing, [label, hint] = PHASES[phase];
                const meter = el('progress'); meter.max = 100; meter.value = tension;
                meter.setAttribute('aria-label','当前剧情张力');
                const pacing = section('剧情张力', hint);
                pacing.append(el('span', label + ' · ' + tension + ' / 100','ari-story-badge'), meter);
                panel.append(pacing);
            }
            const limitText = value => value === null ? '不限' : ` ${value} 条`;
            const limits = `剧情推动${limitText(config.quietNext ? 0 : config.eventBudget)}、氛围描写${limitText(config.detailBudget)}`;
            const nextText = !config.enabled ? `剧情增强已关闭，当前不使用剧情增强调度；开启后的上限为${limits}。`
                : !store.enabled ? `随机指令总开关已关闭，本次不发送随机指令；开启后的上限为${limits}。`
                    : `本轮指令上限为${limits}。实际数量取决于骰点和条件，固定要求另计。`;
            const next = section('下一次发送', nextText);
            next.append(el('p', config.quietNext ? '下一次暂停已开启，仅下一次成功发送生效；氛围描写和固定要求仍按原规则处理。' : '可仅在下一次成功发送时暂停随机剧情推动，氛围描写和固定要求仍按原规则处理。', 'ari-story-help'));
            next.append(button(config.quietNext ? '取消下一次暂停' : '下一次暂停随机剧情推动', () => { config.quietNext = !config.quietNext; save(); refresh({force:true}); })); panel.append(next);
            const blocks = details('暂时屏蔽主题', 'blocks', expanded.blocks);
            blocks.append(el('p', '屏蔽后的 5 次成功发送内不会选择该主题，可随时撤销。', 'ari-story-help'));
            const blockGrid = el('div', null, 'ari-story-topic-grid');
            for (const topic of NARRATIVE_TOPICS.filter(t => t !== 'general')) { const n = config.blockedTopics[topic] ?? 0; blockGrid.append(button(n ? `${TOPICS[topic]} · 剩余 ${n} 次 · 撤销` : `屏蔽${TOPICS[topic]}`, () => { if (n) delete config.blockedTopics[topic]; else config.blockedTopics[topic] = 5; save(); refresh({force:true}); })); } blocks.append(blockGrid); panel.append(blocks);
            const stories = section(`活跃故事（${active.length}/${config.activeThreadLimit ?? '不限'}）`, 'AI 根据正文记录，不代表自动语义核验。');
            const renderThread = thread => {
                const box = el('article', null, 'ari-story-thread'); box.append(el('h4', thread.title)); box.append(el('span', {active:'活跃',paused:'已暂停',completed:'已结束'}[thread.status], 'ari-story-badge')); box.append(el('p', `未解决：${thread.question}`));
                if (thread.facts.length) box.append(el('p', `最近进展：${thread.facts.at(-1).fact}`));
                const history = details('记录与证据', `history:${thread.id}`, expanded[`history:${thread.id}`]);
                history.append(el('p', `起因：${thread.cause}${thread.causeUserCorrected ? '（用户纠正）' : thread.evidence ? `（证据：${thread.evidence}）` : ''}`));
                thread.facts.forEach(f => history.append(el('p', `${f.user ? '用户纠正' : 'AI 根据正文记录'}：${f.fact}${f.evidence ? `（证据：${f.evidence}）` : ''}`))); box.append(history);
                const action = (type, fact, target) => {
                    const limit = narrativeConfig(ctx).activeThreadLimit;
                    if (type === 'resume' && !hasThreadCapacity(foldNarrative(ctx.chat).threads, limit)) {
                        globalThis.toastr?.warning(`当前最多同时活跃 ${limit} 条故事线，可在剧情设置中调整。`); return;
                    }
                    const index = ctx.chat.findLastIndex(m => !m.is_user && !m.is_system), reply = ctx.chat[index]; if (!reply) { globalThis.toastr?.warning('请先等待一条 AI 回复。'); return; }
                    reply.extra ??= {}; const saved = reply.extra[NARRATIVE_KEY] ??= { uid:narrativeId(), swipes:{} }, swipe = String(reply.swipe_id ?? 0), entry = saved.swipes[swipe] ??= {};
                    const baseRevision = foldNarrative(ctx.chat, index + 1).revision;
                    (entry.actions ??= []).push({ type, threadId:thread.id, baseRevision, ...(type === 'resume' ? {activeThreadLimit:limit} : {}),
                        ...(fact ? { fact, ...(['cause','question'].includes(target) ? {target} : {factIndex:Number(target)}) } : {}) });
                    if (type === 'correct') correctionDrafts.delete(thread.id); void ctx.saveChat(); refresh({force:true});
                };
                const controls = el('div', null, 'ari-story-actions');
                if (thread.status === 'active') controls.append(button('暂停', () => action('pause')), button('结束', () => action('complete')));
                if (thread.status === 'paused') controls.append(button('恢复', () => action('resume')), button('结束', () => action('complete')));
                box.append(controls);
                const correction = details('纠正记录', `correct:${thread.id}`, expanded[`correct:${thread.id}`]);
                const target = el('select'); target.append(new Option('起因','cause'), new Option('未解决问题','question')); thread.facts.forEach((fact, i) => target.append(new Option(`进展 ${i + 1}：${fact.fact}`, String(i))));
                const draft = correctionDrafts.get(thread.id) ?? { target:thread.facts.length ? String(thread.facts.length - 1) : 'cause', text:'' }; target.value = draft.target;
                const input = el('textarea'); input.rows = 3; input.value = draft.text; target.addEventListener('change', () => { draft.target = target.value; correctionDrafts.set(thread.id, draft); }); input.addEventListener('input', () => { draft.text = input.value; correctionDrafts.set(thread.id, draft); });
                correction.append(named('纠正对象', target), named('纠正后的内容', input), button('保存纠正', () => { if (!input.value.trim()) { input.focus(); return; } action('correct', input.value.trim(), target.value); })); box.append(correction); return box;
            };
            if (!active.length) stories.append(el('p', '暂无活跃故事。')); else active.forEach(t => stories.append(renderThread(t)));
            if (other.length) { const archived = details(`暂停或已结束（${other.length}）`, 'archived', expanded.archived); other.forEach(t => archived.append(renderThread(t))); stories.append(archived); }
            if (!state.threads.length && (!config.enabled || !config.threadsEnabled || !mvuReady)) {
                panel.append(el('p', '故事后续追踪未开启或当前角色卡未启用 MVU', 'ari-story-help'));
            } else panel.append(stories);
            const last = section('上次发送'); const turnIndex = ctx.chat.findLastIndex(m => m.is_user && selectedExtra(m)?.[SETTINGS_KEY]?.narrative);
            if (turnIndex < 0) last.append(el('p', '还没有剧情增强发送记录。'));
            else { const record = selectedExtra(ctx.chat[turnIndex])[SETTINGS_KEY], reports = visibleTurnReports(ctx.chat, turnIndex), uses = reports.flatMap(r => r.uses);
                const injectionStatus = record.narrative.injected ? '指令已注入' : record.narrative.tonePrompt ? '本幕导演基调已注入，本轮无指令' : record.narrative.promptInjectionVersion === 1 && record.narrative.prompt && !record.narrative.promptSuppressed ? '已提醒 AI 记录故事进展，本轮无指令' : '未注入';
                last.append(el('p', `${injectionStatus}；${reports.length ? `已收到 ${reports.length} 条有效 AI 回报` : '等待 AI 下一轮回复确认'}`));
                const sent = (record.rolls ?? []).filter(roll => record.narrative.injected && ['selected','persistent'].includes(roll.reason));
                if (!sent.length) last.append(el('p', '本次没有发送随机指令。', 'ari-story-help'));
                for (const roll of sent) { const usesFor = uses.filter(use => use.candidateId === roll.candidateId), labels = [...new Set(usesFor.map(use => use.status === 'adopted' ? 'AI 报告采用' : 'AI 报告未采用'))]; const item = el('article', null, 'ari-story-sent'); item.append(el('strong', roll.ruleName || '随机指令'), el('p', roll.command || ''), el('small', labels.length ? labels.join('、') : '等待 AI 下一轮回复确认')); last.append(item); }
                const list = details('骰点与筛选详情', 'rolls', expanded.rolls);
                for (const roll of record.rolls ?? []) { const result = uses.filter(use => use.candidateId === roll.candidateId), labels = [...new Set(result.map(use => use.status === 'adopted' ? 'AI 报告采用' : 'AI 报告未采用'))]; list.append(el('p', `${roll.ruleName || '未命名指令'} · d${roll.sides ?? '?'} = ${roll.result ?? '未投'} · ${REASONS[roll.reason] ?? '未记录筛选原因'}${roll.deckReshuffled ? ' · 已自动洗牌' : ''} · ${roll.command || '无指令'}${labels.length ? ` · ${labels.join('、')}` : ['selected','persistent'].includes(roll.reason) ? ' · 等待 AI 下一轮回复确认' : ''}`)); } last.append(list);
            } panel.append(last);
        } else {
            if (!config.enabled && (config.arcEnabled || config.pacingEnabled)) {
                const notice = el('div', null, 'ari-story-notice');
                notice.append(el('span','当前聊天的剧情增强尚未开启，剧作弧线与动态张力暂不会生效。'),
                    button('开启剧情增强', () => { config.enabled = true; save(); refresh({force:true}); }));
                panel.append(notice);
            }
            const arcCard = section('剧作弧线');
            const toggle = el('input'); toggle.type = 'checkbox'; toggle.checked = config.arcEnabled;
            const startArc = () => {
                if (config.arcEnabled && config.arc && setArcBeat(ctx.chat,0,config.arc.beats[0].title,config.arc,true)) void ctx.saveChat();
            };
            toggle.addEventListener('change', () => {
                config.arcEnabled = toggle.checked;
                if (config.arcEnabled && config.arc && !state.arcState && !visibleArcEvents(ctx.chat).some(e => e.arcId === config.arc.id)) startArc();
                save(); refresh({force:true});
            });
            const templates = el('select');
            for (const [id, arc] of Object.entries(STORY_ARC_TEMPLATES)) templates.append(new Option(arc.name,id));
            templates.value = templateId; templates.addEventListener('change', () => { templateId = templates.value; });
            arcCard.append(named('启用剧作弧线（按幕次自动调节基调、张力与主题）',toggle),
                named('内置弧线模板',templates), button('载入选中模板',() => {
                    config.arc = createArcFromTemplate(templateId); config.arcStartIndex = 0;
                    startArc(); save(); refresh({force:true});
                }), button('✦ 神谕定制专属弧线',() => options.openArcOracle?.()));
            if (!config.arc) { arcDraft = undefined; confirmArcExit = false; }
            if (config.arc) {
                if (arcDraft?.source !== JSON.stringify(config.arc)) {
                    arcDraft = createArcDraft(config.arc);
                    confirmArcExit = false;
                }
                const editor = details('编辑「' + config.arc.name + '」的幕次','arc-editor',expanded['arc-editor']);
                const fields = el('div'), message = el('p','','ari-story-error');
                const saveArc = (returnHome, errorBox) => {
                    try { config.arc = validateStoryArc(arcDraft.value); }
                    catch (error) { errorBox.textContent = error.message; editor.open = true; return; }
                    save(); arcDraft = undefined;
                    if (returnHome) changeView('home'); else refresh({force:true});
                };
                message.setAttribute('role','alert');
                const actions = el('div', null, 'ari-story-actions');
                const saveButton = button('保存弧线修改', () => saveArc(false, message));
                const badge = el('span','有未保存修改','ari-story-badge ari-arc-dirty-badge');
                badge.setAttribute('role','status');
                let exitNotice;
                const syncDirty = () => {
                    const isDirty = arcDraft.isDirty;
                    if (!isDirty && confirmArcExit) {
                        confirmArcExit = false;
                        if (exitNotice) exitNotice.hidden = true;
                    }
                    badge.hidden = !isDirty;
                    saveButton.className = isDirty ? 'ari-arc-save is-dirty' : 'ari-arc-save';
                };
                const exitError = el('p', '', 'ari-story-error');
                mountArcEditor(fields, arcDraft.value, store.groups, () => {
                    message.textContent = ''; exitError.textContent = ''; syncDirty();
                }, ctx);
                syncDirty();
                actions.append(saveButton, badge);
                editor.append(fields, message, actions);
                if (confirmArcExit) {
                    exitNotice = el('div', null, 'ari-story-notice ari-arc-exit-confirm');
                    const choices = el('div', null, 'ari-story-actions');
                    const stay = button('继续编辑', () => {
                        confirmArcExit = false; editor.open = true; refresh({force:true});
                        panel.querySelector?.('[data-story-details="arc-editor"] summary')?.focus();
                    });
                    choices.append(button('保存并返回', () => saveArc(true, exitError)), button('放弃修改并返回', () => {
                        arcDraft = undefined; changeView('home');
                    }), stay);
                    exitError.setAttribute('role','alert');
                    exitNotice.append(el('span', '剧作弧线有未保存的修改，返回前要保存吗？'), choices, exitError);
                    panel.append(exitNotice);
                }
                arcCard.append(editor);
            }
            panel.append(arcCard);
            const groups = section('随机指令来源', '从组库选择本聊天使用的指令。自动生成默认使用独立组，也可在自动生成设置中指定追加或替换的组。');
            for (const [key, title, help] of [['longGroupId','平时使用的随机指令','适合角色卡长期使用，切换场景后仍参与抽取。绑定不会改变随机指令页的选择。'],['sceneGroupId','当前场景追加的随机指令（可选）','与平时组共享每轮数量上限。本幕指定了有效组时优先使用该组，同一组每轮只抽一次。']]) {
                const groupCard = el('div', null, 'ari-story-group'); groupCard.append(el('h4', title), el('p', help, 'ari-story-help'));
                const select = el('select');
                populateGroupSelect(select, store.groups, {
                    ctx, leading: [[key === 'sceneGroupId' ? '不绑定' : '请选择', '']],
                    selected: config[key], missingLabel: '已删除的配置组（暂停）',
                });
                select.addEventListener('change', () => {
                    config[key] = select.value || null;
                    if (key === 'sceneGroupId') config.sceneGroupRevision = config[key] ? config.sceneRevision : null;
                    save(); refresh({force:true});
                });
                const available = config[key] && data(config[key]);
                const scenePaused = key === 'sceneGroupId' && config.sceneGroupRevision !== config.sceneRevision;
                const groupStatus = !config[key] ? '未绑定' : !available ? '配置组已删除，已停用' : scenePaused ? '当前场景已切换，旧场景指令已自动暂停' : key === 'sceneGroupId' && sceneChanged ? '场景已变化，发送时暂停' : key === 'sceneGroupId' && config.scenePath && sceneValue == null ? '场景变量未就绪，状态待确认' : '可用';
                const groupPicker = named('选择配置', select); select.setAttribute('aria-label', title);
                groupCard.append(groupPicker, el('p', `当前选择：${available ? available.name : config[key] ? '配置组已删除' : '未绑定'}`, 'ari-story-group-name'), el('p', `状态：${groupStatus}`, 'ari-story-help'));
                if (available && scenePaused) groupCard.append(button('继续沿用旧场景指令', () => { if (sceneChanged) { config.sceneValue = structuredClone(sceneValue); config.sceneRevision = narrativeId(); } config.sceneGroupRevision = config.sceneRevision; save(); refresh({force:true}); }));
                const group = data(config[key]); if (group) { const inspect = details('查看组内容（只读）', `group:${key}`, expanded[`group:${key}`]); group.rules.forEach(rule => { const part = el('div'); part.append(el('strong', `${rule.name} · d${rule.diceSides}${rule.enabled ? '' : ' · 已暂停'}`)); const commands = rule.diceSides === 100 ? rule.ranges.map(row => `${row.range}：${row.command}`) : rule.commands.slice(0, rule.diceSides).filter(Boolean); commands.forEach(command => part.append(el('p', command))); inspect.append(part); }); groupCard.append(inspect); }
                groups.append(groupCard);
            }
            groups.append(button('前往自动生成设置', () => options.openAutoSettings?.())); panel.append(groups);
            const pacing = el('input'); pacing.type = 'checkbox'; pacing.checked = config.pacingEnabled;
            pacing.addEventListener('change', () => { config.pacingEnabled = pacing.checked; save(); refresh({force:true}); });
            groups.append(named('启用动态张力曲线（自动调节高潮与喘息节奏）', pacing));
            const limits = section('剧情容量与筛选', '数量上限可留空表示不限，填 0 表示停止新增。指令预算由各组共享，固定要求另计。');
            for (const [key, label, help] of [
                ['activeThreadLimit','活跃故事线上限','新建和恢复时生效，调低上限会保留已有活跃线。'],
                ['eventBudget','剧情推动指令上限','每轮最多发送的剧情推动指令数。'],
                ['detailBudget','氛围描写指令上限','每轮最多发送的氛围描写指令数。'],
                ['topicCooldownTurns','主题冷却轮数','已分类的剧情推动指令触发后，间隔多少个用户轮才能再次触发；0 表示关闭。'],
            ]) {
                const input = el('input'), unlimited = key !== 'topicCooldownTurns';
                input.type = 'number'; input.min = '0'; input.step = '1'; input.required = !unlimited;
                input.value = config[key] ?? ''; if (unlimited) input.placeholder = '不限';
                input.addEventListener('change', () => {
                    const raw = input.value.trim(), value = raw === '' ? null : Number(raw);
                    if (input.validity?.badInput || (value === null ? !unlimited : !Number.isSafeInteger(value) || value < 0)) {
                        input.value = config[key] ?? '';
                        globalThis.toastr?.warning('请输入大于等于 0 的整数。');
                        return;
                    }
                    config[key] = value; save();
                });
                limits.append(named(label,input,help));
            }
            for (const [key, label] of [['threadsEnabled',trackingLabel],['dedupeTopics','每轮同一主题只选一条'],['dedupeThreads','每轮同一故事线只选一条'],
                ['showMechanics','允许正文公开骰点、DC、故事线与幕次术语（当前聊天，与技能检定同步）']]) {
                const input = el('input'); input.type = 'checkbox'; input.checked = config[key];
                input.addEventListener('change', () => { config[key] = input.checked; save(); });
                limits.append(named(label,input));
            }
            panel.append(limits);
            const prefs = section('生成指令时的内容要求', '仅在故事神谕生成新指令时作为偏好参考；实际发送节奏由剧作弧线与动态张力控制');
            const input = el('textarea'); input.rows = 4; input.placeholder = '例如：多一些日常互动，少一些冲突'; input.value = config.preferences; input.addEventListener('input', () => { config.preferences = input.value; save(); }); prefs.append(named('内容要求', input));
            const heading = el('div', null, 'ari-arc-topics-heading');
            heading.append(el('strong', '主题偏好'), el('small', '点击切换：平常 → ✦ 多一些 → ✕ 少一些'));
            prefs.append(heading);
            const chips = el('div', null, 'ari-topic-chips');
            chips.setAttribute('role', 'group');
            chips.setAttribute('aria-label', '生成新指令的主题偏好');
            for (const topic of NARRATIVE_TOPICS.filter(t => t !== 'general')) {
                chips.append(topicChip(topic, TOPICS[topic], config.topicPreferences[topic] ?? 'neutral',
                    { prefer: '多一些', reduce: '少一些' }, next => {
                        if (next === 'neutral') delete config.topicPreferences[topic];
                        else config.topicPreferences[topic] = next;
                        save();
                    }));
            }
            prefs.append(chips, el('p', autoTriggerSummary(auto), 'ari-story-help'), button('前往自动生成设置', () => options.openAutoSettings?.()));
            panel.append(prefs);
            const advanced = details('高级设置', 'advanced', expanded.advanced);
            const path = el('input'); path.id = 'ari-scene-path'; path.value = config.scenePath; path.placeholder = '例如 stat_data.场景.位置'; path.addEventListener('input', () => { config.scenePath = path.value; config.sceneValue = null; save(); }); advanced.append(named('MVU 场景路径（可留空）', path, '根据角色卡变量变化自动停用旧场景指令；不了解可留空。'));
            advanced.append(el('p', auto.enabled && auto.triggerOnSceneChange
                ? '场景变化自动唤醒神谕已开启。剧情增强运行且路径有效时生效。'
                : '场景变化自动唤醒神谕已关闭，可在自动生成设置中开启。', 'ari-story-help'));
            panel.append(advanced);
        }
        panel.scrollTop = scroll;
    };
    const flushPending = () => {
        if (pending && !pointerInteraction && !editingControlFocused()) refresh();
    };
    // A pointer click blurs an input before click fires. Do not replace the
    // target until its action has run, including non-focusable summaries.
    panel.addEventListener('pointerdown', () => { pointerInteraction = true; }, true);
    panel.addEventListener('click', () => { pointerInteraction = false; queueMicrotask(flushPending); });
    panel.addEventListener('pointercancel', () => { pointerInteraction = false; queueMicrotask(flushPending); });
    document.addEventListener('pointerup', event => {
        if (pointerInteraction && !panel.contains(event.target)) { pointerInteraction = false; queueMicrotask(flushPending); }
    }, true);
    panel.addEventListener('focusout', event => {
        if (!pending || pointerInteraction || (event.relatedTarget && panel.contains(event.relatedTarget))) return;
        queueMicrotask(flushPending);
    });
    function openSettings({ focusScenePath = false } = {}) {
        changeView('settings');
        if (focusScenePath) {
            const path = panel.querySelector('#ari-scene-path');
            path.closest('details').open = true;
            path.focus({ preventScroll: true });
            path.scrollIntoView({ block: 'center' });
        }
    }
    refresh(); return { refresh, openSettings };
}
