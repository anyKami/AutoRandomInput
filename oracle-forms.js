import { ORACLE_FIELDS, ORACLE_SETTINGS_KEY, normalizeOracleSettings } from './oracle-config.js';

export function mountOracleFields(container, prefix, fields = ORACLE_FIELDS, advancedContainer = container) {
    const controls = [];
    const inputs = new Map();
    for (const field of fields) {
        const label = document.createElement('label'); label.className = 'ari-oracle-field';
        const span = document.createElement('span'); span.textContent = field.label;
        const input = document.createElement(field.options ? 'select' : 'input');
        input.id = `${prefix}-${field.key}`; input.dataset.field = field.key;
        if (field.options) input.replaceChildren(...field.options.map(([value, name]) => new Option(name, value)));
        else {
            input.type = field.type;
            if (field.type === 'number') { input.min = field.min; input.max = field.max; input.step = '1'; input.required = true; }
        }
        label.append(span, input); (field.advanced ? advancedContainer : container).append(label);
        controls.push({ field, label, input });
        inputs.set(field.key, input);
    }
    function dependencies() {
        const disabled = {
            transcriptCount: !inputs.get('includeTranscript')?.checked,
            transcriptLimit: !inputs.get('includeTranscript')?.checked,
            worldInfoLimit: inputs.get('worldInfo')?.value === 'off',
            cardLimit: !inputs.get('includeCard')?.checked,
            pointLimit: inputs.get('budgetMode')?.value !== 'custom',
        };
        for (const { field, label, input } of controls) {
            input.disabled = disabled[field.key] === true;
            label.dataset.disabled = String(input.disabled);
        }
    }
    for (const key of ['includeTranscript', 'worldInfo', 'includeCard', 'budgetMode']) {
        const input = inputs.get(key);
        input?.addEventListener('input', dependencies);
        input?.addEventListener('change', dependencies);
    }
    return {
        showTarget(target) {
            for (const { field, label } of controls) {
                label.hidden = !!field.constraint && target !== 'both' && target !== field.constraint;
            }
        },
        fill(value) {
            const values = normalizeOracleSettings(value);
            for (const { field: f, input: node } of controls) {
                if (f.type === 'checkbox') node.checked = values[f.key]; else node.value = String(values[f.key]);
            }
            dependencies();
        },
        read() {
            const values = {};
            for (const { field: f, label, input: node } of controls) {
                if (label.hidden || node.disabled) continue;
                if (!node.checkValidity()) throw new Error(`请修正“${f.label}”。`);
                values[f.key] = f.type === 'checkbox' ? node.checked : f.options
                    ? f.options.find(([key]) => String(key) === node.value)?.[0] : Number(node.value);
                if (values[f.key] === undefined) throw new Error(`请选择“${f.label}”。`);
            }
            return values;
        },
    };
}

export function mountOracleSettings(dialog, getContext, service) {
    const $ = selector => dialog.querySelector(selector);
    const fields = mountOracleFields($('#ari-oracle-basic-fields'), 'ari-default', ORACLE_FIELDS, $('#ari-oracle-advanced-fields'));
    const status = $('#ari-oracle-settings-status');
    const refresh = () => {
        const caps = service.capabilities();
        $('#ari-oracle-connection').textContent = caps.ready ? `神谕接口可用 · ${caps.connection || '模型连接由神谕管理'}`
            : `神谕尚未就绪或缺少接口：${caps.missing.join('、')}。手工配置仍可使用。`;
    };
    const load = () => fields.fill(getContext().extensionSettings[ORACLE_SETTINGS_KEY]);
    const saveFields = () => {
        try {
            const settings = getContext().extensionSettings;
            settings[ORACLE_SETTINGS_KEY] = normalizeOracleSettings({ ...normalizeOracleSettings(settings[ORACLE_SETTINGS_KEY]), ...fields.read() });
            getContext().saveSettingsDebounced(); status.textContent = '生成默认设置已保存。'; status.dataset.error = 'false';
        } catch (error) { status.textContent = error.message; status.dataset.error = 'true'; }
    };
    $('#ari-oracle-settings').addEventListener('input', saveFields);
    $('#ari-oracle-settings').addEventListener('change', saveFields);
    $('#ari-oracle-reset').addEventListener('click', () => {
        getContext().extensionSettings[ORACLE_SETTINGS_KEY] = normalizeOracleSettings();
        getContext().saveSettingsDebounced(); load(); status.dataset.error = 'false'; status.textContent = '已恢复神谕生成默认设置，配置组和聊天技能表保留。';
    });
    $('#ari-oracle-probe').addEventListener('click', refresh);
    document.addEventListener('story-oracle-ready', refresh);
    load(); refresh();
    return { refresh };
}
