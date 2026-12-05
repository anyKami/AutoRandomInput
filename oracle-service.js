import { SETTINGS_KEY } from './core.js';
import { selectedExtra } from './draw-state.js';
import { SKILL_GROUPS_KEY, loadSkillGroup } from './skill-groups.js';
import { SKILL_SETTINGS_KEY, newSkillId, normalizeSkillSettings } from './skills.js';
import { importConfigBundle } from './config-transfer.js';
import { mvuApi } from './mvu-skills.js';
import { normalizeOracleSettings, oracleMessages, parseOracleReply, validateGeneratedConfig, validateOracleDraft } from './oracle-config.js';
import { selectRandomGroup } from './oracle-auto-state.js';
import { foldNarrative, narrativeConfig, refreshNarrativeScene, saveNarrativeConfig, summarizeThreads } from './narrative.js';
import { setArcBeat } from './story-arc.js';

export function oracleCapabilities(api) {
    const missing = typeof api?.run === 'function' ? [] : ['run'];
    let compatible = false;
    try { compatible = typeof api?.isCompatible === 'function' && api.isCompatible(1); } catch { /* faulty dependency stays optional */ }
    if (!compatible) missing.unshift('Hook API v1');
    let connection = '';
    try {
        const s = api?.context?.getSettings?.();
        if (s) connection = s.mode === 'direct' ? `直连 · ${s.model || '未选择模型'}` : '使用神谕的连接配置';
    } catch { /* optional display only */ }
    return { ready: !missing.length, missing, connection };
}

// Read-only cleaning: no macro evaluator or template engine is invoked on model/context text.
export function cleanOracleText(text) {
    return String(text ?? '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<%(?:[\s\S]*?)%>/g, '')
        .replace(/<(UpdateVariable|update|script|style|status_current_variables)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
        .replace(/\{\{\s*(?:get|set)(?:_message_)?var(?:iable)?\b[\s\S]*?\}\}/gi, '');
}

function chatOwner(ctx) {
    if (!ctx.chatId) return ctx.chatMetadata?.integrity || ctx.chatMetadata || ctx.chat;
    const owner = ctx.groupId != null ? ['group', ctx.groupId] : ['character', ctx.characters?.[ctx.characterId]?.avatar ?? ctx.characterId];
    return JSON.stringify([owner, ctx.chatId, ctx.chatMetadata?.integrity ?? null]);
}

function latestMvuData(ctx, host) {
    let index = (ctx.chat?.length ?? 0) - 1;
    while (index >= 0 && ctx.chat[index]?.is_system) index--;
    return index >= 0 ? mvuApi(host)?.getMvuData({ type: 'message', message_id: index }) : null;
}

export async function collectOracleContext(api, ctx, options, host = globalThis) {
    const blocks = [], notes = [];
    const add = (title, raw, max, tail = false) => {
        let text = cleanOracleText(raw).replace(/\{\{user\}\}/gi, () => ctx.name1 || '用户')
            .replace(/\{\{char\}\}/gi, () => ctx.name2 || '角色').trim();
        if (!text) { notes.push(`${title}：未读到内容。`); return; }
        if (text.length > max) { text = tail ? text.slice(-max) : text.slice(0, max); notes.push(`${title}已截取至 ${max} 字符。`); }
        blocks.push(`=== ${title} ===\n${text}`);
    };
    async function read(title, method, args, limit, tail) {
        if (typeof api.context?.[method] !== 'function') { notes.push(`${title}读取接口不可用。`); return; }
        try { add(title, await api.context[method](...args), limit, tail); }
        catch { notes.push(`${title}读取失败，本次未附带。`); }
    }
    if (options.includeCard) await read('角色卡及人设', 'buildCardSection', [ctx], options.cardLimit ?? 16000);
    if (options.includeTranscript) {
        const messages = options.transcriptCount > 0 ? ctx.chat.slice(-options.transcriptCount) : ctx.chat;
        const context = { ...ctx, chat: messages.map(message => {
            const block = selectedExtra(message)?.[SETTINGS_KEY]?.block;
            return { ...message, mes: block && message.mes?.includes(block) ? message.mes.replace(block, '') : message.mes };
        }) };
        await read('近期对话', 'buildTranscript', [context, { keepMechanism: false }], options.transcriptLimit, true);
    }
    if (options.worldInfo !== 'off') await read('世界书相关条目', 'buildWorldInfo', [{ forceMode: options.worldInfo }], options.worldInfoLimit);
    if (options.includeMvu) {
        try {
            const data = latestMvuData(ctx, host);
            if (data?.stat_data) {
                const copy = JSON.parse(JSON.stringify(data.stat_data));
                delete copy.随机指令工作台;
                add('当前 MVU 状态', JSON.stringify(copy), 12000);
            } else notes.push('当前聊天未读到 MVU 状态。');
        } catch { notes.push('MVU 状态读取失败，本次未附带。'); }
    }
    return { blocks, notes };
}

export function createOracleRequestGate() {
    let owner;
    const listeners = new Set();
    const changed = () => { for (const listener of listeners) listener(); };
    return {
        get busy() { return !!owner; },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        acquire(token) {
            if (owner) throw new Error('正在生成，请等待或先取消。');
            owner = token; changed();
        },
        release(token) { if (owner === token) { owner = null; changed(); } },
    };
}

export function createOracleService(getContext, skillService, host = globalThis,
    { gate = createOracleRequestGate(), automatic = false } = {}) {
    const previews = new Map();
    let current, draft, sequence = 0;
    const isCurrent = scope => {
        const ctx = getContext();
        return scope.owner === chatOwner(ctx) && (!automatic || (scope.chat === ctx.chat && scope.metadata === ctx.chatMetadata));
    };
    const cancel = () => { sequence++; current?.abort(); current = null; if (automatic) draft = null; };
    const valid = () => !current && !!draft && !draft.applied && isCurrent(draft.scope);
    return {
        cancel, valid,
        currentOwner: () => chatOwner(getContext()),
        get generating() { return !!current; },
        resume(target) {
            draft = previews.get(chatOwner(getContext()))?.get(target) ?? null;
            return draft;
        },
        get busy() { return gate.busy; },
        subscribe: gate.subscribe,
        get draft() { return draft; },
        capabilities: () => oracleCapabilities(host.StoryOracleAPI),
        async generate(target, values, requirements = '', onProgress = () => {}, automaticOptions = {}) {
            if (gate.busy) throw new Error('正在生成，请等待或先取消。');
            const api = host.StoryOracleAPI;
            const caps = oracleCapabilities(api);
            if (!caps.ready) throw new Error(`故事神谕接口不可用：${caps.missing.join('、')}。请安装或启用故事神谕。`);
            const ctx = getContext();
            if (automatic && !ctx.chat?.length) throw new Error('请先打开一个聊天。');
            const scope = automatic ? { owner:chatOwner(ctx), chat:ctx.chat, metadata:ctx.chatMetadata } : { owner:chatOwner(ctx) };
            const options = normalizeOracleSettings(values);
            const useChat = automatic || options.includeCard || options.includeTranscript || options.includeMvu || options.worldInfo !== 'off';
            const source = { ...ctx, chat: useChat ? structuredClone(ctx.chat ?? []) : [] };
            const id = ++sequence;
            const ctl = new AbortController(); current = ctl;
            gate.acquire(ctl);
            let timedOut = false;
            const timeout = setTimeout(() => { timedOut = true; ctl.abort(); }, options.timeoutSeconds * 1000);
            const check = () => {
                if (id !== sequence || ctl.signal.aborted) throw new Error(timedOut ? '神谕请求超时，请调整超时或输出长度后重试。' : '已取消本次生成。');
                if (!isCurrent(scope)) throw new Error('已切换聊天，本次生成已取消。');
            };
            const cancelled = new Promise((_, reject) => ctl.signal.addEventListener('abort', () => {
                reject(new Error(timedOut ? '神谕请求超时，请重试。' : '已取消本次生成。'));
            }, { once: true }));
            const work = async () => {
                const context = await collectOracleContext(api, source, options, host); check();
                const narrative = useChat ? narrativeConfig(ctx) : {enabled:false};
                const state = narrative.enabled ? foldNarrative(source.chat, source.chat.length, {arcConfig:narrative}) : {threads:[]};
                const threads = state.threads.filter(t => t.status === 'active');
                if (state.arcState && ['random','both'].includes(target)) {
                    const {beat, beatIndex} = state.arcState, next = narrative.arc.beats[beatIndex+1];
                    context.blocks.push(['=== 当前剧作弧线（幕后参考） ===', beat.title, beat.tone,
                        '推荐主题：' + beat.preferTopics.join('、'), '压低主题：' + beat.reduceTopics.join('、'),
                        '张力区间：' + beat.tensionMin + '～' + beat.tensionMax,
                        ...(next ? ['下一幕预告：' + next.title + ' · ' + next.tone] : [])].join('\n'));
                }
                if (narrative.enabled) {
                    const summary = summarizeThreads(threads);
                    if (summary || narrative.preferences.trim() || Object.keys(narrative.topicPreferences).length || context.blocks.length)
                        context.blocks.push(`=== 已确认活跃剧情线摘要（仅供参考） ===\n${summary || '无'}\n=== 本聊天偏好（软要求） ===\n${narrative.preferences}\n主题偏好（prefer 表示偏好，reduce 表示减少）：${JSON.stringify(narrative.topicPreferences)}`);
                    const inactive = state.threads.filter(thread => thread.status !== 'active');
                    if (!automatic && inactive.length) context.blocks.push('=== 其他已知剧情线（可用于状态条件） ===\n' +
                        inactive.map(thread => `${thread.id} · ${thread.status} · ${thread.title}`).join('\n'));
                }
                if (automatic && automaticOptions.sceneHint) context.blocks.push(automaticOptions.sceneHint);
                if (!context.blocks.length && !String(requirements ?? '').trim())
                    throw new Error('没有读到剧情资料。可填写本次要求，或在设置中开启可用的上下文来源。');
                const messages = oracleMessages(target, options, requirements, context.blocks, { automatic, ...automaticOptions });
                const raw = await api.run(messages, { signal: ctl.signal, maxTokens: options.maxTokens,
                    onDelta: full => {
                        if (id === sequence && !ctl.signal.aborted && isCurrent(scope)) onProgress(String(full ?? '').length);
                    },
                });
                check();
                draft = { id, scope, target, options, requirements, notes: context.notes, messages, raw: String(raw ?? ''), applied: false };
                try {
                    draft.value = parseOracleReply(raw);
                    const parsed = automatic ? validateGeneratedConfig(draft.value, target, options) : validateOracleDraft(draft.value, target);
                    if (automatic && target !== 'arc') for (const group of parsed.randomGroups) for (const rule of group.rules) {
                        for (const meta of [...(rule.commandMetadata ?? []), ...rule.ranges.map(row => row.metadata)].filter(Boolean)) {
                            if (meta.persistent) throw new Error('自动生成不能创建常驻指令。');
                            if (meta.threadId && !threads.some(thread => thread.id === meta.threadId)) throw new Error('神谕关联了不存在或未活跃的剧情线。');
                            if (meta.conditions?.some(condition => condition?.type === 'thread' && !threads.some(thread => thread.id === condition.threadId))) throw new Error('神谕条件关联了不存在或未活跃的剧情线。');
                        }
                    }
                }
                catch (error) { draft.error = error.message; }
                if (!automatic) {
                    if (!previews.has(scope.owner)) previews.set(scope.owner, new Map());
                    previews.get(scope.owner).set(target, draft);
                }
                return draft;
            };
            try { return await Promise.race([work(), cancelled]); }
            finally { clearTimeout(timeout); if (current === ctl) current = null; gate.release(ctl); }
        },
        apply(value, { enableRandom = false, enableSkills = false, enableArc = false, saveOnly = false,
            applyRandom = true, loadSkills = true, randomDestination = 'scene' } = {}) {
            if (!valid()) throw new Error('预览已过期或已经保存，请重新生成。');
            const bundle = automatic ? validateGeneratedConfig(value, draft.target, draft.options) : validateOracleDraft(value, draft.target);
            const ctx = getContext();
            if (!saveOnly && !ctx.chat?.length && !ctx.chatId) throw new Error('请先打开目标聊天，或仅保存到组库。');
            const finishDraft = () => {
                draft.applied = true;
                const list = previews.get(draft.scope.owner);
                list?.delete(draft.target);
                if (!list?.size) previews.delete(draft.scope.owner);
            };
            if (draft.target === 'arc') {
                const config = narrativeConfig(ctx);
                config.arc = {...bundle.arc, id:newSkillId()}; config.arcStartIndex = 0;
                if (enableArc) { config.enabled = true; config.arcEnabled = true; }
                config.configVersion++; finishDraft();
                if (config.arcEnabled && setArcBeat(ctx.chat, 0, config.arc.beats[0].title, config.arc, true)) void ctx.saveChat?.();
                saveNarrativeConfig(ctx, config);
                return {arc:config.arc};
            }
            const narrative = narrativeConfig(ctx);
            const destination = narrative.enabled ? randomDestination : 'active';
            if (narrative.enabled && !['scene', 'long', 'library'].includes(destination)) throw new Error('请选择随机指令保存去向。');
            const selectRandom = !saveOnly && applyRandom && destination !== 'library' && !!bundle.randomGroups.length;
            const selectSkills = !saveOnly && loadSkills && !!bundle.skillGroups.length;
            // Prepare both libraries and the sheet before mutating either store.
            const random = structuredClone(ctx.extensionSettings[SETTINGS_KEY]);
            const library = structuredClone(ctx.extensionSettings[SKILL_GROUPS_KEY]);
            const added = importConfigBundle(bundle, random, library);
            // Portable imports detach local IDs. Restore them only for a group
            // being selected here, after checking the current branch.
            if (selectRandom) {
                const known = new Set(foldNarrative(ctx.chat ?? []).threads.map(thread => thread.id));
                bundle.randomGroups.forEach((group, groupIndex) => group.rules.forEach((rule, ruleIndex) => {
                    const destination = added.randomGroups[groupIndex].rules[ruleIndex];
                    const restore = (source, target) => {
                        if (!source || !target) return;
                        const ids = [source.threadId, ...(source.conditions ?? []).filter(condition => condition?.type === 'thread').map(condition => condition.threadId)].filter(Boolean);
                        if (ids.some(id => !known.has(id))) throw new Error('部分剧情线 ID 在当前分支不存在。请编辑关联，或先仅保存到组库，稍后绑定。');
                        if (source.threadId) target.threadId = source.threadId;
                        source.conditions?.forEach((condition, index) => {
                            if (condition?.type === 'thread' && condition.threadId && target.conditions?.[index]) target.conditions[index].threadId = condition.threadId;
                        });
                        if (ids.length && !source.needsBinding) delete target.needsBinding;
                    };
                    rule.commandMetadata?.forEach((meta, i) => restore(meta, destination.commandMetadata[i]));
                    rule.ranges.forEach((row, i) => { if (row.metadata) restore(row.metadata, destination.ranges[i].metadata); });
                }));
            }
            let sheet;
            if (selectRandom) {
                if (destination === 'active') random.activeGroupId = added.randomGroups[0].id;
                if (enableRandom) random.enabled = true;
            }
            if (selectSkills) {
                sheet = loadSkillGroup(ctx.chatMetadata[SKILL_SETTINGS_KEY] ?? normalizeSkillSettings(), added.skillGroups[0]);
                sheet.selectionRevision = newSkillId();
                if (enableSkills) sheet.enabled = true;
            }
            ctx.extensionSettings[SETTINGS_KEY] = random;
            ctx.extensionSettings[SKILL_GROUPS_KEY] = library;
            if (sheet) ctx.chatMetadata[SKILL_SETTINGS_KEY] = sheet;
            // Commit once even if a host save callback fails; a second click must not duplicate groups.
            finishDraft();
            if (selectRandom) {
                const groupId = added.randomGroups[0].id;
                if (destination === 'active') selectRandomGroup(ctx, groupId);
                else {
                    if (destination === 'scene') {
                        if (narrative.scenePath) {
                            let data;
                            try { data = latestMvuData(ctx, host); } catch { /* MVU is optional. */ }
                            refreshNarrativeScene(ctx, narrative, data);
                        }
                        narrative.sceneGroupId = groupId;
                        narrative.sceneGroupRevision = narrative.sceneRevision;
                    } else narrative.longGroupId = groupId;
                    narrative.configVersion++;
                    saveNarrativeConfig(ctx, narrative);
                }
            }
            if (sheet) skillService.resetSheet();
            ctx.saveSettingsDebounced();
            if (sheet && !(selectRandom && narrative.enabled)) {
                if (ctx.saveMetadataDebounced) ctx.saveMetadataDebounced();
                else if (ctx.saveMetadata) void ctx.saveMetadata();
            }
            return added;
        },
    };
}
