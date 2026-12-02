import { newSkillId } from './skills.js';

const topics = {daily:'日常',relationship:'关系',clue:'线索',opportunity:'机会',obstacle:'阻碍',conflict:'冲突',callback:'回访',atmosphere:'氛围'};
const element = (tag, text) => { const node = document.createElement(tag); if (text != null) node.textContent = text; return node; };

// Both editors mutate a private draft. Applying to the chat always validates it first.
export function mountArcEditor(parent, arc, groups, onChange) {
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
            const scene = element('select'); scene.append(new Option('沿用聊天场景组',''));
            for (const g of groups) scene.append(new Option(g.name,g.id));
            if (beat.sceneGroupId && !groups.some(g => g.id === beat.sceneGroupId))
                scene.append(new Option('无效绑定（沿用聊天场景组）',beat.sceneGroupId));
            scene.value = beat.sceneGroupId ?? ''; field(grid,'本幕场景组',scene);
            scene.addEventListener('change', () => { beat.sceneGroupId = scene.value || null; onChange(); });
            for (const [topic,name] of Object.entries(topics)) {
                const select = element('select');
                select.append(new Option('平常',''), new Option('推荐','preferTopics'), new Option('压低','reduceTopics'));
                select.value = ['preferTopics','reduceTopics'].find(k => Array.isArray(beat[k]) && beat[k].includes(topic)) ?? '';
                select.addEventListener('change', () => {
                    for (const key of ['preferTopics','reduceTopics']) beat[key] = Array.isArray(beat[key]) ? beat[key].filter(t => t !== topic) : [];
                    if (select.value) beat[select.value].push(topic);
                    onChange();
                });
                field(grid, name + '主题', select);
            }
            action(box,'删除此幕',arc.beats.length <= 1,() => arc.beats.splice(i,1));
        });
        action(parent,'＋ 添加幕次',false,() => arc.beats.push({
            id:newSkillId(), title:'新幕次', tone:'', preferTopics:[], reduceTopics:[], tensionMin:0, tensionMax:100, suggestedTurns:4, sceneGroupId:null,
        }));
    };
    redraw();
}
