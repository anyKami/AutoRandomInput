import { populateGroupSelect } from './oracle-auto-state.js';
import { newSkillId } from './skills.js';

const topics = {daily:'日常',relationship:'关系',clue:'线索',opportunity:'机会',obstacle:'阻碍',conflict:'冲突',callback:'回访',atmosphere:'氛围'};
const element = (tag, text) => { const node = document.createElement(tag); if (text != null) node.textContent = text; return node; };

const topicStates = {
    neutral: { label: '平常', prefix: '', next: 'prefer' },
    prefer: { label: '推荐', prefix: '✦ ', next: 'reduce', key: 'preferTopics' },
    reduce: { label: '压低', prefix: '✕ ', next: 'neutral', key: 'reduceTopics' },
};

export function topicChip(topic, name, initial, labels, changed) {
    const chip = element('button');
    chip.type = 'button';
    chip.className = 'ari-topic-chip';
    chip.dataset.topic = topic;
    function show(state) {
        chip.dataset.state = state;
        chip.textContent = topicStates[state].prefix + name;
        chip.setAttribute('aria-label', name + '主题：' + (labels[state] ?? topicStates[state].label) + '，点击切换');
    }
    show(typeof initial === 'string' && Object.hasOwn(topicStates, initial) ? initial : 'neutral');
    chip.addEventListener('click', () => {
        const next = topicStates[chip.dataset.state].next;
        show(next);
        changed(next);
    });
    return chip;
}

function mountBeatTopics(box, beat, number, onChange) {
    const section = element('div');
    section.className = 'ari-arc-topics';
    const heading = element('div');
    heading.className = 'ari-arc-topics-heading';
    heading.append(element('strong', '主题倾向'), element('small', '点击切换：平常 → ✦ 推荐 → ✕ 压低'));
    const chips = element('div');
    chips.className = 'ari-topic-chips';
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', '第 ' + number + ' 幕主题倾向');
    section.append(heading, chips);
    box.append(section);

    for (const [topic, name] of Object.entries(topics)) {
        let initial = 'neutral';
        if (Array.isArray(beat.preferTopics) && beat.preferTopics.includes(topic)) initial = 'prefer';
        else if (Array.isArray(beat.reduceTopics) && beat.reduceTopics.includes(topic)) initial = 'reduce';
        chips.append(topicChip(topic, name, initial, {}, next => {
            for (const key of ['preferTopics', 'reduceTopics']) {
                beat[key] = Array.isArray(beat[key]) ? beat[key].filter(item => item !== topic) : [];
            }
            if (topicStates[next].key) beat[topicStates[next].key].push(topic);
            onChange();
        }));
    }
}

export function createArcDraft(savedArc) {
    const value = structuredClone(savedArc);
    const source = JSON.stringify(savedArc);
    // Topic lists encode membership; toggling a chip back can change their order.
    const compare = arc => JSON.stringify(arc, (key, item) =>
        (key === 'preferTopics' || key === 'reduceTopics') && Array.isArray(item) ? [...item].sort() : item);
    const original = compare(savedArc);
    return { value, source, get isDirty() { return compare(value) !== original; } };
}

// Both editors mutate a private draft. Applying to the chat always validates it first.
export function mountArcEditor(parent, arc, groups, onChange, ctx) {
    const redraw = () => {
        parent.replaceChildren();
        function field(box, name, control) {
            const label = element('label'); label.className = 'ari-story-field';
            label.append(element('span', name), control); control.setAttribute('aria-label',name); box.append(label);
        }
        function edit(box, name, obj, key, type = 'text', min, max) {
            const input = element(type === 'area' ? 'textarea' : 'input');
            if (type !== 'area') input.type = type;
            if (type === 'number') { input.min = min; input.max = max; input.step = 1; }
            input.value = obj[key] ?? '';
            input.addEventListener('input', () => { obj[key] = type === 'number' ? (input.value === '' ? null : Number(input.value)) : input.value; onChange(); });
            field(box, name, input);
        }
        function action(box, name, disabled, run) {
            const button = element('button',name); button.type = 'button'; button.disabled = disabled;
            button.addEventListener('click', () => { run(); redraw(); onChange(); }); box.append(button);
        }
        edit(parent,'弧线名称',arc,'name'); edit(parent,'弧线简介',arc,'description','area');
        if (!Array.isArray(arc.beats)) {
            action(parent,'创建幕次列表',false,() => { arc.beats = []; });
            return;
        }
        arc.beats.forEach((beat, i) => {
            const box = element('fieldset'); box.className = 'ari-arc-beat'; parent.append(box);
            box.append(element('legend','第 ' + (i+1) + ' 幕'));
            if (!beat || typeof beat !== 'object' || Array.isArray(beat)) {
                box.append(element('p','此幕格式无效。'));
                action(box,'删除此幕',false,() => arc.beats.splice(i,1));
                return;
            }
            edit(box,'幕次标题',beat,'title'); edit(box,'导演基调',beat,'tone','area');
            const grid = element('div'); grid.className = 'ari-arc-grid'; box.append(grid);
            edit(grid,'建议轮数',beat,'suggestedTurns','number',1,50);
            edit(grid,'最低张力',beat,'tensionMin','number',0,100); edit(grid,'最高张力',beat,'tensionMax','number',0,100);
            const scene = element('select');
            populateGroupSelect(scene, groups, {
                ctx, leading: [['沿用聊天场景组', '']], selected: beat.sceneGroupId,
                missingLabel: '无效绑定（沿用聊天场景组）',
            });
            field(grid,'本幕场景组',scene);
            scene.addEventListener('change', () => { beat.sceneGroupId = scene.value || null; onChange(); });
            mountBeatTopics(box, beat, i + 1, onChange);
            action(box,'删除此幕',arc.beats.length <= 1,() => arc.beats.splice(i,1));
        });
        action(parent,'＋ 添加幕次',false,() => arc.beats.push({
            id:newSkillId(), title:'新幕次', tone:'', preferTopics:[], reduceTopics:[], tensionMin:0, tensionMax:100, suggestedTurns:4, sceneGroupId:null,
        }));
    };
    redraw();
}
