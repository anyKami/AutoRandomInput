import { AUTO_GROUP_PREFIX, DICE_SIDES, SETTINGS_KEY, createGroup, createRule, deckStatus, uniqueGroupName } from './core.js';
import { collectDrawState } from './draw-state.js';
import { ORACLE_SETTINGS_KEY, validateGeneratedConfig } from './oracle-config.js';
import { autoCommandMapping, autoOracleState, autoScene, composeAutoSettings, deckSignature, readDeckSignature, reconcileAutoOracleState, saveAutoOracleState } from './oracle-auto-state.js';
import { narrativeConfig, readStatPath, refreshNarrativeScene, effectiveNarrativeGroups } from './narrative.js';
import { mvuApi } from './mvu-skills.js';

const SAME_FLOOR = new Set(['regenerate', 'swipe', 'continue', 'append', 'appendFinal', 'first_message', 'quiet', 'impersonate']);
const MAX_SCENE_WRITE_RETRIES = 10;
const chatKey = ctx => JSON.stringify([ctx.groupId != null ? null : ctx.characterId, ctx.groupId, ctx.chatId]);

// Append mode targets an existing group, never creates or changes a shared one.
// The generated tail is stored separately in this chat's metadata.
function appendTargetGroup(ctx, narrative, auto, scene) {
    const store = ctx.extensionSettings[SETTINGS_KEY];
    if (auto.appendTargetId) return store.groups.find(group => group.id === auto.appendTargetId);
    if (narrative.enabled) {
        // Generation remains available with the random-input master switch off.
        return effectiveNarrativeGroups({ ...store, enabled: true }, narrative, scene.beat).at(-1);
    }
    return store.groups.find(group => group.id === auto.appendGroupId) ??
        store.groups.find(group => group.id === store.activeGroupId);
}

function generationTarget(ctx, narrative, auto, scene) {
    return auto.appendMode ? appendTargetGroup(ctx, narrative, auto, scene) :
        ctx.extensionSettings[SETTINGS_KEY].groups.find(group => group.id === (auto.replaceTargetId ?? auto.ownedGroupId));
}

function drawStatus(store, narrative, beat, target, auto) {
    if (!store.enabled) return '随机指令总开关关闭，发送时不会追加。';
    if (narrative.enabled && target && (auto.appendMode || auto.replaceTargetId)) {
        const groups = effectiveNarrativeGroups(store, narrative, beat);
        if (!groups.some(group => group.id === target.id)) return '当前剧情未绑定此组，绑定后参与抽取。';
    }
    if (!narrative.enabled && auto.appendMode && store.activeGroupId !== target?.id) return '选中此组后参与抽取。';
    return '';
}

function managedDeckRules(ctx, auto, narrative, scene) {
    const settings = composeAutoSettings(ctx, auto, narrative, scene);
    const active = !settings.enabled ? [] : narrative.enabled
        ? effectiveNarrativeGroups(settings, narrative, scene.beat)
        : settings.groups.filter(group => group.id === settings.activeGroupId);
    const id = auto.appendMode ? auto.appendGroupId : auto.appliedReplacementId ?? auto.groupId;
    const destination = auto.appendMode ? appendTargetGroup(ctx, narrative, auto, scene)?.id :
        auto.replaceTargetId ?? auto.groupId;
    const group = destination === id ? active.find(item => item.id === id) : null;
    let rules = group?.rules ?? [];
    if (auto.appendMode) {
        const appended = new Set(auto.appendRules.map(rule => rule.id));
        rules = rules.filter(rule => appended.has(rule.id));
    }
    return rules.filter(rule => rule.enabled && rule.drawMode === 'deck');
}

export function inspectAutoDeck(ctx, auto = autoOracleState(ctx), narrative = narrativeConfig(ctx)) {
    const managed = managedDeckRules(ctx, auto, narrative, autoScene(ctx, narrative));
    if (!managed.length) return { decks: [], depleted: false, signature: null };
    const history = collectDrawState(ctx.chat);
    const decks = [];
    for (const rule of managed) {
        const status = deckStatus(rule, history.get(rule.id));
        if (status) decks.push({ id: rule.id, ...status });
    }
    const users = ctx.chat.filter(message => message?.is_user && !message.is_system).length;
    return { decks, depleted: decks.some(deck => deck.remaining <= auto.deckThreshold), signature: deckSignature(users, decks) };
}

function formSettings(values, current) {
    const { interval, prompt, commandCount, ruleCount, diceSides, mapping, appendMode, triggerOnSceneChange,
        drawMode, triggerMode, deckThreshold, startMode, appendTargetId, replaceTargetId } = { ...current, ...values };
    if (!Number.isSafeInteger(interval) || interval < 1) throw new Error('生成间隔须为大于等于 1 的整数。');
    if (!DICE_SIDES.includes(diceSides) || !Number.isSafeInteger(commandCount) || commandCount < 1 || commandCount > diceSides || !Number.isSafeInteger(ruleCount) || ruleCount < 1 || ruleCount > 10) throw new Error('骰子数量须为 1 到 10，指令条数须为 1 到骰子面数。');
    if (typeof triggerOnSceneChange !== 'boolean') throw new Error('场景变化联动必须为布尔值。');
    if (!['immediate', 'wait'].includes(startMode)) throw new Error('请选择开启时的生成方式。');
    if ([appendTargetId, replaceTargetId].some(id => id !== null && (typeof id !== 'string' || !id)))
        throw new Error('请选择有效的目标组。');
    if (typeof appendMode !== 'boolean') throw new Error('追加模式配置必须为布尔值。');
    if (!['floor', 'deck', 'both'].includes(triggerMode) || !['dice', 'deck'].includes(drawMode)) throw new Error('请选择有效的触发策略与抽取方式。');
    if (!Number.isSafeInteger(deckThreshold) || deckThreshold < 0 || deckThreshold > 99) throw new Error('补货阈值须为 0 到 99 的整数。');
    if (triggerMode !== 'floor' && deckThreshold >= commandCount) throw new Error('补货阈值必须小于每骰指令条数。');
    const effectiveDrawMode = triggerMode === 'floor' ? drawMode : 'deck';
    if (effectiveDrawMode === 'dice' && !['first', 'even', 'prefix', 'spread'].includes(mapping)) throw new Error('请选择有效的指令映射。');
    return { interval, prompt, commandCount, ruleCount, diceSides, mapping: autoCommandMapping(mapping, effectiveDrawMode), appendMode, triggerOnSceneChange,
        startMode, appendTargetId, replaceTargetId, drawMode: effectiveDrawMode, triggerMode, deckThreshold };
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

    let sceneFloor = null, sceneTimer, queuedScene = null, queuedDeck = null;
    function forgetSceneFloor(dropQueued = true) {
        sceneFloor = null;
        clearTimeout(sceneTimer);
        if (dropQueued && queuedScene) {
            queuedScene = null;
            const auto = state();
            queued = auto.enabled && auto.triggerMode !== 'deck' && auto.progress >= auto.interval;
        }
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
        const revision = scene.sceneRevision;
        refreshNarrativeScene(ctx, scene, currentSceneData(ctx, id));
        if (anchor.replacement || scene.sceneRevision === revision || auto.lastTriggeredSceneRevision === scene.sceneRevision) return;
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
            const awaitingWrite = expected != null &&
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

    function observeDeckDepletion(ctx, id, auto) {
        if (!auto.enabled || auto.triggerMode === 'floor' || (task?.deckAnchor && !task.cancelled)) return;
        const { decks, depleted, signature } = inspectAutoDeck(ctx, auto);
        queuedDeck = null;
        if (!depleted || signature === auto.lastTriggeredDeckSignature) return;
        // A new user turn belongs in the signature, but a skipped or unrelated
        // draw alone must not retry an inventory that already failed to refill.
        const last = readDeckSignature(auto.lastTriggeredDeckSignature);
        if (last && deckSignature(last.users, decks) === auto.lastTriggeredDeckSignature) {
            const newer = ctx.chat.filter(item => item?.is_user && !item.is_system).slice(last.users);
            if (!newer.some(item => {
                const draws = collectDrawState([item]);
                return decks.some(deck => draws.get(deck.id)?.drawn.size);
            })) return;
        }
        const message = ctx.chat[id];
        queuedDeck = { ctx, id, message, swipe: message.swipe_id ?? 0, signature };
    }
    function visibleDeckAnchor(anchor, ctx, auto) {
        return sameChat(anchor.ctx) && auto.enabled && auto.triggerMode !== 'floor' &&
            ctx.chat[anchor.id] === anchor.message && (anchor.message.swipe_id ?? 0) === anchor.swipe;
    }
    function currentDeck(anchor, ctx, auto, narrative) {
        if (!visibleDeckAnchor(anchor, ctx, auto)) return false;
        const status = inspectAutoDeck(ctx, auto, narrative);
        return status.depleted && status.signature === anchor.signature;
    }
    function forgetDeck(cancelRunning = true) {
        if (queuedDeck && !queuedScene && !queuedManual) queued = false;
        queuedDeck = null;
        if (cancelRunning && task?.deckAnchor && !task.cancelled) {
            task.cancelled = true;
            service.cancel();
        }
    }
    function cancel(reason) {
        queued = false; queuedManual = false; queuedDeck = null;
        clearWait();
        if (!task || task.cancelled) return;
        task.cancelled = true;
        service.cancel();
        notify('info', reason);
    }

    async function pump() {
        if ((!queued && !queuedDeck) || task || service.busy || (!state().enabled && !queuedManual) || !getContext().chat?.length) return;
        if (mainIsBusy()) { waitForMain(); return; }
        clearWait();
        const manual = queuedManual, sceneAnchor = queuedScene, requested = queued;
        queuedScene = null;
        queued = false; queuedManual = false;
        const ctx = { ...getContext() }, settings = reconcileAutoOracleState(ctx);
        const narrative = narrativeConfig(ctx);
        // Establish the current scene before capturing the job's revision;
        // otherwise the first read of a newly bound path looks like an
        // in-flight scene change and discards a successful generation.
        if (narrative.enabled && narrative.scenePath) refreshNarrativeScene(ctx, narrative, currentSceneData(ctx));
        const deckAnchor = queuedDeck && queuedDeck.signature !== settings.lastTriggeredDeckSignature &&
            currentDeck(queuedDeck, ctx, settings, narrative) ? queuedDeck : null;
        queuedDeck = null;
        if (!requested && !deckAnchor) { onChange(); return; }
        if (sceneAnchor && (!settings.triggerOnSceneChange || !narrative.enabled || sceneAnchor.path !== narrative.scenePath ||
            sceneAnchor.revision !== narrative.sceneRevision || ctx.chat[sceneAnchor.id] !== sceneAnchor.message ||
            (sceneAnchor.message.swipe_id ?? 0) !== sceneAnchor.swipe || sceneAnchor.message.mes !== sceneAnchor.text)) return;
        // Latch an attempt before making the request so a failure cannot spin.
        if (deckAnchor) settings.lastTriggeredDeckSignature = deckAnchor.signature;
        if (!manual) { settings.progress = 0; save(settings); }
        const scene = autoScene(ctx, narrative);
        const target = generationTarget(ctx, narrative, settings, scene);
        if (manual && (manual.scope !== scene.scope || manual.transition !== scene.transition || manual.target !== target ||
            manual.append !== settings.appendMode || manual.replace !== settings.replaceTargetId ||
            manual.appendTargetId !== settings.appendTargetId)) { onChange(); return; }
        const targetRules = JSON.stringify(settings.appendMode ? settings.appendRules : target?.rules);
        const lastId = ctx.chat.length - 1, lastMessage = ctx.chat[lastId], swipe = lastMessage.swipe_id ?? 0;
        const job = { manual, deckAnchor, cancelled: false, sceneRevision: narrative.sceneRevision };
        task = job; onChange();
        try {
            if (!target && (settings.appendMode || settings.replaceTargetId))
                throw new Error('请先绑定当前幕、有效场景或平时组，也可以明确选择一个存在的目标组。');
            const draft = await service.generate('random', { ...ctx.extensionSettings[ORACLE_SETTINGS_KEY], randomDice: settings.diceSides, ruleCount: settings.ruleCount }, settings.prompt, undefined, {
                commandCount: settings.commandCount,
                ...(settings.triggerOnSceneChange && narrative.enabled && narrative.scenePath && narrative.sceneValue != null
                    ? { sceneHint: '当前场景变量（' + narrative.scenePath.slice(0, 200) + '）：' +
                        (typeof narrative.sceneValue === 'string' ? narrative.sceneValue : JSON.stringify(narrative.sceneValue)).slice(0, 400) } : {}),
            }).catch(error => ({ error: error?.message || String(error) }));
            if (job.cancelled || !sameChat(ctx) || ctx.chat[lastId] !== lastMessage || (lastMessage.swipe_id ?? 0) !== swipe || (sceneAnchor &&
                (ctx.chat[sceneAnchor.id] !== sceneAnchor.message || (!deckAnchor && sceneAnchor.text !== sceneAnchor.message.mes) ||
                 (sceneAnchor.message.swipe_id ?? 0) !== sceneAnchor.swipe))) return;
            const store = ctx.extensionSettings[SETTINGS_KEY];
            observeScene();
            const next = reconcileAutoOracleState(ctx);
            const currentNarrative = narrativeConfig(ctx);
            if (currentNarrative.enabled && currentNarrative.scenePath)
                refreshNarrativeScene(ctx, currentNarrative, currentSceneData(ctx));
            if (sceneAnchor && !deckAnchor && (!next.triggerOnSceneChange || currentNarrative.scenePath !== sceneAnchor.path)) return;
            const latestScene = autoScene(ctx, currentNarrative);
            // Later turns can consume more of this batch while the refill runs.
            if (deckAnchor && (!visibleDeckAnchor(deckAnchor, ctx, next) ||
                !managedDeckRules(ctx, next, currentNarrative, latestScene).length)) return;
            if (job.cancelled || scene.scope !== latestScene.scope || scene.transition !== latestScene.transition ||
                narrative.scenePath !== currentNarrative.scenePath ||
                (!deckAnchor && (narrative.sceneGroupId !== currentNarrative.sceneGroupId ||
                    narrative.longGroupId !== currentNarrative.longGroupId || narrative.sceneGroupRevision !== currentNarrative.sceneGroupRevision)) ||
                settings.appendMode !== next.appendMode ||
                (next.appendMode ? settings.appendTargetId !== next.appendTargetId : settings.replaceTargetId !== next.replaceTargetId)) return;
            const latestTarget = generationTarget(ctx, currentNarrative, next, latestScene);
            if (target !== latestTarget || JSON.stringify(next.appendMode ? next.appendRules : latestTarget?.rules) !== targetRules) return;
            if (draft.error) throw new Error(draft.error);
            const generated = validateGeneratedConfig(draft.value, 'random', draft.options).randomGroups[0];
            for (const rule of generated.rules) {
                rule.drawMode = settings.drawMode;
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
                const spread = autoCommandMapping(settings.mapping, rule.drawMode) === 'even';
                commands.forEach((command, i) => {
                    const from = spread ? Math.floor(i * settings.diceSides / settings.commandCount) + 1 : i + 1;
                    const to = spread ? Math.floor((i + 1) * settings.diceSides / settings.commandCount) : from;
                    const metadata = entries[i].metadata;
                    if (metadata?.persistent) throw new Error('自动生成不能创建常驻指令。');
                    if (settings.diceSides === 100) rule.ranges.push({ range: from === to ? String(from) : `${from}-${to}`, command, ...(metadata ? { metadata } : {}) });
                    else for (let point = from; point <= to; point++) { rule.commands[point - 1] = command; rule.commandMetadata[point - 1] = metadata; }
                });
            }
            const visible = drawStatus(store, currentNarrative, latestScene.beat, target, next);
            if (next.appendMode) {
                // One managed tail per chat. Every regeneration replaces only
                // this tail, never the user's original dice or another chat's
                // shared library entries. No group creation in this mode.
                next.appendRules = generated.rules.map(rule => createRule(rule.name, rule));
                next.appendGroupId = target.id;
                next.appendSceneRevision = narrative.enabled && !next.appendTargetId ? job.sceneRevision : null;
                next.appendScope = next.appendTargetId ? null : scene.scope;
                next.useGroup = false;
                job.applied = true;
                const message = `已在“${target.name}”原有指令后更新 ${next.appendRules.length} 套自动骰子（仅当前聊天）。${visible}`;
                next.lastTriggeredDeckSignature = null;
                next.lastResult = { kind: 'success', message, at: Date.now() };
                save(next); onApply(); notify('success', message);
                return;
            }
            let group = target;
            if (group) {
                group.rules = generated.rules.map(rule => createRule(rule.name, rule));
            } else {
                const label = String(ctx.chatId || ctx.name2 || '当前聊天').replace(/\.jsonl$/i, '').slice(0, 60);
                group = createGroup(uniqueGroupName(store, AUTO_GROUP_PREFIX + label), generated);
                store.groups.push(group);
            }
            next.appliedReplacementId = next.replaceTargetId;
            if (!next.replaceTargetId) {
                group.autoGenerated = true;
                next.groupId = next.ownedGroupId = group.id;
            }
            next.dedicatedScope = scene.scope;
            next.useGroup = true;
            job.applied = true;
            const message = `已更新“${group.name}”，共 ${group.rules.length} 套指令。${visible}`;
            next.lastTriggeredDeckSignature = null;
            next.lastResult = { kind: 'success', message, at: Date.now() };
            ctx.saveSettingsDebounced(); save(next);
            onApply(); notify('success', message);
        } catch (error) {
            if (job.cancelled) return;
            const message = job.applied ? `配置已更新，但保存或界面刷新失败：${error.message}`
                : `自动生成失败：${error.message} 原配置已保留，不自动重试。`;
            if (sameChat(ctx)) {
                const next = state();
                if (deckAnchor && !job.applied) next.lastTriggeredDeckSignature = inspectAutoDeck(ctx, next).signature;
                next.lastResult = { kind: 'error', message, at: Date.now() }; save(next);
            }
            notify('error', message);
        } finally {
            if (task === job) task = null;
            onChange();
            // At most one pending update, even when several intervals elapsed while busy.
            if (queued || queuedDeck) queueMicrotask(pump);
        }
    }

    function receive(id, type) {
        const ctx = getContext(), message = ctx.chat?.[id];
        if (SAME_FLOOR.has(type) && type !== 'quiet' && type !== 'impersonate') forgetDeck();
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
        if (replacement) {
            if (replacesFloor) forgetDeck();
            observeScene(); return;
        }
        if (next.triggerMode !== 'deck') {
            next.progress = Math.min(next.interval, next.progress + 1); save(next);
            if (next.progress >= next.interval) { queued = true; queuedManual = false; }
        }
        observeDeckDepletion(ctx, id, next);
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
            if (SAME_FLOOR.has(type)) { forgetSceneFloor(); forgetDeck(); onChange(); }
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
        if (eventTypes[name]) eventSource.on(eventTypes[name], () => {
            forgetSceneFloor();
            if (name !== 'MESSAGE_EDITED') {
                forgetDeck();
                if (task || queuedManual) cancel('对话分支已变化，本次生成已取消。');
            }
            onChange();
        });
    }
    if (eventTypes.MESSAGE_SENT) eventSource.on(eventTypes.MESSAGE_SENT, id => {
        const ctx = getContext(), message = ctx.chat[id];
        forgetSceneFloor(); lastFloor = ctx.chat.length - 1;
        if (!message?.is_user || message.is_system || seen.has(message)) return;
        seen.add(message);
        observeDeckDepletion(ctx, id, state());
        onChange(); void pump();
    });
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
        get pending() { return queued || !!queuedDeck; },
        start(values) {
            if (!getContext().chat?.length) throw new Error('请先打开一个聊天。');
            const parameters = formSettings(values, state());
            const next = reconcileAutoOracleState(getContext());
            Object.assign(next, parameters, { enabled: true, progress: 0 });
            if (next.appendMode) next.useGroup = false;
            save(next); seen = new WeakSet(getContext().chat); lastFloor = getContext().chat.length - 1; queued = next.startMode === 'immediate'; queuedManual = false;
            syncBaseline(getContext());
            onChange(); return pump();
        },
        regenerate() {
            const ctx = getContext();
            if (!ctx.chat?.length) throw new Error('请先打开一个聊天。');
            if (task || queued || queuedDeck) return;
            const next = reconcileAutoOracleState(ctx), narrative = narrativeConfig(ctx);
            if (narrative.enabled && narrative.scenePath) refreshNarrativeScene(ctx, narrative, currentSceneData(ctx));
            const scene = autoScene(ctx, narrative);
            queuedManual = { scope: scene.scope, transition: scene.transition, target: generationTarget(ctx, narrative, next, scene), append: next.appendMode,
                replace: next.replaceTargetId, appendTargetId: next.appendTargetId };
            queued = true; onChange(); return pump();
        },
        stop() {
            forgetSceneFloor();
            const next = reconcileAutoOracleState(getContext()); next.enabled = false; save(next);
            cancel('自动生成已关闭，本次请求已取消，已有配置保留。');
            onChange();
        },
        update(values) {
            const parameters = formSettings(values, state());
            const { interval, triggerMode, triggerOnSceneChange } = parameters;
            const next = reconcileAutoOracleState(getContext());
            if (next.interval !== interval || next.triggerMode !== triggerMode) {
                next.progress = 0; queued = false; queuedManual = false; clearWait();
            }
            if (next.triggerMode !== triggerMode || next.deckThreshold !== parameters.deckThreshold || next.appendMode !== parameters.appendMode)
                forgetDeck(triggerMode === 'floor' || next.appendMode !== parameters.appendMode);
            if (next.triggerOnSceneChange !== triggerOnSceneChange) {
                forgetSceneFloor();
                const ctx = getContext(), scene = narrativeConfig(ctx);
                if (triggerOnSceneChange && scene.enabled && scene.scenePath) refreshNarrativeScene(ctx, scene, currentSceneData(ctx));
            }
            if (next.appendTargetId && !parameters.appendTargetId && !narrativeConfig(getContext()).enabled)
                next.appendGroupId = getContext().extensionSettings[SETTINGS_KEY].activeGroupId;
            Object.assign(next, parameters);
            if (next.appendMode) next.useGroup = false;
            save(next); onChange();
        },
    };
}
