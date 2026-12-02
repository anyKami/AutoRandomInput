import { SKILL_FIELD, SKILL_NAMESPACE, SKILL_PATH, SKILL_SETTINGS_KEY, createPassiveSkillCheck, createSkillTurn, isObject, normalizeSkillSettings,
    readSkillSelection, requestBefore, skillBlocks, skillErrors, unwrap, validateSelection,
    SKILL_VERSION, skillPacket } from './skills.js';
import { NARRATIVE_KEY, REPORT_FIELD, REPORT_PATH, narrativeId, validateNarrativeReport } from './narrative.js';
import { SKILL_REPORTS_KEY, collectSkillStatistics, reportsForSkillTurn } from './skill-stats.js';
import { selectedExtra } from './draw-state.js';

export function mvuApi(host = globalThis) {
    if (typeof host.Mvu?.getMvuData === 'function') return host.Mvu;
    if (typeof host.TavernHelper?.getVariables === 'function') return { getMvuData: options => host.TavernHelper.getVariables(options) };
    return null;
}

// MVU has already parsed the command. Never evaluate model-produced JavaScript.
function parseValue(value) {
    if (typeof value !== 'string') return value;
    return JSON.parse(value);
}
function commandPath(command) {
    let path = command.args?.[0] ?? command.path;
    if (typeof path !== 'string') return '';
    if ((path.startsWith("'") && path.endsWith("'")) || (path.startsWith('"') && path.endsWith('"'))) path = path.slice(1, -1);
    path = path.replace(/\[(["'])(.*?)\1\]/g, (_, quote, key) => `.${key}`)
        .replace(/^\./, '').replace(/^stat_data\./, '').replace(/^\//, '').replaceAll('/', '.');
    // MVU translates JSON Patch add into insert(parentPath, key, value).
    if (command.type === 'insert' && command.args?.length >= 3) {
        let key = command.args[1];
        try { key = parseValue(key); } catch { key = key.replace(/^['"]|['"]$/g, ''); }
        path += `${path ? '.' : ''}${key}`;
    }
    return path;
}
function writePacket(variables, packet, field = SKILL_FIELD) {
    const root = variables.stat_data;
    if (!isObject(root)) return false;
    if (!Object.hasOwn(root, SKILL_NAMESPACE)) root[SKILL_NAMESPACE] = {};
    const namespace = unwrap(root[SKILL_NAMESPACE]);
    if (!isObject(namespace)) return false;
    namespace[field] = packet;
    return true;
}

export function installSkillService(getContext, onChange = () => {}, host = globalThis) {
    let frames = new WeakMap();
    let lastError = '';
    let sheetRevision = 0;
    let legacyReportCache = new WeakMap();
    const settings = () => {
        const ctx = getContext();
        const saved = ctx.chatMetadata?.[SKILL_SETTINGS_KEY];
        const config = normalizeSkillSettings(saved);
        if (ctx.chatMetadata && ctx.chat.length && saved?.version !== SKILL_VERSION) {
            ctx.chatMetadata[SKILL_SETTINGS_KEY] = config;
            if (ctx.saveMetadataDebounced) ctx.saveMetadataDebounced();
            else if (ctx.saveMetadata) void ctx.saveMetadata();
        }
        return config;
    };
    const legacyReport = (message, messageId) => {
        const key = `${messageId}:${message.swipe_id ?? 0}:${message.mes ?? ''}`;
        const cached = legacyReportCache.get(message);
        if (cached?.key === key) return cached.value;
        const api = mvuApi(host);
        let packet;
        try { packet = skillPacket(api?.getMvuData({ type: 'message', message_id: messageId })); }
        catch { return null; }
        // Old messages are only recoverable when their packet records this exact
        // AI message and selected swipe. Inherited reports are not new adoptions.
        const value = isObject(packet) && packet._source?.messageId === messageId &&
            packet._source?.swipeId === (message.swipe_id ?? 0) && Array.isArray(packet.本轮处理)
            ? packet.本轮处理 : null;
        // Completed historical replies are immutable until their text or swipe changes.
        // Do not cache an unavailable report on the last reply while MVU is still writing.
        const ctx = getContext();
        if (value || messageId < ctx.chat.length - 1) legacyReportCache.set(message, { key, value });
        return value;
    };
    const recent = () => {
        const ctx = getContext();
        const index = ctx.chat.findLastIndex(message => message.is_user && !message.is_system && selectedExtra(message)?.auto_random_input?.skills?.results?.length);
        const turn = selectedExtra(ctx.chat[index])?.auto_random_input?.skills;
        if (!turn || turn.request.version !== SKILL_VERSION) return { turn, reports: [], issues: [] };
        const { reports, found } = reportsForSkillTurn(ctx.chat, index, legacyReport);
        return { turn, reports, issues: found ? [] : ['等待该次检定对应的 AI 回复回报采用情况。'] };
    };
    const view = (beforeId = getContext().chat.length, config = settings()) => {
        const ctx = getContext();
        const errors = skillErrors(config);
        const api = mvuApi(host);
        let data;
        let index = beforeId - 1;
        while (index >= 0 && ctx.chat[index]?.is_system) index--;
        try { if (api && index >= 0) data = api.getMvuData({ type: 'message', message_id: index }); }
        catch { lastError = '读取 MVU 变量失败。'; }
        const ready = !!api && isObject(data?.stat_data);
        const selection = ready ? readSkillSelection(ctx.chat, data, config, beforeId)
            : { checks: [], issues: ['等待 MVU 初始化当前聊天变量。'] };
        return { config, ready, errors, selection, error: lastError };
    };
    const prepareTurn = (beforeId, random = Math.random) => {
        const ctx = getContext(), config = settings();
        const result = {};
        const showMechanics = ctx.chatMetadata?.[NARRATIVE_KEY]?.showMechanics === true;
        if (config.enabled) {
            result.skills = createSkillTurn(config, view(beforeId, config).selection, random);
            if (showMechanics) result.skills.request.showMechanics = true;
        }
        if (config.passiveEnabled) {
            result.passiveSkill = createPassiveSkillCheck(config, ctx.chat, beforeId, random);
            if (result.passiveSkill) {
                result.passiveSkill.stealth = ctx.extensionSettings.auto_random_input.stealthMode;
                if (showMechanics) result.passiveSkill.showMechanics = true;
            }
        }
        return result;
    };
    const restore = () => {
        if (!settings().enabled) return [];
        const ctx = getContext();
        const index = ctx.chat.findLastIndex(message => message.is_user && !message.is_system);
        const message = ctx.chat[index];
        const record = selectedExtra(message)?.auto_random_input;
        // Later sends remove old injected text, but retain the immutable skill batch.
        // Returning to that round must restore its contract without rolling again.
        if (!record?.skills || record.block || message.mes.includes(record.skills.request.id)) return [];
        const blocks = skillBlocks(record.skills, ctx.extensionSettings.auto_random_input.stealthMode);
        Object.assign(record, blocks);
        message.mes += blocks.block;
        delete message.extra?.token_count;
        delete selectedExtra(message)?.token_count;
        return [index];
    };
    const parsed = (variables, commands, content) => {
        if (!isObject(variables) || !Array.isArray(commands)) return;
        // Previous message data also passes through the card schema. Detach our inherited
        // field so strict schemas cannot reject it before the new selection is merged back.
        const inherited = unwrap(variables.stat_data?.[SKILL_NAMESPACE]);
        const previous = unwrap(inherited?.[SKILL_FIELD]);
        const previousReport = unwrap(inherited?.[REPORT_FIELD]);
        if (isObject(inherited)) {
            delete inherited[SKILL_FIELD];
            delete inherited[REPORT_FIELD];
            if (!Object.keys(inherited).length) delete variables.stat_data[SKILL_NAMESPACE];
        }
        const owned = [], narrativeOwned = [];
        for (let i = 0; i < commands.length;) {
            const command = commands[i];
            const path = commandPath(command);
            if (path === SKILL_NAMESPACE && ['set', 'replace', 'insert', 'add'].includes(command.type ?? command.op)) {
                let value;
                try { value = parseValue(command.value ?? command.args?.at(-1)); } catch { i++; continue; }
                if (!isObject(value) || (!Object.hasOwn(value, SKILL_FIELD) && !Object.hasOwn(value, REPORT_FIELD))) { i++; continue; }
                const { [SKILL_FIELD]: packet, [REPORT_FIELD]: report, ...rest } = value;
                if (Object.hasOwn(value, SKILL_FIELD)) owned.push({ op: 'set', path: SKILL_PATH, value: unwrap(packet) });
                if (Object.hasOwn(value, REPORT_FIELD)) narrativeOwned.push({ op: 'set', path: REPORT_PATH, value: unwrap(report) });
                if (Object.keys(rest).length) {
                    if (Object.hasOwn(command, 'value')) command.value = typeof command.value === 'string' ? JSON.stringify(rest) : rest;
                    if (command.args) command.args = [...command.args.slice(0, -1), JSON.stringify(rest)];
                    i++; continue;
                }
            } else if (path === SKILL_PATH || path.startsWith(SKILL_PATH + '.')) owned.push(command);
            else if (path === REPORT_PATH || path.startsWith(REPORT_PATH + '.')) narrativeOwned.push(command);
            else { i++; continue; }
            // Keep card commands and any sibling fields in a parent namespace write.
            commands.splice(i, 1);
        }
        const ctx = getContext();
        const index = ctx.chat.findLastIndex(message => !message.is_user && !message.is_system &&
            (message.mes === content || message.swipes?.includes(content)));
        const request = requestBefore(ctx.chat, index < 0 ? ctx.chat.length : index) ?? settings();
        let value = previous;
        for (const command of owned) {
            if (commandPath(command) !== SKILL_PATH || !['set', 'replace', 'insert', 'add'].includes(command.type ?? command.op)) continue;
            try { value = parseValue(command.value ?? command.args?.at(-1)); }
            catch { lastError = '技能判定不是可读取的 JSON，请检查 MVU 内容。'; }
        }
        const packet = isObject(value) ? validateSelection(value, request) : null;
        if (packet) packet._source = owned.length ? { messageId: index, swipeId: ctx.chat[index]?.swipe_id ?? 0 } : previous?._source;
        let report = previousReport;
        for (const command of narrativeOwned) {
            if (commandPath(command) !== REPORT_PATH || !['set', 'replace', 'insert', 'add'].includes(command.type ?? command.op)) continue;
            try { report = parseValue(command.value ?? command.args?.at(-1)); } catch { report = null; }
        }
        const reportWritten = narrativeOwned.some(command => commandPath(command) === REPORT_PATH && ['set', 'replace', 'insert', 'add'].includes(command.type ?? command.op));
        const skillReportWritten = owned.some(command => {
            if (commandPath(command) !== SKILL_PATH || !['set', 'replace', 'insert', 'add'].includes(command.type ?? command.op)) return false;
            try {
                const value = parseValue(command.value ?? command.args?.at(-1));
                return isObject(value) && Array.isArray(value.本轮处理);
            } catch { return false; }
        });
        const reply = index >= 0 ? ctx.chat[index] : null;
        // Matching content does not establish an assistant update: user/direct parses
        // must not allocate a UID and change an older reply's narrative revision.
        const uid = reply?.extra?.[NARRATIVE_KEY]?.uid;
        frames.set(variables, { chat: ctx.chat, packet, skillReportWritten, report, reportWritten, index, content, reply, uid, swipeId: reply?.swipe_id ?? 0 });
    };
    const finishUpdate = variables => {
        const frame = frames.get(variables);
        if (!frame) return false;
        const ctx = getContext();
        if (ctx.chat !== frame.chat) { frames.delete(variables); return false; }
        if (frame.restored) return true;
        frame.restored = true;
        const { packet, report, reportWritten } = frame;
        // Restore skills and inherited narrative state for every role. A fresh
        // narrative report still needs the assistant message's identity/evidence checks.
        if ((packet && !writePacket(variables, packet)) ||
            (!reportWritten && isObject(report) && !writePacket(variables, report, REPORT_FIELD))) lastError = 'MVU 中的随机指令工作台字段不是对象，未覆盖原值。';
        else lastError = '';
        setTimeout(onChange, 0);
        return true;
    };
    const beforeWrite = context => {
        const variables = context?.variables;
        const frame = frames.get(variables);
        if (!frame || !finishUpdate(variables)) return;
        frames.delete(variables);
        const ctx = getContext();
        const { packet, skillReportWritten, report, reportWritten, index, content, reply, uid, swipeId } = frame;
        const sameReply = !!reply && ctx.chat[index] === reply && (reply.swipe_id ?? 0) === swipeId && reply.extra?.[NARRATIVE_KEY]?.uid === uid && reply.mes === content;
        const previousUser = sameReply ? ctx.chat.slice(0, index).findLast(message => message.is_user && !message.is_system) : null;
        const record = selectedExtra(previousUser)?.auto_random_input;
        const turn = record?.narrative ?? null;
        const skillTurn = record?.skills ?? null;
        const validReport = !!(reportWritten && sameReply && turn && validateNarrativeReport(report, turn, content).valid);
        if (validReport && !writePacket(variables, report, REPORT_FIELD)) lastError = 'MVU 中的随机指令工作台字段不是对象，未覆盖原值。';
        if (sameReply) {
            // Save only explicitly written reports for the current request. Never
            // attribute inherited MVU content to this reply or to a different swipe.
            const swipe = String(swipeId);
            const savedSkills = reply.extra?.[SKILL_REPORTS_KEY]?.swipes;
            if (skillReportWritten && skillTurn?.request?.id && Array.isArray(packet?.本轮处理)) {
                const ids = new Set((skillTurn.results ?? []).map(item => item.id));
                const reports = packet.本轮处理.filter(item => ids.has(item.检定ID) && typeof item.处理 === 'string');
                reply.extra ??= {};
                const data = reply.extra[SKILL_REPORTS_KEY] ??= { swipes: {} };
                data.swipes[swipe] = { requestId: skillTurn.request.id, reports };
                void ctx.saveChat?.();
            } else if (savedSkills && Object.hasOwn(savedSkills, swipe)) {
                delete savedSkills[swipe];
                void ctx.saveChat?.();
            }
            if (validReport) {
                reply.extra ??= {};
                const data = reply.extra[NARRATIVE_KEY] ??= { uid: narrativeId(), swipes: {} };
                const swipe = String(reply.swipe_id ?? 0);
                data.swipes[swipe] = { ...data.swipes[swipe], report };
                void ctx.saveChat?.();
            } else {
                const entry = reply.extra?.[NARRATIVE_KEY]?.swipes?.[String(swipeId)];
                if (entry && Object.hasOwn(entry, 'report')) { delete entry.report; void ctx.saveChat?.(); }
            }
        }
        setTimeout(onChange, 0);
    };
    const events = getContext().eventSource;
    const afterSchemaEvent = 'mag_variable_update_ended_for_zod';
    events.on('mag_command_parsed', parsed);
    events.on(afterSchemaEvent, finishUpdate);
    events.on('mag_variable_update_ended', variables => {
        if (!frames.has(variables)) return;
        // MVU emits this final barrier after schema reconciliation for ALL updates,
        // including user messages and direct updateVariables calls. Card listeners may
        // have registered since our extension loaded, so re-establish the order each time.
        if (events.makeLast) events.makeLast(afterSchemaEvent, finishUpdate);
        else if (events.removeListener) {
            events.removeListener(afterSchemaEvent, finishUpdate);
            events.on(afterSchemaEvent, finishUpdate);
        }
    });
    // User/direct updates never reach this hook. Do not infer their role from
    // content matching an earlier reply when attaching or clearing story history.
    // It also restores buffers for older assistant-only MVU event sequences.
    events.on('mag_before_message_update', beforeWrite);
    const chatChanged = getContext().eventTypes?.CHAT_CHANGED;
    if (chatChanged) events.on(chatChanged, () => { frames = new WeakMap(); legacyReportCache = new WeakMap(); });
    return { settings, view, prepareTurn, restore, recent, legacyReport,
        statistics: () => collectSkillStatistics(getContext().chat, legacyReport),
        revision: () => {
            const { migrationSnapshot, ...config } = settings();
            return `${sheetRevision}:${JSON.stringify(config)}`;
        },
        resetSheet: () => { sheetRevision++; onChange(); },
        enabled: () => {
            const config = settings();
            return config.enabled || config.passiveEnabled;
        },
        reset: () => { lastError = ''; onChange(); },
    };
}
