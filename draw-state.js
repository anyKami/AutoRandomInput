export const SETTINGS_KEY = 'auto_random_input';
const RESET_KEY = 'auto_random_input_draw_resets';
const INHERITED_DRAWS = 'auto_random_input_draw_copies';

export function selectedExtra(message) {
    return message?.swipe_info?.[message.swipe_id ?? 0]?.extra ?? message?.extra;
}

// A reset follows the message and its selected swipe through saves and branches.
// Keep the two actions independent: shuffling never restores a once-only event.
export function resetRuleDraws(chat, ruleId, kind) {
    const message = chat.findLast(item => item && !item.is_system);
    if (!message || !['deck', 'once'].includes(kind)) return false;
    const swipe = String(message.swipe_id ?? 0);
    message.extra ??= {};
    for (const extra of new Set([message.extra, selectedExtra(message)])) {
        const anchors = extra[RESET_KEY] ??= [];
        if (!anchors.some(anchor => anchor.ruleId === ruleId && anchor.swipe === swipe && anchor.kind === kind))
            anchors.push({ ruleId, swipe, kind });
    }
    return true;
}

// Branches own new rules. Link only the historical draws/resets already present
// at the fork, including alternate swipes, without changing the frozen rolls.
export function inheritRuleDraws(chat, copies) {
    for (const message of chat) {
        if (!message || message.is_system) continue;
        const extras = new Set([message.extra, ...(message.swipe_info ?? []).map(swipe => swipe?.extra)]);
        for (const extra of extras) {
            if (!extra) continue;
            const ids = new Set([...(extra[SETTINGS_KEY]?.rolls ?? []), ...(extra[RESET_KEY] ?? [])].map(item => item?.ruleId));
            const inherited = extra[INHERITED_DRAWS] ?? [];
            for (const [from, to] of inherited) if (ids.has(from)) ids.add(to);
            const links = [...copies].filter(([from]) => ids.has(from));
            if (!links.length) continue;
            extra[INHERITED_DRAWS] = [...inherited, ...links];
        }
    }
}

export function collectDrawState(chat, until = chat.length) {
    const byRule = new Map();
    const historyFor = id => {
        if (!byRule.has(id)) byRule.set(id, { drawn: new Set(), once: new Set() });
        return byRule.get(id);
    };
    for (const message of chat.slice(0, until)) {
        if (!message || message.is_system) continue;
        const extra = selectedExtra(message);
        const targets = id => {
            const ids = new Set([id]);
            for (const [from, to] of extra?.[INHERITED_DRAWS] ?? []) if (ids.has(from)) ids.add(to);
            return ids;
        };
        const record = message.is_user && extra?.[SETTINGS_KEY];
        for (const roll of record?.rolls ?? []) {
            if (!roll?.ruleId || !roll.slotKey) continue;
            const consumed = record.narrative
                ? record.narrative.injected !== false && (roll.reason === 'selected' || roll.reason === 'persistent')
                : !roll.skipped && !roll.error;
            if (!consumed) continue;
            for (const id of targets(roll.ruleId)) {
                const history = historyFor(id);
                if (roll.drawMode === 'deck') {
                    if (roll.deckReshuffled) history.drawn.clear();
                    history.drawn.add(roll.slotKey);
                }
                if (roll.onceTriggered) history.once.add(roll.slotKey);
            }
        }
        // Apply controls after this message's draws, before the following turn.
        for (const anchor of extra?.[RESET_KEY] ?? []) {
            if (anchor.swipe !== String(message.swipe_id ?? 0)) continue;
            for (const id of targets(anchor.ruleId)) {
                const history = historyFor(id);
                if (anchor.kind === 'deck') history.drawn.clear();
                if (anchor.kind === 'once') history.once.clear();
            }
        }
    }
    return byRule;
}
