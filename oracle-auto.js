import { SETTINGS_KEY, createGroup, createRule, uniqueGroupName } from './core.js';
import { ORACLE_SETTINGS_KEY, validateGeneratedConfig } from './oracle-config.js';
import { autoOracleState, reconcileAutoOracleState, saveAutoOracleState } from './oracle-auto-state.js';
import { narrativeConfig, readStatPath, refreshNarrativeScene, saveNarrativeConfig } from './narrative.js';
import { mvuApi } from './mvu-skills.js';

const SAME_FLOOR = new Set(['regenerate', 'swipe', 'continue', 'append', 'appendFinal', 'first_message', 'quiet', 'impersonate']);
const MAX_SCENE_WRITE_RETRIES = 10;
const chatKey = ctx => JSON.stringify([ctx.groupId != null ? null : ctx.characterId, ctx.groupId, ctx.chatId]);

// Append mode targets an existing group, never creates or changes a shared one.
// The generated tail is stored separately in this chat's metadata.
function appendTargetGroup(ctx, narrative, auto = {}) {
    const store = ctx.extensionSettings[SETTINGS_KEY];
    const sceneActive = narrative.sceneGroupId && narrative.sceneGroupId !== narrative.longGroupId &&
        narrative.sceneGroupRevision === narrative.sceneRevision;
    const targetId = narrative.enabled
        ? (sceneActive ? narrative.sceneGroupId : narrative.longGroupId)
        : (store.groups.some(group => group.id === auto.appendGroupId) ? auto.appendGroupId : store.activeGroupId);
    return store.groups.find(group => group.id === targetId) ?? null;
}

export function installAutoOracle(getContext, service, {
    onChange = () => {}, onApply = () => {}, onChatChange = () => {},
    isMainGenerating,
    notify = (kind, message) => globalThis.toastr?.[kind]?.(message, '自动生成随机指令'),
} = {}) {
    let context = getContext();
    reconcileAutoOracleState(context);
    let seen = new WeakSet(context.chat ?? []), generationType;
    let lastFloor = (context.chat?.length ?? 0) - 1;
    let queued = false, queuedManual = false, task = null, mainBusy = false, waitTimer;
    const sameChat = ctx => ctx.chat === getContext().chat && ctx.chatMetadata === getContext().chatMetadata
        && chatKey(ctx) === chatKey(getContext());
    const state = () => autoOracleState(getContext());
    const save = value => saveAutoOracleState(getContext(), value);

    let sceneFloor = null, sceneTimer, queuedScene = null;
    function forgetSceneFloor(dropQueued = true) {
        sceneFloor = null;
        clearTimeout(sceneTimer);
        if (dropQueued && queuedScene) { queuedScene = null; queued = state().enabled && state().progress >= state().interval; }
    }
    function currentSceneData(ctx, index = ctx.chat.length - 1) {
        try { return mvuApi()?.getMvuData({ type:'message', message_id:index }); }
        catch { return undefined; }
    }
    function observeScene(anchor = sceneFloor) {
        if (!anchor || anchor !== sceneFloor || !sameChat(anchor.ctx)) return;
        const { ctx, message, id, swipe } = anchor;
        if (ctx.chat.at(-1) !== message || (message.swipe_id ?? 0) !== swipe || message.mes !== anchor.text) return;
        const auto = state(), scene = narrativeConfig(ctx);
        if (!auto.enabled || !auto.triggerOnSceneChange || !scene.enabled || !scene.scenePath || scene.scenePath !== anchor.path) return;
        const previous = scene.sceneValue, revision = scene.sceneRevision;
        refreshNarrativeScene(ctx, scene, currentSceneData(ctx, id));
        if (anchor.replacement || previous == null || scene.sceneRevision === revision || auto.lastTriggeredSceneRevision === scene.sceneRevision) return;
        auto.lastTriggeredSceneRevision = scene.sceneRevision;
        auto.progress = 0; save(auto);
        if (task && !task.manual && !task.cancelled && task.sceneRevision !== scene.sceneRevision) {
            task.cancelled = true;
            service.cancel();
        }
        queued = true; queuedManual = false; queuedScene = { ...anchor, revision: scene.sceneRevision };
        onChange(); void pump();
    }
    function afterSceneUpdate(frame) {
        const anchor = sceneFloor;
        if (!anchor) return;
        clearTimeout(sceneTimer);
        const scoped = frame?.message_content === anchor.text && frame?.variables?.stat_data;
        const expected = scoped ? readStatPath(scoped, anchor.path) : undefined;
        // Schema hooks run before the message store is written. Only a write
        // explicitly tied to this reply may request a longer wait for its value.
        function readCommitted(attempt) {
            if (anchor !== sceneFloor || !sameChat(anchor.ctx) || anchor.ctx.chat.at(-1) !== anchor.message ||
                anchor.text !== anchor.message.mes || anchor.swipe !== (anchor.message.swipe_id ?? 0)) return;
            const config = narrativeConfig(anchor.ctx);
            if (anchor.path !== config.scenePath || !config.enabled || !state().triggerOnSceneChange) return;
            observeScene(anchor);
            const awaitingWrite = expected !== undefined &&
                JSON.stringify(narrativeConfig(anchor.ctx).sceneValue) !== JSON.stringify(expected);
            if (attempt < (awaitingWrite ? MAX_SCENE_WRITE_RETRIES : 3)) {
                sceneTimer = setTimeout(() => readCommitted(attempt + 1), [0, 100, 400, 1000][Math.min(attempt, 3)]);
                sceneTimer.unref?.();
            }
        }
        readCommitted(0);
    }

    const clearWait = () => { clearTimeout(waitTimer); waitTimer = undefined; };
    function mainIsBusy() {
        // GENERATION_STARTED also fires for slash commands and other paths that
        // can return without an ENDED event. Prefer the host's live state.
        const busy = isMainGenerating?.();
        return typeof busy === 'boolean' ? busy : mainBusy;
    }
    function waitForMain() {
        if (waitTimer !== undefined || !isMainGenerating) return;
        waitTimer = setTimeout(() => { waitTimer = undefined; void pump(); }, 250);
        waitTimer.unref?.();
    }

    function cancel(reason) {
        queued = false; queuedManual = false;
        clearWait();
        if (!task || task.cancelled) return;
        task.cancelled = true;
        service.cancel();
        notify('info', reason);
    }

    async function pump() {
        if (!queued || task || service.busy || !state().enabled || !getContext().chat?.length) return;
        if (mainIsBusy()) { waitForMain(); return; }
        clearWait();
        const manual = queuedManual, sceneAnchor = queuedScene;
        queuedScene = null;
        queued = false; queuedManual = false;
        const ctx = getContext(), settings = reconcileAutoOracleState(ctx);
        // Automatic attempts start a new interval, even when the API fails.
        if (!manual) { settings.progress = 0; save(settings); }
        const narrative = narrativeConfig(ctx);
        // Establish the current scene before capturing the job's revision;
        // otherwise the first read of a newly bound path looks like an
        // in-flight scene change and discards a successful generation.
        if (narrative.enabled && narrative.scenePath) refreshNarrativeScene(ctx, narrative, currentSceneData(ctx));
        if (sceneAnchor && (!settings.triggerOnSceneChange || !narrative.enabled || sceneAnchor.path !== narrative.scenePath ||
            sceneAnchor.revision !== narrative.sceneRevision || ctx.chat[sceneAnchor.id] !== sceneAnchor.message ||
            (sceneAnchor.message.swipe_id ?? 0) !== sceneAnchor.swipe || sceneAnchor.message.mes !== sceneAnchor.text)) return;
        const job = { manual, cancelled: false, sceneRevision: narrative.sceneRevision, sceneGroupId: narrative.sceneGroupId,
            appendMode: settings.appendMode };
        task = job; onChange();
        try {
            if (job.appendMode && !appendTargetGroup(ctx, narrative, settings))
                throw new Error(narrative.enabled
                    ? '追加模式需要在剧情设置中先绑定平时或有效的场景配置组。'
                    : '追加模式需要先选择一个现有随机指令配置组。');
            const draft = await service.generate('random', { ...ctx.extensionSettings[ORACLE_SETTINGS_KEY], randomDice: settings.diceSides, ruleCount: settings.ruleCount }, settings.prompt, undefined, {
                commandCount: settings.commandCount,
                ...(settings.triggerOnSceneChange && narrative.enabled && narrative.scenePath && narrative.sceneValue != null
                    ? { sceneHint: '当前场景变量（' + narrative.scenePath.slice(0, 200) + '）：' +
                        (typeof narrative.sceneValue === 'string' ? narrative.sceneValue : JSON.stringify(narrative.sceneValue)).slice(0, 400) } : {}),
            });
            if (job.cancelled || !sameChat(ctx) || (sceneAnchor &&
                (ctx.chat[sceneAnchor.id] !== sceneAnchor.message || sceneAnchor.text !== sceneAnchor.message.mes ||
                 (sceneAnchor.message.swipe_id ?? 0) !== sceneAnchor.swipe))) return;
            if (draft.error) throw new Error(draft.error);
            const generated = validateGeneratedConfig(draft.value, 'random', draft.options).randomGroups[0];
            for (const rule of generated.rules) {
                const entries = settings.diceSides === 100
                    ? rule.ranges.map((row, i) => ({ command: row.range === String(i + 1) ? row.command : '', metadata: row.metadata }))
                    : rule.commands.slice(0, settings.commandCount).map((command, i) => ({ command, metadata: rule.commandMetadata?.[i] }));
                const commands = entries.map(entry => entry.command);
                const extra = settings.diceSides === 100 ? rule.ranges.length !== settings.commandCount || rule.commands.some(command => command.trim())
                    : rule.ranges.length > 0 || rule.commands.slice(settings.commandCount).some(command => command.trim());
                if (commands.length !== settings.commandCount || commands.some(command => !command.trim()) || extra) {
                    throw new Error(`每套骰子须按顺序提供 ${settings.commandCount} 条非空指令，且不能包含额外指令。`);
                }
                rule.commands = Array(20).fill('');
                rule.commandMetadata = Array(20).fill(null);
                rule.ranges = [];
                commands.forEach((command, i) => {
                    const from = settings.mapping === 'even' ? Math.floor(i * settings.diceSides / settings.commandCount) + 1 : i + 1;
                    const to = settings.mapping === 'even' ? Math.floor((i + 1) * settings.diceSides / settings.commandCount) : from;
                    const metadata = entries[i].metadata;
                    if (metadata?.persistent) throw new Error('自动生成不能创建常驻指令。');
                    if (settings.diceSides === 100) rule.ranges.push({ range: from === to ? String(from) : `${from}-${to}`, command, ...(metadata ? { metadata } : {}) });
                    else for (let point = from; point <= to; point++) { rule.commands[point - 1] = command; rule.commandMetadata[point - 1] = metadata; }
                });
            }
            const store = ctx.extensionSettings[SETTINGS_KEY];
            observeScene();
            const next = reconcileAutoOracleState(ctx);
            const currentNarrative = narrativeConfig(ctx);
            if (currentNarrative.enabled && currentNarrative.scenePath)
                refreshNarrativeScene(ctx, currentNarrative, currentSceneData(ctx));
            if (sceneAnchor && (!next.triggerOnSceneChange || currentNarrative.scenePath !== sceneAnchor.path)) return;
            if (currentNarrative.enabled !== narrative.enabled || (narrative.enabled &&
                (currentNarrative.sceneRevision !== job.sceneRevision || currentNarrative.sceneGroupId !== job.sceneGroupId || currentNarrative.longGroupId !== narrative.longGroupId))) return;
            // Placement is a local choice, not part of the model request.
            // If the user changes it while Oracle is running, use their latest
            // choice instead of accidentally creating a redundant group.
            if (next.appendMode) {
                const target = appendTargetGroup(ctx, currentNarrative, next);
                if (!target) throw new Error('追加目标配置组已被删除或解绑，未应用生成结果。');
                // One managed tail per chat. Every regeneration replaces only
                // this tail, never the user's original dice or another chat's
                // shared library entries. No group creation in this mode.
                next.appendRules = generated.rules.map(rule => createRule(rule.name, rule));
                next.appendGroupId = target.id;
                next.appendSceneRevision = narrative.enabled && next.triggerOnSceneChange ? job.sceneRevision : null;
                next.useGroup = false;
                job.applied = true;
                const message = `已在“${target.name}”原有指令后更新 ${next.appendRules.length} 套自动骰子（仅当前聊天，不新增配置组）。${store.enabled ? '' : '随机指令总开关关闭，发送时不会追加。'}`;
                next.lastResult = { kind: 'success', message, at: Date.now() };
                save(next); onApply(); notify('success', message);
                return;
            }
            let group = store.groups.find(item => item.id === (narrative.enabled ? currentNarrative.sceneGroupId : next.groupId));
            // An append branch keeps its inherited scene for the overlay, but
            // must not replace it when placement later changes to dedicated.
            // Defer allocation until a valid result actually needs this write.
            if (narrative.enabled && next.inheritedSceneGroupId && currentNarrative.sceneGroupId === next.inheritedSceneGroupId)
                group = store.groups.find(item => item.id === next.groupId && item.id !== next.inheritedSceneGroupId);
            if (narrative.enabled && group?.id === currentNarrative.longGroupId) group = null;
            if (group) {
                const rules = generated.rules.map(rule => createRule(rule.name, rule));
                group.rules = rules;
            } else {
                const label = String(ctx.chatId || ctx.name2 || '当前聊天').replace(/\.jsonl$/i, '').slice(0, 60);
                group = createGroup(uniqueGroupName(store, `神谕自动 · ${label}`), generated);
                store.groups.push(group);
            }
            next.groupId = group.id;
            next.useGroup = !narrative.enabled;
            if (narrative.enabled) {
                next.inheritedSceneGroupId = null;
                currentNarrative.sceneGroupId = group.id; currentNarrative.sceneGroupRevision = job.sceneRevision;
                currentNarrative.configVersion++; saveNarrativeConfig(ctx, currentNarrative);
            }
            job.applied = true;
            const message = `已更新并选用“${group.name}”，共 ${group.rules.length} 套指令。${store.enabled ? '' : '随机指令总开关关闭，发送时不会追加。'}`;
            next.lastResult = { kind: 'success', message, at: Date.now() };
            ctx.saveSettingsDebounced(); save(next);
            onApply(); notify('success', message);
        } catch (error) {
            if (job.cancelled) return;
            const message = job.applied ? `配置已更新，但保存或界面刷新失败：${error.message}`
                : `自动生成失败：${error.message} 原配置已保留，不自动重试。`;
            if (sameChat(ctx)) {
                const next = state();
                next.lastResult = { kind: 'error', message, at: Date.now() }; save(next);
            }
            notify('error', message);
        } finally {
            if (task === job) task = null;
            onChange();
            // At most one pending update, even when several intervals elapsed while busy.
            if (queued) queueMicrotask(pump);
        }
    }

    function receive(id, type) {
        const ctx = getContext(), message = ctx.chat?.[id];
        if (seen.has(message) && sceneFloor?.message === message) { observeScene(); return; }
        if (!message || message.is_user || message.is_system || !message.mes?.trim() || seen.has(message)) return;
        seen.add(message);
        forgetSceneFloor(false);
        // Group regeneration deletes and recreates its replies with type "normal".
        // Replacements at existing floors do not count; a new user turn resets the baseline.
        const replacesFloor = id <= lastFloor;
        lastFloor = Math.max(lastFloor, id);
        const next = state();
        if (!next.enabled) return;
        const replacement = replacesFloor || SAME_FLOOR.has(type) || SAME_FLOOR.has(generationType);
        if (next.triggerOnSceneChange && id === ctx.chat.length - 1)
            sceneFloor = { ctx, message, id, text: message.mes, swipe: message.swipe_id ?? 0, path: narrativeConfig(ctx).scenePath, replacement };
        if (replacement) { observeScene(); return; }
        next.progress = Math.min(next.interval, next.progress + 1);
        save(next);
        if (next.progress >= next.interval) { queued = true; queuedManual = false; }
        observeScene();
        onChange();
        // Never make the host's message event wait for a model request.
        void pump();
    }

    function syncBaseline(ctx) {
        const scene = narrativeConfig(ctx);
        if (state().enabled && state().triggerOnSceneChange && scene.enabled && scene.scenePath && ctx.chat?.length)
            refreshNarrativeScene(ctx, scene, currentSceneData(ctx));
    }
    syncBaseline(context);
    const { eventSource, eventTypes } = context;
    eventSource.on(eventTypes.GENERATION_STARTED, (type, params, dryRun) => {
        // Oracle's own quiet requests must not change the main reply's generation type.
        if (!dryRun && type !== 'quiet' && type !== 'impersonate') {
            if (SAME_FLOOR.has(type)) forgetSceneFloor();
            generationType = type;
            if (!eventTypes.GENERATION_AFTER_COMMANDS) mainBusy = true;
        }
    });
    if (eventTypes.GENERATION_AFTER_COMMANDS) eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, (type, params, dryRun) => {
        if (!dryRun && type !== 'quiet' && type !== 'impersonate') mainBusy = true;
    });
    for (const name of ['GENERATION_ENDED', 'GENERATION_STOPPED']) {
        if (eventTypes[name]) eventSource.on(eventTypes[name], () => { mainBusy = false; void pump(); });
    }
    for (const receivedEvent of new Set([eventTypes.CHARACTER_MESSAGE_RENDERED, eventTypes.MESSAGE_RECEIVED])) {
        if (receivedEvent) eventSource.on(receivedEvent, receive);
    }
    for (const name of ['mag_variable_update_ended_for_zod', 'mag_variable_update_ended', 'mag_before_message_update']) {
        eventSource.on(name, afterSceneUpdate);
    }
    for (const name of ['MESSAGE_SWIPED','MESSAGE_EDITED','MESSAGE_DELETED']) {
        if (eventTypes[name]) eventSource.on(eventTypes[name], () => forgetSceneFloor());
    }
    if (eventTypes.MESSAGE_SENT) eventSource.on(eventTypes.MESSAGE_SENT, () => { forgetSceneFloor(); lastFloor = getContext().chat.length - 1; });
    eventSource.on(eventTypes.CHAT_CHANGED, () => {
        forgetSceneFloor();
        cancel('已切换聊天，本次自动生成已取消。');
        context = getContext();
        reconcileAutoOracleState(context); syncBaseline(context);
        seen = new WeakSet(context.chat ?? []); generationType = undefined; mainBusy = false; lastFloor = (context.chat?.length ?? 0) - 1;
        onChatChange(); onChange();
    });
    service.subscribe(() => { onChange(); if (!service.busy) queueMicrotask(pump); });

    return {
        state,
        get busy() { return !!task && !task.cancelled; },
        get pending() { return queued; },
        start({ interval, prompt, commandCount = state().commandCount, ruleCount = state().ruleCount, diceSides = state().diceSides, mapping = state().mapping, appendMode = state().appendMode, triggerOnSceneChange = state().triggerOnSceneChange }) {
            if (!getContext().chat?.length) throw new Error('请先打开一个聊天。');
            if (!Number.isSafeInteger(interval) || interval < 1) throw new Error('生成间隔须为大于等于 1 的整数。');
            if (![1,2,3,4,5,6,7,8,9,10,20,100].includes(diceSides) || !Number.isSafeInteger(commandCount) || commandCount < 1 || commandCount > diceSides || !Number.isSafeInteger(ruleCount) || ruleCount < 1 || ruleCount > 10 || !['first', 'even'].includes(mapping)) throw new Error('骰子数量须为 1 到 10，指令条数须为 1 到骰子面数。');
            if (typeof triggerOnSceneChange !== 'boolean') throw new Error('场景变化联动必须为布尔值。');
            if (typeof appendMode !== 'boolean') throw new Error('追加模式配置必须为布尔值。');
            const next = reconcileAutoOracleState(getContext());
            Object.assign(next, { enabled: true, interval, prompt, commandCount, ruleCount, diceSides, mapping, appendMode, triggerOnSceneChange, progress: 0 });
            if (appendMode) next.useGroup = false;
            save(next); seen = new WeakSet(getContext().chat); lastFloor = getContext().chat.length - 1; queued = true; queuedManual = false;
            onChange(); return pump();
        },
        regenerate() {
            if (!state().enabled || !getContext().chat?.length) throw new Error('请先开启当前聊天的自动生成。');
            if (task || queued) return;
            queued = true; queuedManual = true; onChange(); return pump();
        },
        stop() {
            forgetSceneFloor();
            const next = reconcileAutoOracleState(getContext()); next.enabled = false; save(next);
            cancel('自动生成已关闭，本次请求已取消，已有配置保留。');
            onChange();
        },
        update({ interval, prompt, commandCount = state().commandCount, ruleCount = state().ruleCount, diceSides = state().diceSides, mapping = state().mapping, appendMode = state().appendMode, triggerOnSceneChange = state().triggerOnSceneChange }) {
            if (!Number.isSafeInteger(interval) || interval < 1) throw new Error('生成间隔须为大于等于 1 的整数。');
            if (![1,2,3,4,5,6,7,8,9,10,20,100].includes(diceSides) || !Number.isSafeInteger(commandCount) || commandCount < 1 || commandCount > diceSides || !Number.isSafeInteger(ruleCount) || ruleCount < 1 || ruleCount > 10 || !['first', 'even'].includes(mapping)) throw new Error('骰子数量须为 1 到 10，指令条数须为 1 到骰子面数。');
            if (typeof triggerOnSceneChange !== 'boolean') throw new Error('场景变化联动必须为布尔值。');
            if (typeof appendMode !== 'boolean') throw new Error('追加模式配置必须为布尔值。');
            const next = reconcileAutoOracleState(getContext());
            if (next.interval !== interval) { next.progress = 0; queued = false; queuedManual = false; clearWait(); }
            if (next.triggerOnSceneChange !== triggerOnSceneChange) {
                forgetSceneFloor();
                const ctx = getContext(), scene = narrativeConfig(ctx);
                if (triggerOnSceneChange && scene.enabled && scene.scenePath) refreshNarrativeScene(ctx, scene, currentSceneData(ctx));
            }
            Object.assign(next, { interval, prompt, commandCount, ruleCount, diceSides, mapping, appendMode, triggerOnSceneChange });
            if (appendMode) next.useGroup = false;
            save(next); onChange();
        },
    };
}
