import { SETTINGS_KEY, createGroup, uniqueGroupName } from './core.js';
import { narrativeConfig, saveNarrativeConfig } from './narrative.js';
import { inheritRuleDraws } from './draw-state.js';
import { foldArcState } from './story-arc.js';

export const AUTO_ORACLE_KEY = 'auto_random_input_auto_oracle';

export function deckSignature(users, decks) {
    const counts = decks.map(({ id, remaining, available }) => ({ id, remaining, available }));
    counts.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    return JSON.stringify({ users, decks: counts });
}

export function readDeckSignature(value) {
    try {
        const result = JSON.parse(value);
        if (Number.isSafeInteger(result?.users) && result.users >= 0 && Array.isArray(result.decks) &&
            result.decks.every(deck => typeof deck?.id === 'string')) return result;
    } catch { /* Unknown saved signature: start observing the current inventory. */ }
    return null;
}

export function normalizeAutoOracle(value = {}) {
    const triggerMode = ['deck', 'both'].includes(value?.triggerMode) ? value.triggerMode : 'floor';
    const commandCount = Number.isSafeInteger(value?.commandCount) && value.commandCount >= 1 && value.commandCount <= 100 ? value.commandCount : 10;
    const threshold = value?.deckThreshold;
    return {
        enabled: value?.enabled === true,
        startMode: value?.startMode === 'wait' ? 'wait' : 'immediate',
        triggerMode,
        drawMode: triggerMode !== 'floor' || value?.drawMode === 'deck' ? 'deck' : 'dice',
        deckThreshold: Number.isSafeInteger(threshold) && threshold >= 0 && threshold <= 99 &&
            (triggerMode === 'floor' || threshold < commandCount) ? threshold : 0,
        lastTriggeredDeckSignature: typeof value?.lastTriggeredDeckSignature === 'string' ? value.lastTriggeredDeckSignature : null,
        triggerOnSceneChange: value?.triggerOnSceneChange === true,
        lastTriggeredSceneRevision: typeof value?.lastTriggeredSceneRevision === 'string' ? value.lastTriggeredSceneRevision : null,
        interval: Number.isSafeInteger(value?.interval) && value.interval > 0 ? value.interval : 1,
        commandCount,
        diceSides: [1,2,3,4,5,6,7,8,9,10,20,100].includes(value?.diceSides) ? value.diceSides : 20,
        mapping: value?.mapping === 'even' ? 'even' : 'first',
        ruleCount: Number.isSafeInteger(value?.ruleCount) && value.ruleCount >= 1 && value.ruleCount <= 10 ? value.ruleCount : 3,
        prompt: typeof value?.prompt === 'string' ? value.prompt : '',
        progress: Number.isSafeInteger(value?.progress) && value.progress >= 0 ? value.progress : 0,
        groupId: typeof value?.groupId === 'string' ? value.groupId : null,
        ownerKey: typeof value?.ownerKey === 'string' ? value.ownerKey : null,
        ownedGroupId: typeof value?.ownedGroupId === 'string' ? value.ownedGroupId : null,
        replaceTargetId: typeof value?.replaceTargetId === 'string' ? value.replaceTargetId : null,
        appliedReplacementId: typeof value?.appliedReplacementId === 'string' ? value.appliedReplacementId : null,
        dedicatedScope: typeof value?.dedicatedScope === 'string' ? value.dedicatedScope : null,
        useGroup: value?.useGroup === true,
        // Chat-local overlay: never writes generated dice into the global group library.
        appendMode: value?.appendMode === true,
        appendTargetId: typeof value?.appendTargetId === 'string' ? value.appendTargetId : null,
        appendScope: typeof value?.appendScope === 'string' ? value.appendScope : null,
        appendSceneRevision: typeof value?.appendSceneRevision === 'string' ? value.appendSceneRevision : null,
        appendGroupId: typeof value?.appendGroupId === 'string' ? value.appendGroupId : null,
        appendRules: Array.isArray(value?.appendRules) ? value.appendRules.filter(rule =>
            rule && typeof rule.id === 'string' && Array.isArray(rule.commands) && Array.isArray(rule.ranges)) : [],
        lastResult: value?.lastResult ?? null,
    };
}

export const autoOracleState = ctx => normalizeAutoOracle(ctx.chatMetadata?.[AUTO_ORACLE_KEY]);

// SillyTavern keeps integrity across renames and gives branches a new value.
// Older hosts without it fall back to the chat identity, ignoring the current
// speaking character in group chats.
export function autoOracleOwner(ctx) {
    const integrity = ctx.chatMetadata?.integrity;
    if (typeof integrity === 'string' && integrity) return JSON.stringify(['integrity', integrity]);
    const owner = ctx.groupId != null ? ['group', ctx.groupId]
        : ['character', ctx.characters?.[ctx.characterId]?.avatar ?? ctx.characterId];
    return JSON.stringify(['chat', owner, ctx.chatId]);
}

export function saveAutoOracleState(ctx, state) {
    ctx.chatMetadata[AUTO_ORACLE_KEY] = state;
    if (ctx.saveMetadataDebounced) ctx.saveMetadataDebounced();
    else if (ctx.saveMetadata) void ctx.saveMetadata();
}

// Branch metadata copies the group's ID, but the group library is global. Make
// an independent copy before the branch can edit, send or update that group.
// Legacy state has no reliable owner: copy once rather than claim a possibly
// shared group. Keep the original group and all saved options/progress intact.
export function reconcileAutoOracleState(ctx) {
    const state = autoOracleState(ctx), ownerKey = autoOracleOwner(ctx);
    const saved = ctx.chatMetadata?.[AUTO_ORACLE_KEY];
    if (!saved) return { ...state, ownerKey };
    const narrative = narrativeConfig(ctx);
    const fork = state.ownerKey !== ownerKey;
    // Older versions could have used a handwritten scene as the automatic
    // group. Preserve that source until a copy is available to write to.
    const ambiguous = state.groupId && state.groupId !== state.ownedGroupId;
    if (!fork && !ambiguous) return state;
    const settings = ctx.extensionSettings[SETTINGS_KEY];
    const previous = settings.groups.find(group => group.id === state.groupId);
    if (fork) {
        state.replaceTargetId = null;
        if (state.appliedReplacementId) state.useGroup = false;
        state.appliedReplacementId = null;
    }
    const legacyScene = ambiguous && narrative.sceneGroupId === previous?.id;
    if (previous && !legacyScene && !(fork && state.appendMode)) {
        const copy = createGroup(uniqueGroupName(settings, previous.name), previous);
        const decks = new Map(previous.rules.flatMap((rule, i) =>
            rule.drawMode === 'deck' ? [[rule.id, copy.rules[i].id]] : []));
        settings.groups.push(copy);
        state.groupId = state.ownedGroupId = copy.id;
        if (narrative.sceneGroupId === previous.id && !ambiguous && narrative.longGroupId !== previous.id) {
            narrative.sceneGroupId = copy.id;
            saveNarrativeConfig(ctx, narrative);
        }
        if (decks.size) {
            inheritRuleDraws(ctx.chat ?? [], decks);
            const last = readDeckSignature(state.lastTriggeredDeckSignature);
            if (last) state.lastTriggeredDeckSignature = deckSignature(last.users,
                last.decks.map(deck => ({ ...deck, id: decks.get(deck.id) ?? deck.id })));
        }
        ctx.saveSettingsDebounced();
    } else {
        state.groupId = state.ownedGroupId = null;
        if (!state.appliedReplacementId) state.useGroup = false;
    }
    state.ownerKey = ownerKey;
    saveAutoOracleState(ctx, state);
    return state;
}

export function autoScene(ctx, config, until = ctx.chat?.length ?? 0) {
    const arc = config.enabled && config.arcEnabled && config.arc;
    const state = arc ? foldArcState(ctx.chat ?? [], until, arc, { startIndex: config.arcStartIndex, completions: [] }) : null;
    const beat = state?.beat;
    const scope = config.enabled ? JSON.stringify([config.sceneRevision, arc?.id ?? null, beat?.id ?? null, beat?.sceneGroupId ?? null]) : null;
    const last = state?.events.at(-1);
    const transition = last ? JSON.stringify([state.events.length, last.index, last.prefix, last.beatId ?? last.beatIndex]) : null;
    return { beat, scope, transition };
}

// A chat's automatic selection does not replace the shared manual selection.
// The returned settings are a read-only view; edit the original store instead.
export function effectiveRandomSettings(ctx, until) {
    const state = autoOracleState(ctx);
    if (state.ownerKey !== autoOracleOwner(ctx)) return ctx.extensionSettings[SETTINGS_KEY];
    const narrative = narrativeConfig(ctx);
    return composeAutoSettings(ctx, state, narrative, autoScene(ctx, narrative, until));
}

export function composeAutoSettings(ctx, state, narrative, scene) {
    const settings = ctx.extensionSettings[SETTINGS_KEY];
    if (state.ownerKey !== autoOracleOwner(ctx)) return settings;
    if (!state.appendMode) {
        const id = state.appliedReplacementId ?? state.groupId;
        if (!settings.groups.some(group => group.id === id)) return settings;
        if (narrative.enabled && !state.replaceTargetId) {
            // Older random-tab selections could clear useGroup on an owned narrative deck.
            const owned = state.useGroup || state.ownedGroupId === id;
            return owned && !state.appliedReplacementId && (!state.dedicatedScope || state.dedicatedScope === scene.scope)
                ? { ...settings, autoNarrativeGroupId: id } : settings;
        }
        return state.useGroup ? { ...settings, activeGroupId: id } : settings;
    }
    if (!state.appendRules.length || !settings.groups.some(group => group.id === state.appendGroupId)) return settings;
    if (narrative.enabled && ((state.appendScope && state.appendScope !== scene.scope) ||
        (state.appendSceneRevision && state.appendSceneRevision !== narrative.sceneRevision))) return settings;
    // Compose a read-only group LIST with original rule references plus chat-local
    // auto rules. Callers can edit rule objects but must persist overlay edits
    // to chat metadata, not mutate this composite array.
    return { ...settings, groups: settings.groups.map(group => group.id === state.appendGroupId
        ? { ...group, rules: [...group.rules, ...state.appendRules] } : group) };
}

export const isAutoAppendedRule = (ctx, id) => {
    const state = autoOracleState(ctx);
    return state.appendMode && state.ownerKey === autoOracleOwner(ctx) &&
        state.appendRules.some(rule => rule.id === id);
};

export function selectRandomGroup(ctx, id, { keepAppendTarget = false } = {}) {
    const state = reconcileAutoOracleState(ctx);
    const narrative = narrativeConfig(ctx);
    if (narrative.enabled && !state.appendMode && !state.replaceTargetId) {
        ctx.extensionSettings[SETTINGS_KEY].activeGroupId = id;
        return;
    }
    if (ctx.chatMetadata?.[AUTO_ORACLE_KEY]) {
        if (state.appendMode) {
            state.useGroup = false;
            // In narrative mode, layer bindings (not the random-tab selection)
            // determine where the chat-local overlay is injected.
            if (!keepAppendTarget && !state.appendTargetId && !narrative.enabled) state.appendGroupId = id;
        } else state.useGroup = id === (state.appliedReplacementId ?? state.groupId);
        saveAutoOracleState(ctx, state);
    }
    if (!state.useGroup) ctx.extensionSettings[SETTINGS_KEY].activeGroupId = id;
}
