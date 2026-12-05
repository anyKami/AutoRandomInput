import { createGroup, DICE_SIDES, MAX_COMMANDS, NARRATIVE_TOPICS, SKILL_CONDITION_OUTCOMES, normalizeCommandMetadata, uniqueName, validateCommandRanges } from './core.js';
import { createSkillGroup } from './skill-groups.js';
import { isObject, normalizePassiveSettings, recommendedPointLimit, skillErrors, SKILL_DICE, SKILL_VERSION } from './skills.js';

export const CONFIG_FORMAT = 'auto-random-input';
export const CONFIG_FORMAT_VERSION = 2;

function metadataOf(value, path) {
    if (value === undefined || value === null) return undefined;
    requireValue(isObject(value), path, 'metadata 须为对象。');
    requireValue(value.effect === undefined || ['event', 'detail'].includes(value.effect), path, 'effect 无效。');
    requireValue(value.topic === undefined || NARRATIVE_TOPICS.includes(value.topic), path, 'topic 无效。');
    requireValue(value.conditions === undefined || Array.isArray(value.conditions), path, 'conditions 须为数组。');
    for (const [index, condition] of (value.conditions ?? []).entries()) {
        const location = `${path}条件 ${index + 1}`;
        requireValue(isObject(condition), location, '须为机器条件对象，不能填写自然语言字符串。');
        if (condition.type === 'stat') {
            requireValue(typeof condition.path === 'string' && /^stat_data\.[^.]+(?:\.[^.]+)*$/.test(condition.path) &&
                !condition.path.split('.').some(part => ['__proto__', 'prototype', 'constructor'].includes(part)), location, 'path 须为 stat_data. 开头的精确变量路径。');
            requireValue(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains'].includes(condition.op), location, 'op 不受支持。');
            requireValue(['string', 'number', 'boolean'].includes(typeof condition.value) &&
                (typeof condition.value !== 'number' || Number.isFinite(condition.value)), location, 'value 须为有限数字、文字或布尔值。');
            requireValue(!['gt', 'gte', 'lt', 'lte'].includes(condition.op) || typeof condition.value === 'number', location, '大小比较须使用数字。');
        } else if (condition.type === 'label') {
            requireValue(typeof condition.value === 'string' && !!condition.value.trim(), location, '场景标签 value 须为非空文字。');
        } else if (condition.type === 'thread') {
            requireValue((typeof condition.threadId === 'string' && !!condition.threadId) || value.needsBinding === true, location, '须提供 threadId，或标记 needsBinding。');
            requireValue(['active', 'paused', 'completed'].includes(condition.status), location, '剧情线状态不受支持。');
        } else if (condition.type === 'skill') {
            requireValue(typeof condition.outcome === 'string' && Object.hasOwn(SKILL_CONDITION_OUTCOMES, condition.outcome), location, 'outcome 须为 critical_failure、critical_success、failure 或 pass。');
            requireValue(condition.skillName === undefined || typeof condition.skillName === 'string', location, 'skillName 须为文字。');
            requireValue(condition.includePassive === undefined || typeof condition.includePassive === 'boolean', location, 'includePassive 须为布尔值。');
        } else requireValue(false, location, 'type 须为 stat、label、thread 或 skill。');
    }
    requireValue(value.threadId === undefined || typeof value.threadId === 'string', path, 'threadId 须为文字。');
    requireValue(value.needsBinding === undefined || typeof value.needsBinding === 'boolean', path, 'needsBinding 须为布尔值。');
    requireValue(value.persistent === undefined || typeof value.persistent === 'boolean', path, 'persistent 须为布尔值。');
    requireValue(value.once === undefined || typeof value.once === 'boolean', path, 'once 须为布尔值。');
    return normalizeCommandMetadata(value);
}

function portableMetadata(value) {
    if (!value) return value;
    const { threadId, ...rest } = value;
    let needsBinding = !!threadId || rest.needsBinding;
    const conditions = rest.conditions?.map(condition => {
        if (!isObject(condition) || condition.type !== 'thread' || !condition.threadId) return condition;
        const { threadId: unused, ...portable } = condition;
        needsBinding = true; return portable;
    });
    return { ...rest, ...(conditions ? { conditions } : {}), ...(needsBinding ? { needsBinding: true } : {}) };
}

function requireValue(condition, path, message) {
    if (!condition) throw new Error(`${path}：${message}`);
}

function nameOf(value, path) {
    requireValue(typeof value === 'string' && value.trim(), path, '名称不能为空，且须为文字。');
    return value.trim();
}

function arrayOf(value, path, optional = false) {
    if (optional && value === undefined) return [];
    requireValue(Array.isArray(value), path, '须为数组。');
    return value;
}

function randomGroup(group, index) {
    const path = `随机指令组 ${index + 1}`;
    requireValue(isObject(group), path, '须为对象。');
    const name = nameOf(group.name, path);
    const rules = arrayOf(group.rules, `“${name}”的 rules`);
    requireValue(rules.length > 0, `“${name}”`, '至少需要一套骰子指令。');
    // Only the name and dice travel with a group. Chat ownership stays local.
    return { name, rules: rules.map((rule, slot) => {
        const location = `“${name}”第 ${slot + 1} 套指令`;
        requireValue(isObject(rule), location, '须为对象。');
        const ruleName = nameOf(rule.name, location);
        requireValue(DICE_SIDES.includes(rule.diceSides), location, 'diceSides 须为 1–10、20 或 100。');
        requireValue(rule.enabled === undefined || typeof rule.enabled === 'boolean', location, 'enabled 须为 true 或 false。');
        requireValue(rule.drawMode === undefined || ['dice', 'deck'].includes(rule.drawMode), location, 'drawMode 须为 dice 或 deck。');
        const commands = arrayOf(rule.commands, `${location}的 commands`, true);
        requireValue(commands.length <= MAX_COMMANDS, location, `commands 最多 ${MAX_COMMANDS} 条。`);
        for (let i = 0; i < commands.length; i++) {
            requireValue(typeof commands[i] === 'string', `${location}命令 ${i + 1}`, '须为文字，可留空。');
        }
        const ranges = arrayOf(rule.ranges, `${location}的 ranges`, true).map((row, i) => {
            requireValue(isObject(row) && typeof row.range === 'string' && typeof row.command === 'string',
                `${location}范围 ${i + 1}`, 'range 和 command 均须为文字。');
            const metadata = metadataOf(row.metadata, `${location}范围 ${i + 1} metadata`);
            return { range: row.range, command: row.command, ...(metadata ? { metadata } : {}) };
        });
        const commandMetadata = arrayOf(rule.commandMetadata, `${location}的 commandMetadata`, true);
        requireValue(commandMetadata.length <= MAX_COMMANDS, location, `commandMetadata 最多 ${MAX_COMMANDS} 条。`);
        // Inactive range drafts must survive a round trip, just as they do in the editor.
        if (rule.diceSides === 100) {
            const validation = validateCommandRanges(ranges);
            requireValue(validation.valid, location, validation.errors.map(error => error.message).join('\n'));
        }
        return { name: ruleName, enabled: rule.enabled ?? true, drawMode: rule.drawMode ?? 'dice', diceSides: rule.diceSides,
            commands: Array.from({ length: MAX_COMMANDS }, (_, i) => commands[i] ?? ''), ranges,
            ...(commandMetadata.length ? { commandMetadata: commandMetadata.map((meta, i) => metadataOf(meta, `${location}命令 ${i + 1} metadata`) ?? null) } : {}) };
    }) };
}

function skillGroup(group, index) {
    const path = `技能配置组 ${index + 1}`;
    requireValue(isObject(group), path, '须为对象。');
    const name = nameOf(group.name, path);
    const location = `技能配置组“${name}”`;
    requireValue(SKILL_DICE.includes(group.diceSides), location, 'diceSides 须为 10、20 或 100。');
    const mode = group.mode === undefined ? 'challenge' : group.mode;
    const maxChecks = group.maxChecks === undefined ? 1 : group.maxChecks;
    const pointLimitMode = group.pointLimitMode === undefined ? 'auto' : group.pointLimitMode;
    const difficulty = group.difficulty === undefined ? 'normal' : group.difficulty;
    const criticalEnabled = group.criticalEnabled === undefined ? true : group.criticalEnabled;
    requireValue(['easy', 'normal', 'harder', 'hard', 'extreme'].includes(difficulty), location, 'difficulty 不符合允许的难度。');
    requireValue(typeof criticalEnabled === 'boolean', location, 'criticalEnabled 须为布尔值。');
    const passive = normalizePassiveSettings(group);
    const passiveLimits = { passiveEnabled: '须为布尔值', passiveChance: '须为 5–100 的整数',
        passiveCooldown: '须为 0–10 的整数', passiveTopCount: '须为 1–10 的整数',
        passiveDifficulty: '须为 easy、normal、hard 或 very_hard' };
    for (const [key, value] of Object.entries(passive)) {
        requireValue(group[key] === undefined || group[key] === value, location, `${key} ${passiveLimits[key]}。`);
    }
    requireValue(['challenge', 'every'].includes(mode), location, 'mode 须为 challenge 或 every。');
    requireValue([1, 2, 3].includes(maxChecks), location, 'maxChecks 须为 1、2 或 3。');
    requireValue(['auto', 'custom'].includes(pointLimitMode), location, 'pointLimitMode 须为 auto 或 custom。');
    if (pointLimitMode === 'custom' || group.pointLimit !== undefined) {
        requireValue(Number.isSafeInteger(group.pointLimit) && group.pointLimit >= 0, location, 'pointLimit 须为非负整数。');
    }
    const skills = arrayOf(group.skills, `${location}的 skills`).map((skill, i) => {
        const position = `${location}第 ${i + 1} 项技能`;
        requireValue(isObject(skill), position, '须为对象。');
        const skillName = nameOf(skill.name, position);
        requireValue(Number.isSafeInteger(skill.modifier), position, 'modifier 须为整数加值。');
        return { name: skillName, modifier: skill.modifier };
    });
    const config = { name, diceSides: group.diceSides, mode, maxChecks, difficulty, criticalEnabled, ...passive, pointLimitMode, skills };
    config.pointLimit = pointLimitMode === 'auto' ? recommendedPointLimit(config) : group.pointLimit;
    const errors = skillErrors(config);
    requireValue(!errors.length, location, errors.join('\n'));
    return config;
}

// Whitelist portable fields. Do not normalize untrusted data or allocate IDs before validation.
export function validateConfigBundle(value) {
    requireValue(isObject(value), '配置文件', '根节点须为对象。');
    requireValue(value.format === CONFIG_FORMAT, '配置文件', `format 须为 ${CONFIG_FORMAT}。`);
    requireValue([1, CONFIG_FORMAT_VERSION].includes(value.formatVersion), '配置文件', '仅支持 formatVersion 为 1 或 2 的文件。');
    const randomGroups = arrayOf(value.randomGroups, 'randomGroups', true).map(randomGroup);
    const skillGroups = arrayOf(value.skillGroups, 'skillGroups', true).map(skillGroup);
    requireValue(randomGroups.length + skillGroups.length > 0, '配置文件', '至少选择或填写一个配置组。');
    return { format: CONFIG_FORMAT, formatVersion: CONFIG_FORMAT_VERSION, randomGroups, skillGroups };
}

export function parseConfigFile(text) {
    let value;
    try { value = JSON.parse(text.replace(/^\uFEFF/, '')); }
    catch { throw new Error('配置文件不是有效的 JSON，请检查引号、逗号和括号。'); }
    return validateConfigBundle(value);
}

export function serializeConfigFile(randomGroups = [], skillGroups = []) {
    const validated = validateConfigBundle({ format: CONFIG_FORMAT, formatVersion: CONFIG_FORMAT_VERSION, randomGroups, skillGroups });
    randomGroups = validated.randomGroups.map(group => ({ ...group, rules: group.rules.map(rule => ({ ...rule,
        commandMetadata: rule.commandMetadata?.map(portableMetadata),
        ranges: rule.ranges?.map(row => ({ ...row, ...(row.metadata ? { metadata: portableMetadata(row.metadata) } : {}) })),
    })) }));
    return JSON.stringify({ ...validated, randomGroups }, null, 2) + '\n';
}

export function previewConfigImport(bundle, randomGroups, skillGroups) {
    const validated = validateConfigBundle(bundle);
    const rename = (incoming, existing) => {
        const reserved = existing.map(group => ({ name: group.name }));
        return incoming.map(group => {
            const name = uniqueName(reserved, group.name);
            reserved.push({ name });
            return { ...group, name };
        });
    };
    return { ...validated, randomGroups: rename(validated.randomGroups, randomGroups),
        skillGroups: rename(validated.skillGroups, skillGroups) };
}

export function importConfigBundle(bundle, randomSettings, skillLibrary) {
    const preview = previewConfigImport(bundle, randomSettings.groups, skillLibrary.groups);
    const randomGroups = preview.randomGroups.map(group => createGroup(group.name, { ...group, rules: group.rules.map(rule => ({ ...rule,
        commandMetadata: rule.commandMetadata?.map(portableMetadata),
        ranges: rule.ranges.map(row => ({ ...row, ...(row.metadata ? { metadata: portableMetadata(row.metadata) } : {}) })),
    })) }));
    // Construct saved groups using the current skill rules format.
    const skillGroups = preview.skillGroups.map(group => createSkillGroup(group.name, { ...group, version: SKILL_VERSION }));
    const nextRandom = [...randomSettings.groups, ...randomGroups];
    const nextSkills = [...skillLibrary.groups, ...skillGroups];
    randomSettings.groups = nextRandom;
    skillLibrary.groups = nextSkills;
    return { randomGroups, skillGroups };
}
