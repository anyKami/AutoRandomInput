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

export function summarizeCommandMetadata(rawMeta, { narrativeEnabled = true, persistentAllowed = false, getThreads = () => [], detailed = false } = {}) {
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return [];
    const tags = [];
    const add = (kind, text) => tags.push({ text, kind });
    if (narrativeEnabled && rawMeta.effect === 'detail') add('effect', '渲染氛围');
    if (narrativeEnabled && typeof rawMeta.topic === 'string' && rawMeta.topic !== 'general' && Object.hasOwn(TOPIC_LABELS, rawMeta.topic)) add('topic', TOPIC_LABELS[rawMeta.topic]);
    if (rawMeta.once === true) add('once', '一次性');
    if (narrativeEnabled && persistentAllowed && rawMeta.persistent === true) add('persistent', '每轮必发');
    if (narrativeEnabled && rawMeta.needsBinding === true) add('warn', '需重新绑定');
    else if (narrativeEnabled && typeof rawMeta.threadId === 'string' && rawMeta.threadId.trim()) {
        const threads = getThreads();
        const thread = Array.isArray(threads) && threads.find(item => item?.id === rawMeta.threadId);
        if (thread) add('thread', '剧情线：' + (shortText(thread.title, 10) || '未命名'));
        else add('warn', '跨聊天剧情线');
    }
    if (Array.isArray(rawMeta.conditions)) {
        const conditions = rawMeta.conditions
            .filter(condition => narrativeEnabled || condition?.type === 'skill')
            .map(condition => summarizeCondition(condition, detailed)).filter(Boolean);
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

export function mountMetadataEditor(container, getMeta, setMeta, { narrativeEnabled = false, persistentAllowed = false, getThreads = () => [] } = {}) {
    const details = document.createElement('details');
    const summary = document.createElement('summary'); details.append(summary);
    const title = document.createElement('span'); title.className = 'ari-meta-title'; title.textContent = '指令设置';
    const pills = document.createElement('span'); pills.className = 'ari-meta-summary';
    pills.setAttribute('role', 'group'); pills.setAttribute('aria-label', '指令设置摘要');
    summary.append(title, pills);
    const badge = document.createElement('span'); badge.className = 'ari-once-badge'; badge.textContent = '已触发'; badge.hidden = true; summary.append(badge);
    const meta = normalizeCommandMetadata(getMeta());
    const refreshSummary = () => renderMetadataPills(pills, summarizeCommandMetadata(meta, { narrativeEnabled, persistentAllowed, getThreads }));
    refreshSummary();
    const hint = text => {
        const note = document.createElement('small');
        note.className = 'ari-meta-help'; note.textContent = text;
        return note;
    };
    function commonChoice(key, title, help) {
        const label = document.createElement('label'), checkbox = document.createElement('input');
        label.className = 'ari-once-choice';
        checkbox.type = 'checkbox'; checkbox.checked = meta[key] === true;
        checkbox.setAttribute('aria-label', title);
        checkbox.setAttribute('aria-description', help);
        checkbox.addEventListener('change', () => { meta[key] = checkbox.checked; save(); });
        const copy = document.createElement('span');
        copy.className = 'ari-meta-choice-copy';
        copy.append(title, hint(help));
        label.append(checkbox, copy); details.append(label);
    }
    // Portable files do not distinguish a removed top-level link from a removed
    // condition link. Ask explicitly; never turn a condition into an active-thread gate.
    let associationChosen = !meta.needsBinding;
    const warning = document.createElement('p');
    warning.textContent = '请重新确认故事线绑定，并为每个故事线条件选择目标后再触发。';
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
    if (narrativeEnabled && persistentAllowed) commonChoice('persistent', '每轮必发，不占剧情名额', '适合排版格式、文风等固定要求');
    commonChoice('once', '本聊天只触发一次', '适合隐藏奇遇或重大转折，触发后自动跳过');

    function appendThreadChoices(input, savedId, threads = getThreads()) {
        for (const thread of threads) input.append(new Option(thread.title, thread.id));
        if (savedId && !threads.some(thread => thread.id === savedId)) {
            const unavailable = new Option('其他聊天的剧情线（当前不可用）', savedId);
            unavailable.disabled = true;
            input.append(unavailable);
        }
        input.value = savedId ?? '';
    }
    let conditionPanel = details;
    if (narrativeEnabled) {
        const advanced = document.createElement('details');
        advanced.className = 'ari-meta-advanced';
        advanced.open = meta.needsBinding === true;
        const heading = document.createElement('summary');
        heading.append('导演调度与触发条件', hint('由故事神谕自动配置，通常无需手动修改'));
        advanced.append(heading); details.append(advanced);
        conditionPanel = advanced;
        const row = document.createElement('div'); row.className = 'ari-group-actions'; advanced.append(row);
        const select = (label, values, current, changed, help) => {
            const wrapper = document.createElement('label'); wrapper.textContent = label;
            const input = document.createElement('select'); input.setAttribute('aria-label', label);
            for (const [value, text] of values) input.append(new Option(text, value));
            input.value = current;
            input.addEventListener('change', () => changed(input.value));
            wrapper.append(input);
            if (help) { wrapper.append(hint(help)); input.setAttribute('aria-description', help); }
            row.append(wrapper); return { input, wrapper };
        };
        select('指令类型', [['event','推进大事'],['detail','渲染氛围']], meta.effect, value => { meta.effect = value; save(); },
            '剧情增强会分别限制每轮数量，避免事件扎堆');
        select('内容分类', [['general', TOPIC_LABELS.general], ...NARRATIVE_TOPICS.filter(topic => topic !== 'general').map(topic => [topic, TOPIC_LABELS[topic]])], meta.topic, value => { meta.topic = value; save(); },
            '同类事件会自动冷却，张力和幕次也会调整各类事件的出现机会');
        const threads = getThreads();
        if (threads.length || meta.threadId) {
            const pendingBinding = '__ari_pending_binding__';
            const threadOptions = [['', '无关联']];
            if (!associationChosen) threadOptions.unshift([pendingBinding, '请选择关联方式']);
            const { input: association, wrapper } = select('仅在某条故事线进行中生效', threadOptions, '', value => {
                if (value === pendingBinding) return;
                associationChosen = true;
                if (value) meta.threadId = value; else delete meta.threadId;
                wrapper.hidden = !threads.length && !meta.threadId;
                save();
            }, '选择故事线后，这条指令只在该线活跃时触发');
            appendThreadChoices(association, meta.threadId, threads);
            if (!associationChosen) {
                association.children[0].disabled = true;
                association.value = pendingBinding;
            }
        } else if (!associationChosen) {
            const clear = document.createElement('button');
            clear.type = 'button'; clear.textContent = '确认不关联故事线';
            clear.addEventListener('click', () => { associationChosen = true; clear.hidden = true; save(); });
            advanced.append(clear);
        }
        advanced.append(warning);
    }
    const heading = document.createElement('p'); heading.textContent = '触发条件（全部满足才触发）'; conditionPanel.append(heading);
    if (!narrativeEnabled) conditionPanel.append(hint('普通模式检查本轮技能检定；其余条件在开启剧情增强后生效。'));
    const conditions = document.createElement('div'); conditionPanel.append(conditions);
    const defaults = { stat: { path: 'stat_data.', op: 'eq', value: '' }, thread: { threadId: '', status: 'active' },
        skill: { outcome: 'critical_failure', skillName: '', includePassive: false } };
    const draw = () => {
        conditions.replaceChildren();
        meta.conditions.forEach((condition, index) => {
            const item = document.createElement('div'), kind = document.createElement('select'); kind.setAttribute('aria-label', `条件 ${index + 1} 类型`);
            const kinds = [['stat','MVU 变量'],['thread','剧情线状态'],['skill','本轮技能检定']];
            if (condition.type === 'label') kinds.push(['label','场景标签（旧条件）']);
            for (const [value, text] of kinds) kind.append(new Option(text, value));
            kind.value = condition.type;
            kind.addEventListener('change', () => {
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
    const add = document.createElement('button'); add.type='button'; add.textContent='＋ 添加条件'; add.addEventListener('click', () => {
        const type = narrativeEnabled ? 'stat' : 'skill';
        meta.conditions.push({ type, ...defaults[type] }); save(); draw();
    }); conditionPanel.append(add);
    container.append(details);
}

export function mountNarrativeUI(dialog, getContext, onChange = () => {}, options = {}) {
    return mountNarrativePanel(dialog, getContext, onChange, options);
}
