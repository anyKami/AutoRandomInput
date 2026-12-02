import assert from 'node:assert/strict';
import test from 'node:test';
import { SETTINGS_KEY, activeGroup, createRule, createRollRecord, deckStatus, normalizeSettings, processMessage } from '../core.js';
import { collectDrawState, resetRuleDraws } from '../draw-state.js';
import { foldNarrative, normalizeNarrativeConfig, prepareNarrativeTurn } from '../narrative.js';
import { importConfigBundle, parseConfigFile, serializeConfigFile } from '../config-transfer.js';

const user = () => ({ is_user: true, mes: '继续探索。', extra: {} });
function fixture(source) {
    const settings = normalizeSettings({ enabled: true });
    const group = activeGroup(settings);
    const rule = createRule('冒险事件', source);
    group.rules = [rule];
    const chat = [];
    const send = (random = () => 0) => {
        const id = chat.push(user()) - 1;
        return processMessage(chat, id, settings, random).record.rolls[0];
    };
    return { settings, group, rule, chat, send };
}

test('a deck excludes blank/hidden slots, exhausts a cycle, then starts a new cycle', () => {
    const { chat, rule, send } = fixture({ drawMode: 'deck', diceSides: 3, commands: ['相逢', '', '重聚', '隐藏'] });
    const rolls = [send(), send(), send(), send()];
    assert.deepEqual(rolls.map(roll => roll.slotKey), ['slot:0', 'slot:2', 'slot:0', 'slot:2']);
    assert.deepEqual(rolls.map(roll => roll.deckReshuffled), [false, false, true, false]);
    assert.ok(rolls.every(roll => roll.drawMode === 'deck' && !roll.onceTriggered));
    assert.deepEqual(deckStatus(rule, collectDrawState(chat).get(rule.id)), { total: 2, available: 2, remaining: 0 });
});

test('d100 deck selects each surviving point uniformly and keeps range identity through reordering', () => {
    const { settings, rule, send } = fixture({ drawMode: 'deck', diceSides: 100, ranges: [
        { range: '50', command: '罕见' }, { range: '91 – 99', command: '常见' }, { range: '1-49', command: '' },
    ] });
    const rolls = Array.from({ length: 10 }, (_, index) => createRollRecord(settings, () => (index + 0.5) / 10).rolls[0]);
    assert.deepEqual(rolls.map(roll => roll.result), [50, 91, 92, 93, 94, 95, 96, 97, 98, 99]);
    assert.equal(rolls[0].slotKey, 'range:50');
    assert.equal(rolls.filter(roll => roll.slotKey === 'range:91-99').length, 9);
    assert.equal(send().slotKey, 'range:50');
    rule.ranges.reverse();
    assert.equal(send().slotKey, 'range:91-99');
});

test('dice once-only skips without rerolling, repeated deck cycles omit the spent card', () => {
    const { rule, send } = fixture({ diceSides: 2, commands: ['特殊事件', '平常事件'], commandMetadata: [{ once: true }] });
    assert.equal(send().onceTriggered, true);
    let calls = 0;
    const blocked = send(() => { calls++; return 0; });
    assert.equal(calls, 1);
    assert.equal(blocked.reason, 'once_used');
    assert.equal(blocked.result, 1);
    assert.equal(blocked.skipped, true);
    assert.equal(blocked.onceTriggered, false);
    assert.equal(send(() => 0.9).result, 2);
    rule.drawMode = 'deck';
    assert.equal(send().slotKey, 'slot:1');
    assert.equal(send().deckReshuffled, true);
    rule.commands[1] = '';
    const exhausted = send(() => assert.fail('empty pools require no random sample'));
    assert.equal(exhausted.reason, 'deck_exhausted');
    assert.equal(exhausted.result, null);
});

test('draw/once state follows visible users and their selected swipe after reload, truncation, or replacement', () => {
    const { settings, chat, rule, send } = fixture({ drawMode: 'deck', diceSides: 2,
        commands: ['秘密', '日常'], commandMetadata: [{ once: true }] });
    send(); send();
    const from = visible => createRollRecord(settings, () => 0, collectDrawState(visible)).rolls[0];
    assert.equal(from(JSON.parse(JSON.stringify(chat))).deckReshuffled, true);
    assert.equal(from(chat.slice(0, 1)).deckReshuffled, false);
    assert.equal(from(chat.slice(1)).onceTriggered, true);
    const original = chat[0].extra;
    chat[0].swipe_info = [{ extra: original }, { extra: {} }];
    chat[0].swipe_id = 1;
    assert.equal(from(chat).slotKey, 'slot:0');
    chat[0].swipe_id = 0;
    assert.equal(from(chat).slotKey, 'slot:1');
    assert.equal(collectDrawState(chat, 1).get(rule.id).drawn.size, 1);
});

test('manual resets are separate, apply after the anchored message, and follow its selected swipe', () => {
    const { settings, chat, send } = fixture({ drawMode: 'deck', diceSides: 3,
        commands: ['秘密', '白天', '傍晚'], commandMetadata: [{ once: true }] });
    const { ruleId } = send();
    send();
    const reply = { swipe_id: 0, swipe_info: [{ extra: {} }, { extra: {} }], extra: {} };
    chat.push(reply);
    const next = () => createRollRecord(settings, () => 0, collectDrawState(chat)).rolls[0];
    assert.equal(next().slotKey, 'slot:2');
    resetRuleDraws(chat, ruleId, 'deck');
    assert.equal(next().slotKey, 'slot:1');
    reply.swipe_id = 1;
    assert.equal(next().slotKey, 'slot:2');
    resetRuleDraws(chat, ruleId, 'once');
    assert.equal(next().slotKey, 'slot:2', 'restoring once entries preserves the current deck cycle');
    reply.swipe_id = 0;
    assert.equal(next().slotKey, 'slot:1');
    resetRuleDraws(chat, ruleId, 'once');
    assert.equal(next().onceTriggered, true);
    chat.pop();
    assert.equal(next().slotKey, 'slot:2');
});

test('narrative conditions, budget, cooldown, and suppressed sends do not consume deck or once-only progress', () => {
    const { chat, group, rule, settings } = fixture({ drawMode: 'deck', diceSides: 1, commands: ['蓝签'], commandMetadata: [{
        once: true, topic: 'clue', conditions: [{ type: 'label', value: '码头' }],
    }] });
    const config = normalizeNarrativeConfig({ enabled: true, longGroupId: group.id });
    const attempt = (cooldowns = {}, injected = true) => {
        const record = prepareNarrativeTurn(settings, config, { ...foldNarrative(chat), cooldowns }, () => 0);
        record.narrative.injected = injected;
        chat.push({ ...user(), extra: { [SETTINGS_KEY]: record } });
        return record.rolls[0];
    };
    assert.equal(attempt().reason, 'conditions');
    config.labels = ['码头'];
    config.eventBudget = 0;
    assert.equal(attempt().reason, 'budget');
    config.eventBudget = 1;
    assert.equal(attempt({ clue: 1 }).reason, 'cooldown');
    assert.equal(attempt({}, false).reason, 'selected');
    assert.equal(collectDrawState(chat).size, 0);
    rule.commandMetadata[0].persistent = true;
    const hit = attempt();
    assert.equal(hit.reason, 'persistent');
    assert.equal(hit.onceTriggered, true);
    assert.equal(attempt().reason, 'deck_exhausted');
    assert.equal(collectDrawState(chat).get(rule.id).once.size, 1);
});

test('a rejected tentative reshuffle leaves the completed cycle intact until a card is injected', () => {
    const { chat, group, settings, send } = fixture({ drawMode: 'deck', diceSides: 1, commands: ['回声'] });
    send();
    const config = normalizeNarrativeConfig({ enabled: true, longGroupId: group.id, eventBudget: 0 });
    const blocked = prepareNarrativeTurn(settings, config, foldNarrative(chat), () => 0);
    assert.equal(blocked.rolls[0].reason, 'budget');
    assert.equal(blocked.rolls[0].deckReshuffled, false);
    chat.push({ ...user(), extra: { [SETTINGS_KEY]: blocked } });
    config.eventBudget = 1;
    assert.equal(prepareNarrativeTurn(settings, config, foldNarrative(chat), () => 0).rolls[0].deckReshuffled, true);
});

test('sharing validates draw definitions, preserves both kinds of once-only metadata and strips runtime state', () => {
    const { group, rule } = fixture({ drawMode: 'deck', diceSides: 100, commands: ['旧位置'],
        commandMetadata: [{ once: true }], ranges: [{ range: '20', command: '远方来信', metadata: { once: true } }] });
    rule.drawn = ['range:20']; rule.onceTriggered = true; rule.drawSnapshot = { fullBlock: '私密历史' };
    const json = serializeConfigFile([group]);
    assert.doesNotMatch(json, /onceTriggered|drawn|drawSnapshot|私密历史/);
    const bundle = parseConfigFile(json);
    const imported = importConfigBundle(bundle, normalizeSettings(), { groups: [] }).randomGroups[0].rules[0];
    assert.equal(imported.drawMode, 'deck');
    assert.equal(imported.commandMetadata[0].once, true);
    assert.equal(imported.ranges[0].metadata.once, true);
    rule.drawMode = 'unsupported';
    assert.throws(() => serializeConfigFile([group]), /drawMode/);
    delete rule.drawMode;
    rule.ranges[0].metadata.once = 'true';
    assert.throws(() => serializeConfigFile([group]), /once/);
    delete rule.ranges[0].metadata.once;
    const legacy = JSON.parse(serializeConfigFile([group]));
    legacy.formatVersion = 1;
    delete legacy.randomGroups[0].rules[0].drawMode;
    delete legacy.randomGroups[0].rules[0].ranges[0].metadata.once;
    const old = parseConfigFile(JSON.stringify(legacy)).randomGroups[0].rules[0];
    assert.equal(old.drawMode, 'dice');
    assert.equal(old.ranges[0].metadata.once, false);
});
