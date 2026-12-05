import { NARRATIVE_TOPICS, SKILL_CONDITION_OUTCOMES, normalizeCommandMetadata } from './core.js';
import { mountNarrativePanel } from './narrative-panel.js';

const TOPIC_LABELS = { daily: '日常', relationship: '关系', clue: '线索', opportunity: '机会', obstacle: '阻碍', conflict: '冲突', callback: '旧事回访', atmosphere: '氛围', general: '未分类' };

function shortText(value, limit) {
    if (typeof value !== 'string') return '';
    const characters = Array.from(value.trim());
    return characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : characters.join('');
}

function summarizeCondition(condition, detailed) {
    switch (condition?.type) {
    case 'skill': {
        const outcome = typeof condition.outcome === 'string' ? condition.outcome.trim() : '';
        if (!outcome) return '技能条件';
        const name = detailed && shortText(condition.skillName, 10);
        const label = Object.hasOwn(SKILL_CONDITION_OUTCOMES, outcome) ? SKILL_CONDITION_OUTCOMES[outcome] : outcome;
        return '技能：' + (name ? name + '·' : '') + label;
    }
    case 'label': {
        const label = shortText(condition.value, 8);
        return label ? '标签：' + label : '标签条件';
    }
    case 'stat': {
        if (!detailed) return 'MVU条件';
        const path = typeof condition.path === 'string' ? condition.path.trim().split('.') : [];
        return path.length > 1 && path[0] === 'stat_data' && path.every(key => key.trim() && !['__proto__', 'constructor', 'prototype'].includes(key))
            ? 'MVU：' + shortText(path.at(-1), 10) : 'MVU条件';
    }
    case 'thread': return '剧情线条件';
    default: return '';
    }
}

export function summarizeCommandMetadata(rawMeta, { persistentAllowed = false, getThreads = () => [], detailed = false } = {}) {
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return [];
    const tags = [];
    const add = (kind, text) => tags.push({ text, kind });
    if (rawMeta.effect === 'detail') add('effect', '氛围描写');
    if (typeof rawMeta.topic === 'string' && rawMeta.topic !== 'general' && Object.hasOwn(TOPIC_LABELS, rawMeta.topic)) add('topic', TOPIC_LABELS[rawMeta.topic]);
    if (rawMeta.once === true) add('once', '一次性');
    if (persistentAllowed && rawMeta.persistent === true) add('persistent', '常驻');
    if (rawMeta.needsBinding === true) add('warn', '需重新绑定');
    else if (typeof rawMeta.threadId === 'string' && rawMeta.threadId.trim()) {
        const threads = getThreads();
        const thread = Array.isArray(threads) && threads.find(item => item?.id === rawMeta.threadId);
        if (thread) add('thread', '剧情线：' + (shortText(thread.title, 10) || '未命名'));
        else add('warn', '跨聊天剧情线');
    }
    if (Array.isArray(rawMeta.conditions)) {
        const conditions = rawMeta.conditions.map(condition => summarizeCondition(condition, detailed)).filter(Boolean);
        for (const text of conditions.slice(0, 2)) add('condition', text);
        if (conditions.length > 2) add('condition', '+' + (conditions.length - 2) + ' 条条件');
    }
    return tags;
}

export function renderMetadataPills(container, tags) {
    container.replaceChildren(...tags.map(({ text, kind }) => {
        const pill = document.createElement('span');
        pill.className = 'ari-meta-pill';
        pill.setAttribute('data-kind', kind);
        pill.textContent = text;
        return pill;
    }));
}

export function mountMetadataEditor(container, getMeta, setMeta, { persistentAllowed = false, getThreads = () => [] } = {}) {
    const details = document.createElement('details');
    const summary = document.createElement('summary'); details.append(summary);
    const title = document.createElement('span'); title.className = 'ari-meta-title'; title.textContent = '指令设置';
    const pills = document.createElement('span'); pills.className = 'ari-meta-summary';
    pills.setAttribute('role', 'group'); pills.setAttribute('aria-label', '指令设置摘要');
    summary.append(title, pills);
    const badge = document.createElement('span'); badge.className = 'ari-once-badge'; badge.textContent = '已触发'; badge.hidden = true; summary.append(badge);
    const meta = normalizeCommandMetadata(getMeta());
    const refreshSummary = () => renderMetadataPills(pills, summarizeCommandMetadata(meta, { persistentAllowed, getThreads }));
    refreshSummary();
    const row = document.createElement('div'); row.className = 'ari-group-actions'; details.append(row);
    const select = (label, values, current, changed) => {
        const wrapper = document.createElement('label'); wrapper.textContent = label;
        const input = document.createElement('select'); input.setAttribute('aria-label', label); values.forEach(([value, text]) => input.append(new Option(text, value)));
        input.value = current; input.addEventListener('change', () => changed(input.value)); wrapper.append(input); row.append(wrapper);
        return input;
    };
    // Portable files do not distinguish a removed top-level link from a removed
    // condition link. Ask explicitly; never turn a condition into an active-thread gate.
    let associationChosen = !meta.needsBinding;
    const warning = document.createElement('p');
    warning.textContent = '此指令需要重新确认剧情线绑定：在“剧情线”选择“无关联”或具体剧情线，并分别选择每个剧情线条件的目标后才能触发。';
    warning.hidden = !meta.needsBinding;
    const save = () => {
        const missingCondition = meta.conditions.some(condition => condition?.type === 'thread' &&
            !(typeof condition.threadId === 'string' && condition.threadId.trim()));
        if (!associationChosen || missingCondition) meta.needsBinding = true;
        else delete meta.needsBinding;
        warning.hidden = !meta.needsBinding;
        refreshSummary();
        setMeta(structuredClone(meta));
    };
    select('效果', [['event','剧情推动'],['detail','氛围描写']], meta.effect, value => { meta.effect = value; save(); });
    const onceLabel = document.createElement('label'), once = document.createElement('input');
    onceLabel.className = 'ari-once-choice';
    once.type = 'checkbox'; once.checked = meta.once;
    once.addEventListener('change', () => { meta.once = once.checked; save(); });
    onceLabel.append(once, ' 一次性事件（本聊天触发后不再重复）'); details.append(onceLabel);
    select('主题', NARRATIVE_TOPICS.map(topic => [topic, TOPIC_LABELS[topic]]), meta.topic, value => { meta.topic = value; save(); });
    function appendThreadChoices(input, savedId) {
        const threads = getThreads();
        for (const thread of threads) input.append(new Option(thread.title, thread.id));
        if (savedId && !threads.some(thread => thread.id === savedId)) {
            const unavailable = new Option('其他聊天的剧情线（当前不可用）', savedId);
            unavailable.disabled = true;
            input.append(unavailable);
        }
        input.value = savedId ?? '';
    }
    const pendingBinding = '__ari_pending_binding__';
    const threadOptions = [['', '无关联']];
    if (!associationChosen) threadOptions.unshift([pendingBinding, '请选择关联方式']);
    const association = select('剧情线', threadOptions, '', value => {
        if (value === pendingBinding) return;
        associationChosen = true;
        if (value) meta.threadId = value; else delete meta.threadId;
        save();
    });
    appendThreadChoices(association, meta.threadId);
    if (!associationChosen) {
        association.children[0].disabled = true;
        association.value = pendingBinding;
    }
    details.append(warning);
    if (persistentAllowed) {
        const label = document.createElement('label'), checkbox = document.createElement('input');
        label.className = 'ari-once-choice';
        checkbox.type = 'checkbox'; checkbox.checked = meta.persistent === true;
        checkbox.addEventListener('change', () => { meta.persistent = checkbox.checked; save(); }); label.append(checkbox, ' 显式常驻（不占预算）'); details.append(label);
    }
    const heading = document.createElement('p'); heading.textContent = '条件：全部满足才触发'; details.append(heading);
    const conditions = document.createElement('div'); details.append(conditions);
    const draw = () => {
        conditions.replaceChildren();
        meta.conditions.forEach((condition, index) => {
            const item = document.createElement('div'), kind = document.createElement('select'); kind.setAttribute('aria-label', `条件 ${index + 1} 类型`);
            [['stat','MVU 变量'],['label','场景标签'],['thread','剧情线状态'],['skill','本轮技能检定']].forEach(([value,text]) => kind.append(new Option(text,value))); kind.value = condition.type;
            kind.addEventListener('change', () => {
                const defaults = { stat: { path: 'stat_data.', op: 'eq', value: '' }, label: { value: '' },
                    thread: { threadId: '', status: 'active' }, skill: { outcome: 'critical_failure', skillName: '', includePassive: false } };
                meta.conditions[index] = { type: kind.value, ...defaults[kind.value] };
                save(); draw();
            }); item.append(kind);
            const field = (placeholder, value, change) => { const input = document.createElement('input'); input.placeholder = placeholder; input.setAttribute('aria-label', `条件 ${index + 1} ${placeholder}`); input.value = value ?? ''; input.addEventListener('input', () => { change(input.value); save(); }); item.append(input); };
            if (condition.type === 'stat') {
                field('stat_data.路径', condition.path, value => { condition.path = value; });
                const op = document.createElement('select'); op.setAttribute('aria-label', `条件 ${index + 1} 运算符`); ['eq','ne','gt','gte','lt','lte','contains'].forEach(value => op.append(new Option(value,value))); op.value = condition.op; op.addEventListener('change', () => { condition.op = op.value; save(); }); item.append(op);
                const type = document.createElement('select'); type.setAttribute('aria-label', `条件 ${index + 1} 值类型`); [['string','文字'],['number','数字'],['boolean','布尔']].forEach(([value,text]) => type.append(new Option(text,value))); type.value = typeof condition.value; item.append(type);
                const value = document.createElement('input'); value.placeholder = '比较值'; value.setAttribute('aria-label', `条件 ${index + 1} 比较值`); value.value = String(condition.value ?? ''); const update = () => { const raw = value.value; const valid = type.value === 'number' ? raw.trim() !== '' && Number.isFinite(Number(raw)) : type.value === 'boolean' ? ['true','false'].includes(raw) : true; condition.value = !valid ? '' : type.value === 'number' ? Number(raw) : type.value === 'boolean' ? raw === 'true' : raw; value.setCustomValidity(valid ? '' : '请输入有效的比较值'); save(); }; type.addEventListener('change', update); value.addEventListener('input', update); item.append(value);
            } else if (condition.type === 'skill') {
                const outcome = document.createElement('select');
                outcome.setAttribute('aria-label', `条件 ${index + 1} 检定结果`);
                for (const [value, text] of Object.entries(SKILL_CONDITION_OUTCOMES)) outcome.append(new Option(text, value));
                outcome.value = condition.outcome;
                outcome.addEventListener('change', () => { condition.outcome = outcome.value; save(); });
                item.append(outcome);
                field('留空匹配任意技能', condition.skillName, value => { condition.skillName = value; });
                const label = document.createElement('label'), passive = document.createElement('input');
                label.className = 'ari-once-choice';
                passive.type = 'checkbox'; passive.checked = condition.includePassive === true;
                passive.setAttribute('aria-label', `条件 ${index + 1} 包含被动暗骰`);
                passive.addEventListener('change', () => { condition.includePassive = passive.checked; save(); });
                label.append(passive, ' 包含被动暗骰'); item.append(label);
            } else if (condition.type === 'label') field('场景标签', condition.value, value => { condition.value = value; });
            else if (condition.type === 'thread') {
                const thread = document.createElement('select');
                thread.setAttribute('aria-label', `条件 ${index + 1} 剧情线`);
                thread.append(new Option('选择剧情线', ''));
                appendThreadChoices(thread, condition.threadId);
                thread.addEventListener('change', () => { condition.threadId = thread.value; save(); });
                item.append(thread);
                const status = document.createElement('select'); status.setAttribute('aria-label', `条件 ${index + 1} 剧情线状态`); [['active','活跃'],['paused','暂停'],['completed','已结束']].forEach(([value,text]) => status.append(new Option(text,value))); status.value = condition.status; status.addEventListener('change', () => { condition.status = status.value; save(); }); item.append(status);
            }
            const remove = document.createElement('button'); remove.type='button'; remove.textContent='删除条件'; remove.addEventListener('click', () => { meta.conditions.splice(index,1); save(); draw(); }); item.append(remove); conditions.append(item);
        });
    }; draw();
    const add = document.createElement('button'); add.type='button'; add.textContent='＋ 添加条件'; add.addEventListener('click', () => { meta.conditions.push({ type:'stat', path:'stat_data.', op:'eq', value:'' }); save(); draw(); }); details.append(add);
    container.append(details);
}

export function mountNarrativeUI(dialog, getContext, onChange = () => {}, options = {}) {
    return mountNarrativePanel(dialog, getContext, onChange, options);
}
