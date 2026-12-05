import { SETTINGS_KEY } from './core.js';
import { isAutoDedicatedGroup, populateGroupSelect } from './oracle-auto-state.js';
import { narrativeConfig } from './narrative.js';
import { inspectAutoDeck } from './oracle-auto.js';

export function mountAutoOracleUI(dialog, getContext, controller, setMasterEnabled, openNarrativeSettings) {
    const $ = selector => dialog.querySelector(selector);
    const toggle = $('#ari-auto-oracle-enabled'), form = $('#ari-auto-oracle-form');
    const startMode = $('#ari-auto-oracle-start-mode');
    const appendTarget = $('#ari-auto-oracle-append-target'), replaceTarget = $('#ari-auto-oracle-replace-target');
    const interval = $('#ari-auto-oracle-interval'), prompt = $('#ari-auto-oracle-prompt');
    const commandCount = $('#ari-auto-oracle-command-count'), ruleCount = $('#ari-auto-oracle-rule-count');
    const diceSides = $('#ari-auto-oracle-dice-sides'), mapping = $('#ari-auto-oracle-mapping');
    const placement = $('#ari-auto-oracle-placement');
    const scene = $('#ari-auto-oracle-scene');
    const triggerMode = $('#ari-auto-oracle-trigger-mode'), drawMode = $('#ari-auto-oracle-draw-mode');
    const threshold = $('#ari-auto-oracle-deck-threshold');
    const result = $('#ari-auto-oracle-result');
    let metadata, groupList, pickingReplacement = false;
    const waitingForTarget = () => placement.value === 'replace' && !replaceTarget.value;
    function fillGroups(ctx, state) {
        const groups = ctx.extensionSettings[SETTINGS_KEY].groups ?? [];
        const replacement = pickingReplacement ? '' : state.replaceTargetId;
        const key = JSON.stringify([groups.map(group => [group.id, group.name, isAutoDedicatedGroup(group, ctx)]), state.appendTargetId, replacement]);
        if (groupList === key) return;
        groupList = key;
        const missingLabel = '原目标已删除，请重新选择';
        populateGroupSelect(appendTarget, groups, { ctx, leading: [['跟随当前幕或场景（普通模式跟随选中组）', '']], selected: state.appendTargetId, missingLabel });
        populateGroupSelect(replaceTarget, groups, { ctx, leading: [['请选择要替换的配置组', '']], selected: replacement, missingLabel });
    }
    function triggerFields() {
        const useDeck = triggerMode.value !== 'floor';
        if (useDeck) drawMode.value = 'deck';
        drawMode.disabled = useDeck;
        const deck = drawMode.value === 'deck';
        mapping.disabled = deck;
        $('#ari-auto-oracle-mapping-choice').hidden = deck;
        $('#ari-auto-oracle-mapping-note').hidden = !deck;
        threshold.disabled = !useDeck;
        $('#ari-auto-oracle-deck-options').hidden = !useDeck;
        interval.disabled = triggerMode.value === 'deck';
        $('#ari-auto-oracle-floor-options').hidden = interval.disabled;
    }
    function fill() {
        pickingReplacement = false;
        const state = controller.state();
        interval.value = state.interval; prompt.value = state.prompt; commandCount.value = state.commandCount; ruleCount.value = state.ruleCount; diceSides.value = state.diceSides; mapping.value = state.mapping === 'even' ? 'even' : 'first'; placement.value = state.appendMode ? 'append' : state.replaceTargetId ? 'replace' : 'dedicated'; scene.checked = state.triggerOnSceneChange;
        startMode.value = state.startMode;
        triggerMode.value = state.triggerMode; drawMode.value = state.drawMode; threshold.value = state.deckThreshold;
        triggerFields();
    }
    function refresh() {
        const ctx = getContext(), state = controller.state();
        if (metadata !== ctx.chatMetadata) {
            metadata = ctx.chatMetadata; groupList = undefined; fill();
        }
        fillGroups(ctx, state);
        const ready = !!ctx.chat?.length;
        toggle.disabled = !ready || (!state.enabled && waitingForTarget());
        toggle.checked = state.enabled;
        $('#ari-auto-oracle-label').textContent = state.enabled ? '当前聊天：自动生成已开启' : '当前聊天：自动生成已关闭';
        form.hidden = !ready;
        const regenerate = $('#ari-auto-oracle-regenerate');
        regenerate.disabled = !ready || controller.busy || controller.pending || waitingForTarget();
        $('#ari-auto-oracle-append-choice').hidden = placement.value !== 'append';
        $('#ari-auto-oracle-replace-choice').hidden = placement.value !== 'replace';
        const notes = {
            dedicated: '每次更新本聊天的专用自动组。',
            append: '只更新组末尾的聊天专属指令。跟随场景时，依次使用当前幕、当前场景或平时组。',
            replace: waitingForTarget() ? '请选择要替换的配置组。选定前仍沿用已保存的位置。' : '选定组的原有骰子将被整组替换，其他引用此组的聊天也会看到更新。',
        };
        $('#ari-auto-oracle-append-note').textContent = notes[placement.value];
        const missing = [];
        if (scene.checked) {
            const narrative = narrativeConfig(ctx);
            if (!narrative.enabled) missing.push('开启剧情增强');
            if (!narrative.scenePath.trim()) missing.push('填写 MVU 场景变量路径');
        }
        const warn = missing.length > 0;
        $('#ari-auto-oracle-scene-warning').hidden = !warn;
        $('#ari-auto-oracle-scene-requirements').textContent = warn ? '要在换场时自动生成，请' + missing.join('并') + '。' : '';
        $('#ari-auto-oracle-hint').textContent = !ready ? '请先打开一个聊天。'
            : '开启后按下方策略调用故事神谕。关闭时也可配置参数或手动生成一次。';
        const parts = [];
        if (state.triggerMode !== 'deck') parts.push(`本轮已累计 ${state.progress}/${state.interval} 层 AI 回复。`);
        if (ready && state.enabled && state.triggerMode !== 'floor') {
            const { decks } = inspectAutoDeck(ctx, state);
            const lowest = decks.reduce((min, deck) => !min || deck.remaining < min.remaining ? deck : min, null);
            parts.push(lowest ? `自动牌库剩余 ${lowest.remaining} / ${lowest.total} 张（≤ ${state.deckThreshold} 张时补货）。`
                : '当前抽取范围内没有启用的自动牌库；可手动生成一次建立牌库。');
        }
        const progress = parts.join(' ');
        $('#ari-auto-oracle-progress').textContent = controller.busy ? `正在自动生成… ${progress}`
            : controller.pending ? `已达到生成条件，等待当前回复或神谕请求完成。${progress}`
                : state.enabled ? progress : '关闭后不会自动调用神谕，已有配置仍保留可用。';
        result.textContent = state.lastResult ? `最近结果：${state.lastResult.message}` : '';
        result.dataset.error = String(state.lastResult?.kind === 'error');
        $('#ari-auto-oracle-master-note').hidden = ctx.extensionSettings[SETTINGS_KEY].enabled;
    }
    const read = () => {
        const count = interval.disabled ? controller.state().interval : Number(interval.value);
        if (!interval.disabled && (!interval.reportValidity() || !Number.isSafeInteger(count) || count < 1)) {
            throw new Error('生成间隔须为大于等于 1 的整数。');
        }
        if (!commandCount.reportValidity() || Number(commandCount.value) > Number(diceSides.value)) throw new Error('指令条数须为 1 到骰子面数的整数。');
        if (!ruleCount.reportValidity()) throw new Error('骰子数量须为 1 到 10 的整数。');
        const deckThreshold = Number(threshold.value);
        if (!threshold.disabled && !threshold.reportValidity()) throw new Error('补货阈值须为 0 到 99 的整数。');
        if (!threshold.disabled && deckThreshold >= Number(commandCount.value)) throw new Error('补货阈值必须小于每骰指令条数。');
        const saved = controller.state();
        // Until a replacement is chosen, unrelated edits keep the last confirmed destination.
        const destination = waitingForTarget() ? { appendMode: saved.appendMode, appendTargetId: saved.appendTargetId, replaceTargetId: saved.replaceTargetId }
            : { appendMode: placement.value === 'append',
                appendTargetId: placement.value === 'append' ? appendTarget.value || null : null,
                replaceTargetId: placement.value === 'replace' ? replaceTarget.value : null };
        return { ...destination, interval: count, prompt: prompt.value, commandCount: Number(commandCount.value), ruleCount: Number(ruleCount.value), diceSides: Number(diceSides.value), mapping: drawMode.value === 'deck' ? 'prefix' : mapping.value, triggerOnSceneChange: scene.checked,
            startMode: startMode.value,
            triggerMode: triggerMode.value, drawMode: drawMode.value, deckThreshold };
    };
    function showError(error) {
        groupList = undefined;
        fill();
        refresh();
        result.textContent = error.message;
        result.dataset.error = 'true';
        result.scrollIntoView({ block: 'nearest' });
    }
    $('#ari-auto-oracle-open-narrative').addEventListener('click', () => openNarrativeSettings?.());
    $('#ari-auto-oracle-enable-master').addEventListener('click', () => {
        setMasterEnabled?.(true);
        refresh();
    });
    toggle.addEventListener('change', () => {
        try {
            if (toggle.checked) void controller.start(read());
            else controller.stop();
            refresh();
        } catch (error) { showError(error); }
    });
    form.addEventListener('submit', event => event.preventDefault());
    const update = event => {
        if (!getContext().chat?.length) return;
        const adjustments = [];
        const field = event?.currentTarget;
        if (field === diceSides && Number(commandCount.value) > Number(diceSides.value)) {
            commandCount.value = diceSides.value;
            adjustments.push(`每骰指令条数已调为 ${commandCount.value} 条`);
        }
        const count = Number(commandCount.value);
        const affectsThreshold = field === commandCount || field === diceSides || field === triggerMode;
        if (!threshold.disabled && affectsThreshold && Number.isSafeInteger(count) && count > 0 && Number(threshold.value) >= count) {
            threshold.value = Math.max(0, count - 1);
            adjustments.push(`补货阈值已调为 ${threshold.value} 张`);
        }
        try {
            controller.update(read());
            refresh();
            if (adjustments.length) {
                result.textContent = adjustments.join('，') + '。';
                result.dataset.error = 'false';
                result.scrollIntoView({ block: 'nearest' });
            }
        } catch (error) { showError(error); }
    };
    placement.addEventListener('change', event => {
        pickingReplacement = placement.value === 'replace';
        if (pickingReplacement) {
            replaceTarget.value = '';
            refresh();
            replaceTarget.focus();
        } else update(event);
    });
    replaceTarget.addEventListener('change', event => {
        pickingReplacement = !replaceTarget.value;
        update(event);
    });
    for (const field of [startMode, appendTarget]) field.addEventListener('change', update);
    scene.addEventListener('change', update);
    triggerMode.addEventListener('change', event => { triggerFields(); update(event); });
    drawMode.addEventListener('change', event => { triggerFields(); update(event); });
    threshold.addEventListener('change', update);
    interval.addEventListener('change', update);
    prompt.addEventListener('input', update);
    commandCount.addEventListener('change', update);
    ruleCount.addEventListener('change', update);
    diceSides.addEventListener('change', update);
    mapping.addEventListener('change', update);
    $('#ari-auto-oracle-regenerate').addEventListener('click', () => {
        try { controller.update(read()); void controller.regenerate(); refresh(); } catch (error) { showError(error); }
    });
    refresh();
    return { refresh };
}
