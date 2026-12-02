import { NARRATIVE_TOPICS } from './core.js';
import { foldNarrative } from './narrative.js';
import { newSkillId } from './skills.js';

export const ARC_ACTIONS_KEY = 'auto_random_input_arc_actions';
const topics = NARRATIVE_TOPICS.filter(topic => topic !== 'general');
const text = value => typeof value === 'string' ? value.trim() : '';
const bound = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const fit = (value, lo, hi, fallback) => bound(Number.isSafeInteger(value) ? value : fallback, lo, hi);
const uniqueTopics = value => Array.isArray(value) ? [...new Set(value.filter(topic => topics.includes(topic)))] : [];

function template(id, name, description, rows) {
    return { id, name, description, beats: rows.map(([title, tone, prefer, reduce, tensionMin, tensionMax, suggestedTurns], i) => ({
        id: id + '-' + (i + 1), title, tone, preferTopics: prefer.split(' '), reduceTopics: reduce.split(' '),
        tensionMin, tensionMax, suggestedTurns, sceneGroupId: null,
    })) };
}

export const STORY_ARC_TEMPLATES = {
    three_act: template('three_act', '经典三幕剧', '从打破日常的选择出发，经由代价与危机，在结尾兑现开场的承诺。', [
        ['第一幕·日常与契机','用一次熟悉的日常交代人物所珍惜的事物，再给出一个可以拒绝的邀请。','daily opportunity','conflict',15,40,4],
        ['第二幕·波折升温','让尝试取得局部进展，同时揭开选择的代价，使人物需要重新结盟或调整办法。','obstacle relationship','daily',35,68,5],
        ['第三幕·至暗危机','把已经铺垫的矛盾推到眼前，给人物保留承担不同代价的选择。','conflict callback','atmosphere',65,92,4],
        ['第四幕·终局与余波','回应开场留下的问题，用一个具体的小变化展现选择如何改变了日常。','callback daily','obstacle',20,55,3],
    ]),
    mystery: template('mystery','本格推理破案','将可核实的证词与物证交到玩家手中，让结论经得起回看。',[
        ['第一幕·异象初现','在寻常细节里留下一个可复查的矛盾，让玩家自己决定从哪一点问起。','clue daily','conflict',20,40,3],
        ['第二幕·现场勘查','交代物件的原始位置和观察条件，允许用不止一种办法接近关键证据。','clue opportunity','conflict',30,55,4],
        ['第三幕·抽丝剥茧','让两份各自可信的证词在时间或距离上相互抵触，留下验证途径。','clue callback','atmosphere',45,70,4],
        ['第四幕·真相反转','把旧证据放回新语境，使先前被忽略的解释站得住脚，并留出反证机会。','callback conflict','daily',65,90,3],
        ['第五幕·结案余波','让推论接受当事人的质问，照见真相对仍留在现场的人意味着什么。','relationship callback','obstacle',20,50,3],
    ]),
    cosmic_horror: template('cosmic_horror','克苏鲁调查坠落','让寻常的解释逐步失效，以感官细节和无法彻底回答的问题维持余悸。',[
        ['第一幕·日常裂隙','从一件本应熟悉的事物入手，只留下一个解释不了的细节。','daily atmosphere','conflict',15,35,3],
        ['第二幕·禁忌线索','让资料指向一个可以实地检查的细节，每次追索都能选择在何处停手。','clue opportunity','conflict',32,55,4],
        ['第三幕·理智动摇','让两种感官给出矛盾的信息，保留能向同伴求证的现实锚点。','atmosphere obstacle','daily',48,72,4],
        ['第四幕·不可名状','借尺度、声音或缺席之物暗示威胁，为调查者留下一条代价清楚的退路。','conflict obstacle','daily',75,96,3],
        ['第五幕·余悸残响','回到熟悉之地，让一个曾经无害的细节再次出现，把解释留给幸存者。','callback atmosphere','conflict',28,56,3],
    ]),
    dungeon: template('dungeon','秘境副本攻略','从辨认环境规则到付诸实战，使每一次冒险都能为下一步积累办法。',[
        ['第一幕·踏入秘境','用足迹、地形和可返回的入口提示环境规则，让队伍先决定路线。','clue opportunity','conflict',20,42,3],
        ['第二幕·机关试炼','让失败留下可复用的信息，允许机巧、观察与合作给出不同解法。','obstacle clue','daily',40,68,4],
        ['第三幕·守关强敌','把前面学到的规则转化成可观察的破绽，让对手的下一步有迹可循。','conflict callback','daily',68,92,4],
        ['第四幕·收获与撤离','让队伍在战利品、同伴和撤退时间之间取舍，用归途收束探险。','opportunity relationship','conflict',25,55,3],
    ]),
    slow_romance: template('slow_romance','慢热情感升温','通过反复相处的小事建立信任，让双方始终有退让与回应的余地。',[
        ['第一幕·初识试探','用一件需要短暂合作的小事安排相遇，让好奇从一个具体习惯开始。','daily relationship','conflict',12,32,4],
        ['第二幕·默契滋生','重复一个旧场景，让对方这次记得某个细小偏好，给回应留下空间。','relationship callback','obstacle',22,48,5],
        ['第三幕·拉扯与暗涌','让现实处境压住一句想说的话，使犹豫有具体理由也有澄清机会。','obstacle relationship','conflict',42,68,4],
        ['第四幕·坦诚破冰','创造一段能安心说话的时间，让坦诚以可被拒绝的邀请开始。','opportunity relationship','obstacle',45,73,3],
        ['第五幕·双向奔赴','用双方自愿安排的一件未来小事回应最初相遇，把亲近落实在行动里。','callback daily','conflict',18,45,4],
    ]),
};

export function createArcFromTemplate(id) {
    if (!Object.hasOwn(STORY_ARC_TEMPLATES, id)) return null;
    const arc = structuredClone(STORY_ARC_TEMPLATES[id]);
    arc.id = newSkillId();
    return arc;
}

export function normalizeStoryArc(value) {
    if (!Array.isArray(value?.beats) || !value.beats.length) return null;
    return { id:text(value.id) || 'arc', name:text(value.name) || '自定义弧线', description:text(value.description),
        beats:value.beats.map((row, i) => {
            const beat = row ?? {}, preferTopics = uniqueTopics(beat.preferTopics);
            const tensionMin = fit(beat.tensionMin, 0, 100, 0);
            return { id:text(beat.id) || 'beat-' + (i + 1), title:Array.from(text(beat.title) || '第 ' + (i+1) + ' 幕').slice(0,40).join(''),
                tone:Array.from(text(beat.tone)).slice(0,300).join(''), preferTopics,
                reduceTopics:uniqueTopics(beat.reduceTopics).filter(t => !preferTopics.includes(t)),
                tensionMin, tensionMax:fit(beat.tensionMax, tensionMin, 100, 100), sceneGroupId:text(beat.sceneGroupId) || null,
                suggestedTurns:fit(beat.suggestedTurns, 1, 50, 4) };
        }) };
}

export function validateStoryArc(value) {
    if (!text(value?.name)) throw new Error('请填写弧线名称。');
    if (!Array.isArray(value.beats) || !value.beats.length) throw new Error('剧作弧线至少需要 1 幕。');
    for (const [i,b] of value.beats.entries()) {
        const fail = message => { throw new Error('第 ' + (i+1) + ' 幕：' + message); };
        if (!text(b?.title) || Array.from(b.title.trim()).length > 40) fail('标题须为 1～40 字。');
        if (!text(b.tone) || Array.from(b.tone.trim()).length > 300) fail('导演基调须为 1～300 字。');
        if (![b.preferTopics,b.reduceTopics].every(list => Array.isArray(list) && list.every(t => topics.includes(t)))) fail('主题列表无效。');
        const all = [...b.preferTopics,...b.reduceTopics];
        if (all.length !== new Set(all).size) fail('主题不能重复或同时推荐与压低。');
        if (![b.tensionMin,b.tensionMax].every(n => Number.isInteger(n) && n >= 0 && n <= 100) || b.tensionMin > b.tensionMax) fail('张力上下限须为 0～100 的有序整数。');
        if (!Number.isInteger(b.suggestedTurns) || b.suggestedTurns < 1 || b.suggestedTurns > 50) fail('建议轮数须为 1～50 的整数。');
        if (b.sceneGroupId != null && typeof b.sceneGroupId !== 'string') fail('场景组 ID 无效。');
    }
    const arc = normalizeStoryArc(value);
    if (new Set(arc.beats.map(b => b.id)).size !== arc.beats.length) throw new Error('幕次 ID 不能重复。');
    return arc;
}

// Ignore our temporary send suffix when fingerprinting a branch: the host removes
// that suffix on the next send, while a swipe or a different reply changes history.
function branchHash(previous, message) {
    const swipe = message.swipe_id ?? 0;
    const record = (message.swipe_info?.[swipe]?.extra ?? message.extra)?.auto_random_input;
    let body = message.mes ?? '';
    if (message.is_user && record?.block) body = body.replace(record.block, '');
    const key = JSON.stringify([!!message.is_user, message.name ?? '', swipe, body]);
    let hash = previous;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
    return hash >>> 0;
}

function correctedBeat(previous, action) {
    // Replacing the first node of a newly enabled arc still starts that arc here.
    return previous?.activation && previous.arcId === action.arcId
        ? {...action, activation:true} : action;
}

export function setArcBeat(chat, beatIndex, beatTitle, arc, activation = false) {
    const message = chat.findLast(m => m && !m.is_system);
    if (!message || !Number.isInteger(beatIndex) || beatIndex < 0 || (arc && !arc.beats[beatIndex])) return false;
    const swipe = message.swipe_id ?? 0;
    message.extra ??= {};
    const info = message.swipe_info?.[swipe];
    if (info) info.extra ??= {};
    const visible = chat.filter(m => m && !m.is_system);
    const action = { swipe, beatIndex, beatTitle, atTurn:visible.filter(m => m.is_user).length,
        prefix:visible.reduce(branchHash, 2166136261), ...(activation ? {activation:true} : {}),
        ...(arc ? {arcId:arc.id, beatId:arc.beats[beatIndex].id} : {}) };
    const lists = [message.extra, info?.extra ?? message.extra].map(extra => extra[ARC_ACTIONS_KEY] ??= []);
    for (const list of new Set(lists)) {
        const last = list.at(-1);
        if (last?.prefix === action.prefix && Number(last.swipe) === swipe) {
            list[list.length - 1] = correctedBeat(last, action);
        } else {
            list.push(action);
        }
    }
    return true;
}

export function visibleArcEvents(chat, until = chat.length) {
    const events = [];
    const visible = chat.slice(0, until);
    if (!visible.some(m => (m?.swipe_info?.[m.swipe_id ?? 0]?.extra ?? m?.extra)?.[ARC_ACTIONS_KEY]?.length)) return events;
    let turns = 0, prefix = 2166136261;
    for (const [index, m] of visible.entries()) {
        if (!m || m.is_system) continue;
        prefix = branchHash(prefix, m);
        if (m.is_user) turns++;
        const swipe = m.swipe_id ?? 0, extra = m.swipe_info?.[swipe]?.extra ?? m.extra;
        let finalBeat;
        for (const action of extra?.[ARC_ACTIONS_KEY] ?? []) {
            if (Number(action?.swipe) === swipe && Number.isInteger(action.beatIndex) && (action.prefix == null || action.prefix === prefix))
                finalBeat = correctedBeat(finalBeat, action);
        }
        if (finalBeat) events.push({...finalBeat,index,atTurn:turns});
    }
    return events;
}

export function foldArcState(chat, until, arc, {startIndex = 0, completions} = {}) {
    if (!arc?.beats?.length) return null;
    const events = visibleArcEvents(chat, until).filter(a => !a.arcId || a.arcId === arc.id);
    const position = a => {
        const idIndex = a.beatId ? arc.beats.findIndex(b => b.id === a.beatId) : -1;
        return idIndex >= 0 ? idIndex : bound(a.beatIndex, 0, arc.beats.length - 1);
    };
    for (const event of events) event.beatIndex = position(event);
    const last = events.at(-1), beatIndex = last?.beatIndex ?? fit(startIndex,0,arc.beats.length-1,0);
    const beat = arc.beats[beatIndex];
    const turnsInBeat = chat.slice((last?.index ?? -1)+1, until).filter(m => m?.is_user && !m.is_system).length;
    if (!completions) {
        completions = [];
        foldNarrative(chat, until, {onThreadEvent(index, id, action) { if (action === 'complete') completions.push(index); }});
    }
    const completed = completions.some(i => i > (last?.index ?? -1));
    const advanceRecommended = beatIndex < arc.beats.length - 1 && (completed || turnsInBeat >= beat.suggestedTurns);
    const reminder = advanceRecommended ? (completed ? '本幕已有剧情线完结，可切换至下一幕。' : '本幕已进行 ' + turnsInBeat + ' / ' + beat.suggestedTurns + ' 轮，可切换至下一幕。') : '';
    return { beatIndex, beat, turnsInBeat, events, advanceRecommended, reminder };
}
