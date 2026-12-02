import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DICE_SIDES, SETTINGS_KEY } from '../core.js';
import { AUTO_ORACLE_KEY, autoOracleState } from '../oracle-auto-state.js';
import { mountAutoOracleUI } from '../oracle-auto-ui.js';

function fixture({ chat = [{}] } = {}) {
    globalThis.Option ??= class { constructor(text, value) { Object.assign(this, { text, value }); } };
    class Element extends EventTarget {
        replaceChildren(...options) { this.options = options; }
        _value = ''; checked = false; hidden = false; disabled = false; dataset = {};
        get value() { return this._value; }
        set value(value) { this._value = String(value); }
        textContent = ''; open = false;
        focus() {}
        showModal() { this.open = true; }
        close() { this.open = false; }
        reportValidity() {
            const value = Number(this.value);
            return this.value !== '' && Number.isSafeInteger(value) && value >= this.min && value <= this.max;
        }
        min = 1; max = Infinity;
    }
    const nodes = new Map();
    const node = id => { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); };
    node('rule-count').max = 10;
    node('command-count').max = 100;
    node('deck-threshold').min = 0; node('deck-threshold').max = 99;
    const dialog = new Element(); dialog.querySelector = id => node(id.replace('#ari-auto-oracle-', ''));
    const ctx = { chat, chatMetadata: {}, extensionSettings: { [SETTINGS_KEY]: { enabled: true, activeGroupId: 'manual', groups: [{ id: 'manual', name: '手写组', rules: [] }] } } };
    const calls = [];
    let ui;
    const controller = {
        state: () => autoOracleState(ctx), busy: false, pending: false,
        start(values) {
            calls.push(['start', values]);
            ctx.chatMetadata[AUTO_ORACLE_KEY] = { ...controller.state(), ...values, enabled: true };
            ui.refresh();
        },
        stop() {
            calls.push(['stop']); ctx.chatMetadata[AUTO_ORACLE_KEY].enabled = false; ui.refresh();
        },
        update(values) {
            calls.push(['update', values]); ctx.chatMetadata[AUTO_ORACLE_KEY] = { ...controller.state(), ...values }; ui.refresh();
        },
        regenerate() { calls.push(['regenerate']); },
    };
    ui = mountAutoOracleUI(dialog, () => ctx, controller);
    const fire = (id, type) => node(id).dispatchEvent(new Event(type, { cancelable: true }));
    const enable = () => { node('enabled').checked = true; fire('enabled', 'change'); };
    return { node, fire, enable, ctx, calls, controller, dialog, ui };
}

test('automatic form exposes the supported dice, mapping choices and numeric bounds', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const dice = html.match(/id="ari-auto-oracle-dice-sides">([^<]*(?:<option[^>]*>[^<]*<\/option>)*)<\/select>/)[1];
    assert.deepEqual([...dice.matchAll(/<option value="(\d+)"/g)].map(match => Number(match[1])), DICE_SIDES);
    assert.match(dice, /value="20" selected/);
    assert.match(html, /id="ari-auto-oracle-interval"[^>]*min="1"[^>]*step="1"[^>]*required[^>]*value="1"/);
    assert.match(html, /id="ari-auto-oracle-command-count"[^>]*min="1"[^>]*max="100"[^>]*value="10"/);
    assert.match(html, /id="ari-auto-oracle-rule-count"[^>]*min="1"[^>]*max="10"[^>]*value="3"/);
    assert.match(html, /id="ari-auto-oracle-mapping">\s*<option value="first"[^>]*>[^<]*<\/option>\s*<option value="even"/);
});

test('the form is available while off and disables generation when there is no chat', () => {
    const h = fixture();
    assert.equal(h.node('form').hidden, false);
    assert.equal(h.node('enabled').checked, false);
    assert.equal(h.node('regenerate').disabled, false);
    const empty = fixture({ chat: [] });
    assert.equal(empty.node('form').hidden, true);
    assert.equal(empty.node('enabled').disabled, true);
    assert.equal(empty.node('regenerate').disabled, true);
    assert.deepEqual(empty.calls, []);
});

test('one enable action starts using the saved choice, including after disabling and opening the form again', () => {
    const h = fixture();
    h.node('prompt').value = '围绕刚才的争执'; h.fire('prompt', 'input');
    h.node('start-mode').value = 'wait'; h.fire('start-mode', 'change');
    assert.deepEqual(h.calls.map(([name]) => name), ['update', 'update']);
    h.enable();
    assert.equal(h.node('enabled').checked, true);
    assert.equal(h.calls.at(-1)[0], 'start');
    assert.equal(h.calls.at(-1)[1].startMode, 'wait');
    h.node('enabled').checked = false; h.fire('enabled', 'change');
    h.dialog.dispatchEvent(new Event('close')); h.ui.refresh(); h.enable();
    assert.deepEqual(h.calls.map(([name]) => name), ['update', 'update', 'start', 'stop', 'start']);
    assert.equal(h.calls.at(-1)[1].prompt, '围绕刚才的争执');
    h.ctx.chatMetadata = {}; h.ui.refresh();
    assert.equal(h.node('start-mode').value, 'immediate');
    assert.equal(h.node('prompt').value, '');
    assert.equal(h.node('enabled').checked, false);
});

test('invalid interval, count, rules and deck threshold prevent starting or invoking a one-off', () => {
    const h = fixture();
    h.node('interval').value = '0'; h.enable();
    assert.match(h.node('result').textContent, /间隔/);
    h.node('interval').value = '1'; h.node('dice-sides').value = '6'; h.fire('regenerate', 'click');
    assert.match(h.node('result').textContent, /骰子面数/);
    h.node('command-count').value = '4'; h.node('rule-count').value = '11'; h.enable();
    assert.match(h.node('result').textContent, /骰子数量/);
    h.node('rule-count').value = '2'; h.node('deck-threshold').value = '4';
    h.node('trigger-mode').value = 'deck'; h.fire('trigger-mode', 'change'); h.enable();
    assert.match(h.node('result').textContent, /阈值/);
    assert.equal(h.node('draw-mode').value, 'deck');
    assert.equal(h.node('deck-options').hidden, false);
    assert.equal(h.node('floor-options').hidden, true);
    assert.equal(h.node('draw-mode').disabled, true);
    assert.deepEqual(h.calls, []);
    h.node('deck-threshold').value = '0'; h.fire('regenerate', 'click');
    assert.deepEqual(h.calls.map(([name]) => name), ['update', 'regenerate']);
    assert.equal(h.calls[0][1].drawMode, 'deck');
    assert.equal(h.node('enabled').checked, false);
    h.controller.pending = true; h.ui.refresh(); assert.equal(h.node('regenerate').disabled, true);
});

test('replacement and append destinations are explicit, chat-local form choices', () => {
    const h = fixture();
    assert.equal(h.node('replace-target').value, '');
    h.node('replace-target').value = 'manual'; h.fire('replace-target', 'change');
    assert.match(h.node('append-note').textContent, /其他引用此组/);
    assert.equal(h.calls.at(-1)[1].replaceTargetId, 'manual');
    h.node('append').checked = true; h.fire('append', 'change');
    assert.equal(h.node('append-choice').hidden, false);
    assert.equal(h.node('replace-choice').hidden, true);
    h.node('append-target').value = 'manual'; h.fire('append-target', 'change');
    assert.equal(h.calls.at(-1)[1].appendTargetId, 'manual');
    h.ctx.chatMetadata = {}; h.ui.refresh();
    assert.equal(h.node('replace-target').value, '');
    assert.equal(h.node('append-target').value, '');
});
