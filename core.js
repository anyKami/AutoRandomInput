import { SETTINGS_KEY, collectDrawState, selectedExtra } from './draw-state.js';

export { SETTINGS_KEY };
export const THEMES = { navy: '深海蓝', graphite: '石墨黑', forest: '森林绿', plum: '暮紫', paper: '暖白' };
export const DICE_SIDES = [...Array.from({ length: 10 }, (_, index) => index + 1), 20, 100];
export const MAX_COMMANDS = 20;
export const AUTO_GROUP_PREFIX = '神谕自动 · ';

export const NARRATIVE_TOPICS = ['daily', 'relationship', 'clue', 'opportunity', 'obstacle', 'conflict', 'callback', 'atmosphere', 'general'];
export const SKILL_CONDITION_OUTCOMES = Object.freeze({
    critical_failure: '大失败', critical_success: '大成功', failure: '任意失败', pass: '任意通过',
});

export function checkSkillCondition(condition, skillTurn, passiveSkill) {
    if (condition?.type !== 'skill' || (condition.skillName !== undefined && typeof condition.skillName !== 'string')) return false;
    const name = condition.skillName?.trim();
    const matches = result => {
        if (!result || (name && result.name?.trim() !== name)) return false;
        switch (condition.outcome) {
        case 'critical_failure': return result.critical === 'failure';
        case 'critical_success': return result.critical === 'success';
        case 'failure': return result.passed === false;
        case 'pass': return result.passed === true;
        default: return false;
        }
    };
    return (Array.isArray(skillTurn?.results) && skillTurn.results.some(matches)) ||
        (condition.includePassive === true && matches(passiveSkill));
}

// Metadata lives next to the old string slots so existing configurations and
// integrations can continue treating commands as strings.
export function normalizeCommandMetadata(value) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return {
        effect: source.effect === 'detail' ? 'detail' : 'event',
        topic: NARRATIVE_TOPICS.includes(source.topic) ? source.topic : 'general',
        conditions: Array.isArray(source.conditions) ? structuredClone(source.conditions) : [],
        once: source.once === true,
        ...(typeof source.threadId === 'string' && source.threadId ? { threadId: source.threadId } : {}),
        ...(source.needsBinding === true ? { needsBinding: true } : {}),
        ...(source.persistent === true ? { persistent: true } : {}),
    };
}

function normalizeRanges(ranges) {
    return (Array.isArray(ranges) ? ranges : []).map(row => ({
        range: typeof row?.range === 'string' ? row.range : '',
        command: typeof row?.command === 'string' ? row.command : '',
        ...(row?.metadata ? { metadata: normalizeCommandMetadata(row.metadata) } : {}),
    }));
}

// Keep incomplete input as a saved draft; only valid, non-overlapping tables may roll.
export function validateCommandRanges(ranges) {
    const entries = [];
    const errors = [];
    normalizeRanges(ranges).forEach((row, index) => {
        const text = row.range.trim();
        if (!text && !row.command.trim()) return;
        const match = /^(\d+)(?:\s*[-–—－]\s*(\d+))?$/.exec(text);
        const start = Number(match?.[1]);
        const end = Number(match?.[2] ?? match?.[1]);
        if (!match || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 100 || start > end) {
            errors.push({ indexes: [index], message: `第 ${index + 1} 行：请填写 1–100 内的整数范围（如 1-14 或 50），起点不能大于终点。` });
            return;
        }
        for (const previous of entries) {
            if (start <= previous.end && end >= previous.start) {
                errors.push({ indexes: [previous.index, index], message: `第 ${previous.index + 1} 行与第 ${index + 1} 行范围重叠（${Math.max(start, previous.start)}–${Math.min(end, previous.end)}）。` });
            }
        }
        entries.push({ ...row, index, start, end, range: start === end ? String(start) : `${start}-${end}` });
    });
    const covered = new Set();
    for (const entry of entries) for (let point = entry.start; point <= entry.end; point++) covered.add(point);
    return { valid: !errors.length, entries, errors, coveredCount: covered.size };
}

// These are local identifiers, not security tokens; allow ordinary HTTP deployments too.
function newId() {
    return globalThis.crypto?.randomUUID?.() ?? `ari_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

export function createRule(name, source) {
    return {
        id: newId(),
        name,
        enabled: source?.enabled !== false,
        drawMode: source?.drawMode === 'deck' ? 'deck' : 'dice',
        diceSides: source?.diceSides ?? 10,
        commands: Array.from({ length: MAX_COMMANDS }, (_, index) => source?.commands?.[index] ?? ''),
        commandMetadata: Array.from({ length: MAX_COMMANDS }, (_, index) => normalizeCommandMetadata(source?.commandMetadata?.[index])),
        ranges: normalizeRanges(source?.ranges),
    };
}

export function createGroup(name, source) {
    return {
        id: newId(),
        name,
        // New copies and imports are manual even when their names retain the legacy prefix.
        ...(name?.startsWith(AUTO_GROUP_PREFIX) ? { autoGenerated: false } : {}),
        rules: source?.rules?.map(rule => createRule(rule.name, rule)) ?? [createRule('骰子指令 1')],
    };
}

export function createSampleGroup() {
    const group = createGroup('通用剧情样板');
    group.rules = [
        createRule('自动肘击', { diceSides: 1, commands: [[
            '- 仅针对 <content></content> 标签内的内容生效：请生成2500字以上的长文。要求合并细碎段落，保持长短段错落有致，全文中“只有一句话的段落”上限为5个。',
            '- 必须在末尾输出最新 MVU。严禁复制旧数据或仅做简单更改！强行遍历所有规则清单，根据当前最新互动，对每一个变量进行深度重算。',
            '- 拒绝性格极端化！设定仅为“偏向”而非“绝对”。强制展现人物灰度，在合理情境中自然流露性格的模糊地带与细腻侧面。禁止生硬反转，打破非黑即白，深挖复杂人性的真实底色。',
        ].join('\n')] }),
        createRule('进展判定', { diceSides: 6, commands: [
            '让当前行动遭遇失败，未能达成预期目标，失败原因应符合已有情境。',
            '让当前行动遇到意料之外的阻力，需要克服新的障碍才能继续推进。',
            '让当前行动出现一点小问题，但整体仍能继续推进。',
            '让当前行动按预期推进，取得正常、合理的结果。',
            '让当前行动顺利推进，并带来一项小小的意外收获。',
            '让当前行动取得远超预期的成果，带来显著且合理的额外收益。',
        ] }),
        createRule('情绪氛围', { diceSides: 4, commands: [
            '让对话的氛围更加轻松，用自然的幽默拉近人物之间的距离。',
            '增加一点含蓄的紧张感，用停顿与眼神交流来表现。',
            '让人物坦诚地表达此刻的感受，保持情绪变化自然。',
            '为场景增添温暖的细节，展现人物彼此关心的一面。',
        ] }),
        createRule('叙事节奏', { diceSides: 3, commands: [
            '适当加快叙事节奏，推动情节进入下一个自然的节点。',
            '适当放慢节奏，细致描写动作与环境之间的互动。',
            '保持当前节奏，为用户的下一次回应留下空间。',
        ] }),
    ];
    return group;
}

export function normalizeSettings(value = {}) {
    const groups = (Array.isArray(value?.groups) ? value.groups : [])
        .filter(group => group && typeof group.id === 'string' && typeof group.name === 'string')
        .map(group => ({
            id: group.id,
            name: group.name,
            ...(typeof group.autoGenerated === 'boolean' ? { autoGenerated: group.autoGenerated } : {}),
            // Previous single-die groups become one rule without losing their hidden slots.
            rules: (Array.isArray(group.rules) && group.rules.length ? group.rules : [group]).map((rule, index) => ({
                id: typeof rule?.id === 'string' && rule !== group ? rule.id : newId(),
                name: typeof rule?.name === 'string' && rule !== group && rule.name.trim() ? rule.name : `骰子指令 ${index + 1}`,
                enabled: rule?.enabled !== false,
                drawMode: rule?.drawMode === 'deck' ? 'deck' : 'dice',
                diceSides: DICE_SIDES.includes(rule?.diceSides) ? rule.diceSides : 10,
                commands: Array.from({ length: MAX_COMMANDS }, (_, slot) => typeof rule?.commands?.[slot] === 'string' ? rule.commands[slot] : ''),
                commandMetadata: Array.from({ length: MAX_COMMANDS }, (_, slot) => normalizeCommandMetadata(rule?.commandMetadata?.[slot])),
                ranges: normalizeRanges(rule?.ranges),
            })),
        }));
    if (!groups.length) groups.push(createGroup('默认配置'));
    return {
        enabled: value?.enabled === true,
        stealthMode: value?.stealthMode === true,
        includeRollResult: value?.includeRollResult === true,
        theme: Object.hasOwn(THEMES, value?.theme) ? value.theme : 'navy',
        activeGroupId: groups.some(group => group.id === value?.activeGroupId) ? value.activeGroupId : groups[0].id,
        groups,
    };
}

export function activeGroup(settings) {
    return settings.groups.find(group => group.id === settings.activeGroupId) ?? settings.groups[0];
}

export function uniqueGroupName(settings, base) {
    return uniqueName(settings.groups, base);
}

export function uniqueName(items, base) {
    let name = base;
    for (let suffix = 2; items.some(item => item.name === name); suffix++) name = `${base} ${suffix}`;
    return name;
}

export function rollDice(sides, random = Math.random) {
    if (!DICE_SIDES.includes(sides)) throw new RangeError('骰子面数必须为 1–10、20 或 100');
    return Math.floor(random() * sides) + 1;
}

export function makeBlock(command, stealth) {
    if (!command.trim()) return { block: '', display: '' };
    if (stealth) {
        // HTML comments must never contain a closing delimiter, including --!>.
        const escaped = command.replaceAll('--', '-&#45;');
        return { block: `\n\n<!--\n${escaped}\n-->`, display: '' };
    }
    const display = `\n\n> **本轮指令**\n> ${command.split('\n').join('\n> ')}`;
    return { block: display, display };
}

// Match the exact recorded fragment, never generic HTML comments or another plugin's tags.
function replaceBlock(text, record, replacement = '') {
    if (!record?.block || typeof text !== 'string') return text;
    const start = text.lastIndexOf(record.block);
    if (start < 0 || text.indexOf(record.block) !== start) return text;
    return text.slice(0, start) + replacement + text.slice(start + record.block.length);
}

export function displayMessage(text, record) {
    return replaceBlock(text, record, record?.display ?? '');
}

function ruleSlots(rule, ranges) {
    if (ranges) return ranges.entries.map(entry => ({ ...entry, slotKey: `range:${entry.range}` }));
    return Array.from({ length: rule.diceSides }, (_, index) => ({
        start: index + 1, end: index + 1, command: rule.commands[index] ?? '',
        metadata: rule.commandMetadata?.[index], slotKey: `slot:${index}`,
    }));
}

function deckPools(slots, history) {
    const full = slots.filter(slot => slot.command.trim() && !(slot.metadata?.once && history?.once.has(slot.slotKey)));
    return { full, remaining: full.filter(slot => !history?.drawn.has(slot.slotKey)) };
}

export function deckStatus(rule, history) {
    const ranges = rule.diceSides === 100 ? validateCommandRanges(rule.ranges) : null;
    if (ranges && !ranges.valid) return null;
    const slots = ruleSlots(rule, ranges);
    const { full, remaining } = deckPools(slots, history);
    return { total: slots.filter(slot => slot.command.trim()).length, available: full.length, remaining: remaining.length };
}

// Both normal and narrative rolls draw the same candidate. Narrative filtering
// decides separately whether that candidate actually consumes the card.
export function drawRule(rule, history, random = Math.random) {
    const drawMode = rule.drawMode === 'deck' ? 'deck' : 'dice';
    const roll = { ruleId: rule.id, ruleName: rule.name, sides: rule.diceSides, drawMode,
        result: null, slotKey: null, skipped: true, deckReshuffled: false, onceTriggered: false };
    const ranges = rule.diceSides === 100 ? validateCommandRanges(rule.ranges) : null;
    if (ranges && !ranges.valid) {
        roll.error = ranges.errors.map(error => error.message).join('；');
        return { roll };
    }
    const slots = ruleSlots(rule, ranges);
    let slot;
    if (drawMode === 'deck') {
        const { full, remaining } = deckPools(slots, history);
        if (!full.length) { roll.reason = 'deck_exhausted'; return { roll }; }
        roll.deckReshuffled = !remaining.length;
        const pool = remaining.length ? remaining : full;
        // One uniform point across the surviving ranges determines both the
        // width-weighted card and a uniform result inside it.
        const points = pool.reduce((total, card) => total + card.end - card.start + 1, 0);
        let offset = Math.floor(random() * points);
        for (const card of pool) {
            const width = card.end - card.start + 1;
            if (offset < width) { slot = card; roll.result = card.start + offset; break; }
            offset -= width;
        }
    } else {
        roll.result = rollDice(rule.diceSides, random);
        slot = slots.find(card => card.start <= roll.result && roll.result <= card.end);
    }
    if (ranges) Object.assign(roll, { range: slot?.range ?? '', rangeIndex: slot?.index ?? null, uncovered: !slot });
    roll.slotKey = slot?.slotKey ?? null;
    const command = slot?.command ?? '';
    if (command.trim() && slot.metadata?.once && history?.once.has(roll.slotKey)) roll.reason = 'once_used';
    roll.skipped = !command.trim() || !!roll.reason;
    return { roll, command, metadata: slot?.metadata };
}

export function createRollRecord(settings, random = Math.random, drawState, skillContext = {}) {
    const group = activeGroup(settings);
    const commands = [];
    const rolls = group.rules.filter(rule => rule.enabled).map(rule => {
        const { roll, command, metadata } = drawRule(rule, drawState?.get(rule.id), random);
        const conditions = metadata?.conditions?.filter(condition => condition?.type === 'skill');
        if (!roll.skipped && conditions?.length) {
            roll.skillConditions = structuredClone(conditions);
            if (!conditions.every(condition => checkSkillCondition(condition, skillContext.skills, skillContext.passiveSkill))) {
                roll.reason = 'conditions';
                roll.skipped = true;
                roll.deckReshuffled = false;
            }
        }
        if (!roll.skipped) {
            commands.push(settings.includeRollResult ? `${command}\n（投掷结果：d${rule.diceSides} = ${roll.result}）` : command);
            roll.onceTriggered = metadata?.once === true;
        }
        return roll;
    });
    return { groupId: group.id, groupName: group.name, rolls,
        ...makeBlock(commands.join('\n\n'), settings.stealthMode) };
}

export function hasStatefulDraw(record) {
    return record?.rolls?.some(roll => roll.drawMode === 'deck' || roll.onceTriggered || roll.reason === 'once_used' || roll.skillConditions?.length);
}

export function clearPreviousBlocks(chat, messageId, passiveOnly = false) {
    const changedIds = [];
    chat.forEach((old, index) => {
        if (index === messageId || !old?.is_user || old.is_system) return;
        const previous = selectedExtra(old)?.[SETTINGS_KEY];
        if (passiveOnly && !previous?.passiveSkill?.injected) return;
        const cleaned = replaceBlock(old.mes, previous);
        if (cleaned === old.mes) return;
        old.mes = cleaned;
        if ((!previous.narrative && (hasStatefulDraw(previous) || Object.hasOwn(previous, 'passiveSkill'))) ||
            (previous.narrative?.promptSuppressed && previous.passiveSkill?.injected)) {
            previous.drawSnapshot = { fullBlock: previous.block, fullDisplay: previous.display };
        }
        previous.block = '';
        previous.display = '';
        delete old.extra?.token_count;
        delete selectedExtra(old)?.token_count;
        changedIds.push(index);
    });
    return changedIds;
}

export function processMessage(chat, messageId, settings, random = Math.random, preparedRecord = null, recordFactory = null) {
    const message = chat[messageId];
    if ((!settings.enabled && !preparedRecord && !recordFactory) || !message?.is_user || message.is_system ||
        typeof message.mes !== 'string' || !message.mes.trim() || selectedExtra(message)?.[SETTINGS_KEY]) return null;

    const record = preparedRecord ? { ...preparedRecord } : recordFactory ? recordFactory()
        : createRollRecord(settings, random, collectDrawState(chat, messageId));
    // Prepared commands have already passed through recall and the host's input processing.
    // If another processor rewrote them, retain the roll without appending or claiming new text.
    if (preparedRecord && record.block && !message.mes.includes(record.block)) {
        record.block = '';
        record.display = '';
    }
    const changedIds = clearPreviousBlocks(chat, messageId);

    const extra = selectedExtra(message) ?? {};
    const swipe = message.swipe_info?.[message.swipe_id ?? 0];
    if (swipe) swipe.extra = extra;
    extra[SETTINGS_KEY] = record;
    // Keep other extensions' live fields and leave inactive swipe objects untouched.
    message.extra = !message.extra || message.extra === extra ? extra : { ...message.extra, [SETTINGS_KEY]: record };
    if (!preparedRecord) message.mes += record.block;
    if (record.block) {
        delete message.extra.token_count;
        delete extra.token_count;
    }
    changedIds.push(messageId);
    return { changedIds, record };
}

export function removeLegacyMarkers(chat) {
    const changedIds = [];
    chat.forEach((message, index) => {
        if (!message?.is_user || message.is_system) return;
        const record = selectedExtra(message)?.[SETTINGS_KEY];
        if (!record?.block) return;
        const visible = record.block.match(/^\n\n<!-- ARI:([^\s>]+) -->([\s\S]*)\n<!-- \/ARI:\1 -->$/);
        const hidden = record.block.match(/^\n\n<!-- ARI:([^\s>]+)\n([\s\S]*)\n\/ARI:\1 -->$/);
        if (!visible && !hidden) return;
        const block = visible ? visible[2] : `\n\n<!--\n${hidden[2]}\n-->`;
        const cleaned = replaceBlock(message.mes, record, block);
        if (cleaned === message.mes) return;
        message.mes = cleaned;
        record.block = block;
        record.display = visible ? block : '';
        delete message.extra?.token_count;
        delete selectedExtra(message)?.token_count;
        changedIds.push(index);
    });
    return changedIds;
}
