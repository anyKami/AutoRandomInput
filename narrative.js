import { SETTINGS_KEY, checkSkillCondition, drawRule, makeBlock, normalizeCommandMetadata } from './core.js';
import { collectDrawState, selectedExtra } from './draw-state.js';

import { constrainPacing, initialPacing, nextPacing, weightedOrder } from './pacing.js';
import { normalizeStoryArc, foldArcState } from './story-arc.js';

export const NARRATIVE_KEY = 'auto_random_input_narrative';
export const REPORT_FIELD = '剧情回报';
export const REPORT_PATH = `随机指令工作台.${REPORT_FIELD}`;
export const narrativeId = () => globalThis.crypto?.randomUUID?.() ?? `ari_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const nonnegativeInt = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
const capacity = (value, fallback) => value === null ? null : nonnegativeInt(value, fallback);
export const hasThreadCapacity = (threads, limit) => limit === null || threads.filter(t => t.status === 'active').length < nonnegativeInt(limit, 3);
export function summarizeThreads(threads) {
    const active = threads.filter(item => item.status === 'active');
    if (!active.length) return '';
    const lines = active.map(thread => thread.id);
    let remaining = Math.max(1500, 500 * active.length) - lines.join('\n').length;
    // Reserve a label for each relevant thread before adding optional history.
    const titleSpace = Math.max(0, Math.floor(remaining / active.length));
    for (const [index, thread] of active.entries()) {
        const title = ('：' + thread.title).slice(0, titleSpace);
        lines[index] += title;
        remaining -= title.length;
    }
    for (const [index, thread] of active.entries()) {
        for (const part of [`；起因：${thread.cause}`, `；未解决：${thread.question}`, ...thread.facts.map(f => `；已记录：${f.fact}`)]) {
            if (part.length > remaining) continue;
            lines[index] += part;
            remaining -= part.length;
        }
    }
    return lines.join('\n');
}
export function normalizeNarrativeConfig(value = {}) {
    if (!object(value)) value = {};
    return { pacingEnabled: value.pacingEnabled === true, enabled: value.enabled === true, threadsEnabled: value.threadsEnabled === true,
        arcEnabled: value.arcEnabled === true, arc: normalizeStoryArc(value.arc),
        arcStartIndex: Number.isSafeInteger(value.arcStartIndex) ? Math.max(0, value.arcStartIndex) : 0,
        longGroupId: typeof value.longGroupId === 'string' ? value.longGroupId : null,
        sceneGroupId: typeof value.sceneGroupId === 'string' ? value.sceneGroupId : null,
        sceneRevision: typeof value.sceneRevision === 'string' ? value.sceneRevision : 'initial',
        sceneGroupRevision: typeof value.sceneGroupRevision === 'string' ? value.sceneGroupRevision : null,
        scenePath: typeof value.scenePath === 'string' ? value.scenePath : '',
        sceneValue: value.sceneValue ?? null, labels: Array.isArray(value.labels) ? value.labels.filter(x => typeof x === 'string') : [],
        activeThreadLimit: capacity(value.activeThreadLimit, 3),
        eventBudget: capacity(value.eventBudget, 1), detailBudget: capacity(value.detailBudget, 1),
        topicCooldownTurns: nonnegativeInt(value.topicCooldownTurns, 2),
        dedupeTopics: value.dedupeTopics !== false, dedupeThreads: value.dedupeThreads !== false,
        showMechanics: value.showMechanics === true,
        quietNext: value.quietNext === true, preferences: typeof value.preferences === 'string' ? value.preferences : '',
        topicPreferences: object(value.topicPreferences) ? { ...value.topicPreferences } : {},
        blockedTopics: object(value.blockedTopics) ? { ...value.blockedTopics } : {},
        configVersion: Number.isSafeInteger(value.configVersion) ? value.configVersion : 0 };
}
export const narrativeConfig = ctx => normalizeNarrativeConfig(ctx.chatMetadata?.[NARRATIVE_KEY]);
export function saveNarrativeConfig(ctx, value) {
    ctx.chatMetadata[NARRATIVE_KEY] = normalizeNarrativeConfig(value);
    if (ctx.saveMetadataDebounced) ctx.saveMetadataDebounced(); else if (ctx.saveMetadata) void ctx.saveMetadata();
}
export function hasNarrativeSceneChanged(previous, current) {
    return previous != null && current != null && JSON.stringify(previous) !== JSON.stringify(current);
}

export function refreshNarrativeScene(ctx, config, data) {
    const value = config.scenePath && data?.stat_data ? readStatPath(data.stat_data, config.scenePath) : undefined;
    const changed = hasNarrativeSceneChanged(config.sceneValue, value);
    if (value != null && (config.sceneValue == null || changed)) {
        if (changed) config.sceneRevision = narrativeId();
        config.sceneValue = structuredClone(value);
        config.configVersion++;
        saveNarrativeConfig(ctx, config);
    }
    return config;
}

// No expression evaluation: paths are exact property names and every operand is typed.
export function readStatPath(stat, path, preserveList = false) {
    if (typeof path !== 'string' || !path.startsWith('stat_data.')) return undefined;
    const parts = path.slice(10).split('.');
    if (!parts.length || parts.some(part => !part || ['__proto__', 'prototype', 'constructor'].includes(part))) return undefined;
    let value = stat;
    for (const [index, part] of parts.entries()) {
        if (!object(value) || !Object.hasOwn(value, part)) return undefined;
        value = value[part];
        if (Array.isArray(value) && value.length === 2 && typeof value[1] === 'string' && !(preserveList && index === parts.length - 1 && !Array.isArray(value[0]))) value = value[0];
    }
    return value;
}
export { checkSkillCondition };

export function checkConditions(conditions, { stat, ready, labels = [], threads = [], skills, passiveSkill }) {
    if (!Array.isArray(conditions)) return false;
    return conditions.every(condition => {
        if (!object(condition)) return false;
        if (condition.type === 'skill') return checkSkillCondition(condition, skills, passiveSkill);
        if (condition.type === 'label') return typeof condition.value === 'string' && labels.includes(condition.value);
        if (condition.type === 'thread') return typeof condition.threadId === 'string' &&
            threads.some(thread => thread.id === condition.threadId && thread.status === condition.status);
        if (condition.type !== 'stat' || !ready) return false;
        const actual = readStatPath(stat, condition.path, condition.op === 'contains'), expected = condition.value;
        if (condition.op === 'contains') return Array.isArray(actual) && actual.some(item => typeof item === typeof expected && item === expected);
        if (!['string', 'number', 'boolean'].includes(typeof expected) || typeof actual !== typeof expected) return false;
        switch (condition.op) {
        case 'eq': return actual === expected;
        case 'ne': return actual !== expected;
        case 'gt': return typeof actual === 'number' && actual > expected;
        case 'gte': return typeof actual === 'number' && actual >= expected;
        case 'lt': return typeof actual === 'number' && actual < expected;
        case 'lte': return typeof actual === 'number' && actual <= expected;
        default: return false;
        }
    });
}

const rollReasons = {
    blank: '空白，已跳过', invalid_ranges: '范围配置错误', needs_binding: '等待绑定剧情线', thread_inactive: '剧情线未活跃',
    blocked_topic: '主题已屏蔽', muted: '主题已屏蔽', cooldown: '主题冷却中', budget: '预算不足',
    duplicate_topic: '本轮主题重复', duplicate_thread: '本轮剧情线重复', once_used: '一次性事件已触发，已跳过',
    deck_exhausted: '牌库已全部耗尽', selected: '已注入', persistent: '常驻已注入',
};
const selectedRoll = roll => roll.reason === 'selected' || roll.reason === 'persistent';

export function isRollHit(record, roll, groupId) {
    if (!record || !roll || (roll.groupId ?? record.groupId) !== groupId) return false;
    return record.narrative ? selectedRoll(roll) && record.narrative.injected !== false : !roll.skipped && !roll.error;
}

export function rollOutcomeText(record, roll) {
    if (roll.reason === 'conditions') return record.narrative ? '条件不满足或 MVU 未就绪' : '条件不满足，已跳过';
    if (selectedRoll(roll) && record.narrative?.injected === false) return '已入选，发送时未注入';
    if (roll.reason) return rollReasons[roll.reason] ?? roll.reason;
    if (roll.error) return `未投掷：${roll.error}`;
    if (record.narrative) return '未记录筛选原因';
    if (roll.sides === 100) return roll.uncovered ? '未覆盖此骰点，已跳过' : `命中 ${roll.range}${roll.skipped ? ' · 空白，已跳过' : ''}`;
    return roll.skipped ? '空白，已跳过' : `命中第 ${roll.result} 条`;
}

export function effectiveNarrativeGroups(settings, config, beat) {
    if (settings.enabled === false) return [];
    const beatGroup = config.arcEnabled && settings.groups.find(group => group.id === beat?.sceneGroupId);
    const sceneId = beatGroup?.id ?? (config.sceneGroupRevision === config.sceneRevision ? config.sceneGroupId : null);
    const ids = new Set([config.longGroupId, sceneId, settings.autoNarrativeGroupId].filter(Boolean));
    return Array.from(ids, id => settings.groups.find(group => group.id === id)).filter(Boolean);
}

export function prepareNarrativeTurn(settings, config, state, random = Math.random) {
    const turnId = narrativeId(), newThreadId = narrativeId(), rolls = [], eligible = [], persistent = [];
    const beat = config.arcEnabled ? state.arcState?.beat ?? config.arc?.beats[config.arcStartIndex ?? 0] : null;
    for (const group of effectiveNarrativeGroups(settings, config, beat)) {
        for (const rule of group.rules.filter(item => item.enabled)) {
            const { roll, command = '', metadata } = drawRule(rule, state.drawState?.get(rule.id), random);
            const meta = normalizeCommandMetadata(metadata);
            const candidate = { ...roll, candidateId: narrativeId(), groupId: group.id, command, metadata: meta,
                reason: roll.error ? 'invalid_ranges' : roll.reason ?? '' };
            rolls.push(candidate);
            if (candidate.reason) continue;
            if (!command.trim()) candidate.reason = 'blank';
            else if (meta.needsBinding) candidate.reason = 'needs_binding';
            else if (meta.threadId && !state.threads.some(thread => thread.id === meta.threadId && thread.status === 'active')) candidate.reason = 'thread_inactive';
            else if (!checkConditions(meta.conditions, { ...state, labels: config.labels })) candidate.reason = 'conditions';
            else if (meta.topic !== 'general' && (config.blockedTopics[meta.topic] ?? 0) > 0) candidate.reason = 'blocked_topic';
            else if (config.topicCooldownTurns !== 0 && meta.effect === 'event' && meta.topic !== 'general' && (state.cooldowns[meta.topic] ?? 0) > 0 && !(meta.persistent && rule.diceSides === 1)) candidate.reason = 'cooldown';
            else if (meta.persistent && rule.diceSides === 1) persistent.push(candidate);
            else eligible.push(candidate);
        }
    }
    const pacing = state.pacing ?? initialPacing();
    if (config.pacingEnabled || beat?.preferTopics.length || beat?.reduceTopics.length)
        eligible.splice(0, eligible.length, ...weightedOrder(eligible, config.pacingEnabled ? pacing.phase : null, random, beat));
    else for (let i = eligible.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [eligible[i], eligible[j]] = [eligible[j], eligible[i]]; }
    const counts = { event: 0, detail: 0 }, topics = new Set(), threadIds = new Set(), selected = [];
    for (const candidate of eligible) {
        const { effect, topic, threadId } = candidate.metadata;
        const limit = effect === 'event' && config.quietNext ? 0 : config[`${effect}Budget`];
        if (limit !== null && counts[effect] >= limit) candidate.reason = 'budget';
        else if (config.dedupeTopics !== false && topic !== 'general' && topics.has(topic)) candidate.reason = 'duplicate_topic';
        else if (config.dedupeThreads !== false && threadId && threadIds.has(threadId)) candidate.reason = 'duplicate_thread';
        else { candidate.reason = 'selected'; selected.push(candidate); counts[effect]++; if (topic !== 'general') topics.add(topic); if (threadId) threadIds.add(threadId); }
    }
    persistent.forEach(item => { item.reason = 'persistent'; });
    const chosen = [...persistent, ...selected];
    for (const item of chosen) item.onceTriggered = item.metadata.once;
    for (const item of rolls) {
        if (item.reason !== 'selected' && item.reason !== 'persistent') item.deckReshuffled = false;
    }
    const instructions = chosen.map(item => item.command).join('\n\n');
    const candidateMapping = chosen.map(item => `[候选 ${item.candidateId} | ${item.metadata.effect} | 关联线 ${item.metadata.threadId ?? '无'}] ${item.command}`).join('\n\n');
    const threadSummary = summarizeThreads(state.threads);
    const threadLimitHint = config.activeThreadLimit === 0 ? '当前关闭新增故事线，newThread 填 null。'
        : config.activeThreadLimit == null ? '' : `同时最多 ${config.activeThreadLimit} 条活跃线，满额时仅记录已有线的变化。`;
    const example = { version: 1, turnId, baseRevision: state.revision,
        uses: chosen.map(item => ({ candidateId: item.candidateId, status: 'ignored' })), updates: [], newThread: null };
    const patchExample = JSON.stringify([{ op: 'add', path: '/随机指令工作台/剧情回报', value: example }]);
    const request = config.threadsEnabled && state.ready ? `\n\n剧情记录协议 v1：本轮候选指令及其 ID（对应用户消息中的指令）：\n${candidateMapping || '无'}\n\n当前活跃线（AI 根据正文记录）：\n${threadSummary || '无'}\n本轮预分配的新线 ID：${newThreadId}。沿用角色卡原有 MVU 更新格式，在正文之后通过 MVU 写入 stat_data.随机指令工作台.剧情回报，值为一个 JSON 对象；不要仅在普通代码块展示。每条 AI 回复都必须独立写入当前 turnId 和 baseRevision 的完整剧情回报；群聊中后续角色也必须单独回报，不能用其他角色的回报代替。没有剧情变化时，uses 仍逐项填写，updates 为 []，newThread 为 null。如果角色卡使用 JSON Patch，合法的完整命令数组示例（其中已包含本轮真实 ID）为：${patchExample}。本插件的剧情回报操作必须有 op、path、value 三个键，op 的值使用 add 或 replace，绝不能把 replace 或 add 当作键；角色卡其他变量操作沿用原协议。如果角色卡使用 XML 包裹 JSON Patch，必须完整输出成对的 <UpdateVariable><JSONPatch>合法 JSON 数组</JSONPatch></UpdateVariable>，结束标签必须有斜杠；检查数组与对象括号完整闭合，不能多出括号。把本操作加入角色卡原有的 MVU 更新块，继续输出本轮其他应更新的变量，不能省略或覆盖它们。如果角色卡使用 _.set，继续沿用卡的 _.set 原语法，路径为“随机指令工作台.剧情回报”，值使用上述命令中的 value 对象，不要强制改成 JSON Patch。uses 中把实际采用的候选 status 改为 adopted；updates 项为 {"threadId":"已有活跃线ID","action":"advance|pause|complete","fact":"已经发生的事实变化","evidence":"本次正文原文"}；如需新建一线，将 newThread 替换为 {"title":"标题","cause":"已发生起因","question":"未解决问题","evidence":"本次正文原文"}，系统自动使用上面的预分配 ID。证据只能逐字引用自己当前这条回复的正文，不能引用其他角色的回复；前面角色已记录的新线不要重复提议。只记录已经发生的事实，不把传闻和猜测当确定事实；至多新建一线。${threadLimitHint}不得恢复用户暂停或结束的线。只输出角色卡要求的最终正文及 MVU，不输出协议解释、自检、修正草稿或重复正文。${config.showMechanics ? '正文可按玩家要求提及骰点、DC或剧情线状态。' : '正文不要播报骰点、DC或剧情线状态。'}保持角色卡原有格式和 content 标签。` : '';
    const blocks = makeBlock(instructions, settings.stealthMode);
    let tonePrompt = '';
    if (config.enabled && beat?.tone) {
        const heading = config.showMechanics ? `【剧作阶段基调 · ${beat.title}】` : '【剧作阶段基调（仅作幕后叙事参考，严禁在正文中提及幕次名称、阶段编号或剧作术语）】';
        tonePrompt = heading + '当前阶段重点：' + beat.tone;
    }
    return { groupId: config.longGroupId, groupName: '剧情增强', rolls, ...blocks,
        narrative: { version: 1, turnId, newThreadId, configVersion: config.configVersion, baseRevision: state.revision,
            sceneRevision: config.sceneRevision, candidates: chosen.map(item => item.candidateId),
            prompt: [request.trim(), tonePrompt].filter(Boolean).join('\n\n'), promptInjectionVersion: 1,
            ...(tonePrompt ? {tonePrompt, beatId:beat.id} : {}),
            ...(config.pacingEnabled ? { pacing: { ...pacing } } : {}), quiet: config.quietNext, snapshot: structuredClone(config) } };
}

function revisionOf(events) {
    // Stable across reloads, and sensitive to both the visible branch and edits.
    const text = JSON.stringify(events); let hash = 2166136261;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return `r${(hash >>> 0).toString(36)}`;
}
const nonempty = value => typeof value === 'string' && !!value.trim();

const updateTagKind = name => /^json_?patch$/i.test(name) ? 'patch'
    : /^status_current_variables$/i.test(name) ? 'status' : 'update';

// Find protocol boundaries without evaluating model-controlled arguments. Quoted
// parentheses and XML-looking string values must not end an update early.
function protocolEnd(text, start, tagName) {
    let depth = 1, quote = '', escaped = false;
    const kind = tagName ? updateTagKind(tagName) : null;
    let yaml = false, pendingData = !!kind, scalarIndent, lineStart = start;
    for (let i = start; i < text.length; i++) {
        const char = text[i];
        if (pendingData && !/\s/.test(char) && char !== '<') {
            if (text.startsWith('```', i)) {
                const end = text.indexOf('\n', i);
                if (end < 0) return -1;
                i = end; lineStart = end + 1;
                continue;
            }
            yaml = /^(?:-(?:\s|$)|#|\w+\s*:)/.test(text.slice(i));
            pendingData = false;
        }
        // MVU accepts YAML patches too. Plain and indented block scalars can
        // contain literal closing tags; only the dedented tag ends the update.
        if (yaml && i === lineStart && !quote) {
            const lineEnd = text.indexOf('\n', i), end = lineEnd < 0 ? text.length : lineEnd;
            const line = text.slice(i, end).replace(/\r$/, ''), indent = line.match(/^\s*/)[0].length;
            if (scalarIndent !== undefined) {
                if (!line.trim() || indent > scalarIndent) {
                    i = end; lineStart = end + 1;
                    continue;
                }
                scalarIndent = undefined;
            }
            if (/^\s*(?:-\s+)?[^#\r\n]*:\s*[|>](?:[+-]?[1-9]?|[1-9][+-]?)\s*(?:#.*)?$/.test(line)) {
                scalarIndent = indent + (line.trimStart().startsWith('- ') ? 2 : 0);
                i = end; lineStart = end + 1;
                continue;
            }
        }
        if (char === '\n') lineStart = i + 1;
        if (quote) {
            if (escaped) escaped = false;
            else if (char === '\\' && (!yaml || quote === '"')) escaped = true;
            else if (char === quote) {
                if (yaml && quote === "'" && text[i + 1] === "'") i++;
                else quote = '';
            }
            continue;
        }
        if (char === '"' || char === "'" || (!kind && char === '`')) {
            // Analysis inside an XML update can contain ordinary contractions.
            if (!(kind && char === "'" && /[\p{L}\p{N}]/u.test(text[i - 1] ?? ''))) quote = char;
            continue;
        }
        if (!yaml && text.startsWith('/*', i)) {
            const end = text.indexOf('*/', i + 2);
            if (end < 0) return -1;
            i = end + 1;
            continue;
        }
        if ((!yaml && text.startsWith('//', i) && !/[\p{L}\p{N}:]/u.test(text[i - 1] ?? '')) ||
            (yaml && char === '#' && (i === lineStart || /\s/.test(text[i - 1] ?? '')))) {
            const end = text.indexOf('\n', i);
            if (end < 0) return -1;
            i = end; lineStart = end + 1;
            continue;
        }
        if (yaml && char === ':' && /\s/.test(text[i + 1] ?? '')) {
            const plain = /^[ \t]+[^\s"'[{|>#\r\n][^\r\n]*/.exec(text.slice(i + 1));
            if (plain) { i += plain[0].length; continue; }
        }
        if (kind) {
            if (char !== '<') continue;
            const tag = /^<(\/?)\s*(updatevariable|variableupdate|update|status_current_variables|json_?patch)\b[^>]*>/i.exec(text.slice(i));
            if (!tag) continue;
            if (updateTagKind(tag[2]) === kind) depth += tag[1] ? -1 : 1;
            i += tag[0].length - 1;
            if (!depth) return i + 1;
            yaml = false; pendingData = !tag[1]; scalarIndent = undefined; lineStart = i + 1;
        } else {
            if (char === '(') depth++;
            else if (char === ')' && --depth === 0) {
                if (text[i + 1] !== ';') return -1;
                const end = i + 2;
                // MVU treats a trailing // line as the command's reason.
                return end + (/^\s*\/\/[^\r\n]*/.exec(text.slice(end))?.[0].length ?? 0);
            }
        }
    }
    return -1;
}

function narrativeProse(body) {
    if (typeof body !== 'string') return [];
    const chunks = [];
    const marker = /<\s*(updatevariable|variableupdate|update|status_current_variables|json_?patch)\b[^>]*>|_\.(set|insert|assign|remove|unset|delete|add)\(/gi;
    let cursor = 0;
    for (let match; (match = marker.exec(body));) {
        // XML names are case-insensitive; the legacy MVU primitives are not.
        if (match[2] && match[2] !== match[2].toLowerCase()) continue;
        const end = protocolEnd(body, marker.lastIndex, match[1]);
        if (end < 0) continue;
        chunks.push(body.slice(cursor, match.index));
        cursor = marker.lastIndex = end;
    }
    chunks.push(body.slice(cursor));
    // Keep segments separate: removing an update must not synthesize evidence
    // by joining text that never appeared consecutively in the original reply.
    return chunks;
}

export function validateNarrativeReport(report, turn, body) {
    const issues = [];
    if (!object(report) || report.version !== 1 || report.turnId !== turn.turnId || report.baseRevision !== turn.baseRevision)
        return { valid: false, issues: ['回报协议、轮次或基础版本不匹配。'] };
    if (!Array.isArray(report.uses) || !Array.isArray(report.updates)) return { valid: false, issues: ['回报数组缺失。'] };
    const prose = narrativeProse(body);
    const evidence = value => nonempty(value) && prose.some(part => part.includes(value));
    const uses = report.uses.filter(use => object(use) && turn.candidates.includes(use.candidateId) && ['adopted', 'ignored'].includes(use.status));
    if (uses.length !== report.uses.length || new Set(uses.map(use => use.candidateId)).size !== uses.length) issues.push('部分指令采用回报无效。');
    const updates = report.updates.filter(update => object(update) && nonempty(update.threadId) &&
        ['advance', 'pause', 'complete'].includes(update.action) && nonempty(update.fact) && evidence(update.evidence));
    if (updates.length !== report.updates.length) issues.push('部分剧情线回报缺少正文证据或格式无效。');
    let newThread = null;
    if (report.newThread != null) {
        const next = report.newThread;
        if (object(next) && nonempty(next.title) && nonempty(next.cause) && nonempty(next.question) && evidence(next.evidence))
            newThread = { title: next.title, cause: next.cause, question: next.question, evidence: next.evidence };
        else issues.push('新剧情线缺少正文证据或必要内容。');
    }
    return { valid: true, uses, updates, newThread, issues };
}

// Rebuild from the current visible branch; reports are scoped to the reply's
// swipe and the originating user's immutable base revision.
export function foldNarrative(chat, until = chat.length, { onThreadEvent, legacyReport, arcConfig } = {}) {
    const threads = [], cooldowns = {}, events = [];
    let currentTurn = null, validBase = false, created = false;
    let pacing = initialPacing();
    const visible = chat.slice(0, until);
    const arc = (arcConfig?.arcEnabled ?? arcConfig?.enabled) && arcConfig?.arc;
    const completions = [];
    for (const [index, message] of visible.entries()) {
        if (!message || message.is_system) continue;
        if (message.is_user) {
            if (!arc) pacing = nextPacing(pacing, visible, index, legacyReport);
            for (const key of Object.keys(cooldowns)) cooldowns[key] = Math.max(0, cooldowns[key] - 1);
            const record = selectedExtra(message)?.[SETTINGS_KEY], turn = record?.narrative;
            if (!turn) { currentTurn = null; continue; }
            validBase = turn.baseRevision === revisionOf(events); currentTurn = turn; created = false;
            const cooldownTurns = nonnegativeInt(arcConfig?.topicCooldownTurns ?? turn.snapshot?.topicCooldownTurns, 2);
            for (const item of record.rolls ?? []) if (turn.injected !== false && item.reason === 'selected' && item.metadata?.effect === 'event' && item.metadata.topic !== 'general') cooldowns[item.metadata.topic] = cooldownTurns;
            continue;
        }
        const data = message.extra?.[NARRATIVE_KEY], swipe = String(message.swipe_id ?? 0);
        // A reply or swipe change is itself part of the branch, including when
        // no narrative report was emitted. Older messages without our UID get a
        // deterministic content fingerprint until a persisted UID exists.
        events.push(['reply', data?.uid ?? revisionOf([message.name ?? '', message.mes ?? '']), swipe, message.mes ?? '']);
        const entry = data?.swipes?.[swipe];
        if (!entry) continue;
        if (currentTurn && validBase && entry.report) {
            const checked = validateNarrativeReport(entry.report, currentTurn, message.mes);
            if (checked.valid) {
                for (const update of checked.updates) {
                    const thread = threads.find(item => item.id === update.threadId);
                    if (!thread || thread.status !== 'active') continue;
                    thread.facts.push({ fact: update.fact, evidence: update.evidence });
                    if (update.action === 'pause') thread.status = 'paused';
                    if (update.action === 'complete') { thread.status = 'completed'; completions.push(index); }
                    events.push(['update', data.uid, swipe, update]);
                    onThreadEvent?.(index, thread.id, update.action, update.fact);
                }
                if (checked.newThread && !created && hasThreadCapacity(threads, currentTurn.snapshot?.activeThreadLimit)) {
                    threads.push({ id: currentTurn.newThreadId, ...checked.newThread, status: 'active', facts: [] });
                    onThreadEvent?.(index, currentTurn.newThreadId, 'create', checked.newThread.cause);
                    created = true; events.push(['create', data.uid, swipe, currentTurn.newThreadId, checked.newThread]);
                }
            }
        }
        for (const action of entry.actions ?? []) {
            // A user action belongs to the exact visible prefix at its anchor,
            // including this reply and any prior actions on the same swipe.
            if (action.baseRevision !== revisionOf(events)) continue;
            const thread = threads.find(item => item.id === action.threadId);
            if (!thread) continue;
            if (action.type === 'pause' && thread.status === 'active') thread.status = 'paused';
            else if (action.type === 'resume' && thread.status === 'paused' && hasThreadCapacity(threads, action.activeThreadLimit)) thread.status = 'active';
            else if (action.type === 'complete' && thread.status !== 'completed') { thread.status = 'completed'; completions.push(index); }
            else if (action.type === 'correct' && nonempty(action.fact)) {
                if (action.target === 'cause') { thread.cause = action.fact; thread.evidence = ''; thread.causeUserCorrected = true; }
                else if (action.target === 'question') { thread.question = action.fact; thread.questionUserCorrected = true; }
                else if (Number.isInteger(action.factIndex) && action.factIndex >= 0 && action.factIndex < thread.facts.length)
                    thread.facts[action.factIndex] = { fact: action.fact, user: true };
                else thread.facts.push({ fact: action.fact, user: true });
            }
            else continue;
            events.push(['user', data.uid, swipe, action]);
            onThreadEvent?.(index, thread.id, action.type, action.fact, true);
        }
    }
    const arcState = arc && foldArcState(visible, visible.length, arc, {startIndex:arcConfig.arcStartIndex, completions});
    if (arcState) {
        let beat = arcState.events[0]?.activation ? null : arc.beats[Math.min(arcConfig.arcStartIndex ?? 0, arc.beats.length - 1)], cursor = 0;
        if (beat) pacing = constrainPacing(pacing, beat);
        for (const [index, message] of visible.entries()) {
            if (message?.is_user && !message.is_system) pacing = nextPacing(pacing, visible, index, legacyReport, beat);
            while (arcState.events[cursor]?.index === index) {
                beat = arc.beats[arcState.events[cursor++].beatIndex];
                pacing = constrainPacing(pacing, beat);
            }
        }
    }
    return { threads, cooldowns, pacing, ...(arcState ? {arcState} : {}), drawState: collectDrawState(chat, until), revision: revisionOf(events) };
}
