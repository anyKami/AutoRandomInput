import test from 'node:test';
import assert from 'node:assert/strict';
import { STORY_ARC_TEMPLATES, createArcFromTemplate, validateStoryArc, setArcBeat, foldArcState } from '../story-arc.js';
import { foldNarrative, normalizeNarrativeConfig, prepareNarrativeTurn, NARRATIVE_KEY } from '../narrative.js';
import { buildAdventureChronicle } from '../chronicle.js';
import { weightedOrder } from '../pacing.js';

const user = () => ({ is_user: true, mes: '行动', extra: {} });
const reply = () => ({ mes: '回应', swipe_id: 0, swipe_info: [{ extra: {} }, { extra: {} }] });

test('five complete and independent templates validate; bad generated beats are rejected', () => {
    for (const [id, count] of Object.entries({ three_act:4, mystery:5, cosmic_horror:5, dungeon:4, slow_romance:5 })) {
        const arc = createArcFromTemplate(id);
        assert.equal(arc.beats.length, count);
        assert.equal(validateStoryArc(arc).name, STORY_ARC_TEMPLATES[id].name);
        arc.beats[0].tone = '';
        assert.throws(() => validateStoryArc(arc), /基调/);
        assert.ok(createArcFromTemplate(id).beats[0].tone);
    }
    for (const change of [{tensionMin:90, tensionMax:20}, {suggestedTurns:0}, {preferTopics:['x']}, {title:'甲'.repeat(41)}]) {
        const arc = createArcFromTemplate('three_act'); Object.assign(arc.beats[0], change);
        assert.throws(() => validateStoryArc(arc));
    }
});

test('beat anchors roll back with visible swipes, deleted floors and the selected arc', () => {
    const arc = createArcFromTemplate('mystery'), chat = [user(), reply()];
    arc.beats[1].suggestedTurns = 2;
    setArcBeat(chat, 1, arc.beats[1].title, arc);
    assert.equal(foldArcState(chat, 2, arc).turnsInBeat, 0);
    chat.push(user(), {is_user:true,is_system:true}, user());
    let state = foldArcState(chat, chat.length, arc);
    assert.equal(state.beatIndex, 1); assert.equal(state.turnsInBeat, 2); assert.equal(state.advanceRecommended, true);
    assert.match(buildAdventureChronicle(chat), /剧作幕次.*现场勘查/);
    chat[1].swipe_id = 1;
    state = foldArcState(chat, chat.length, arc);
    assert.equal(state.beatIndex, 0); assert.equal(state.turnsInBeat, 3);
    assert.doesNotMatch(buildAdventureChronicle(chat), /现场勘查/);
    chat[1].swipe_id = 0;
    assert.equal(foldArcState(chat.slice(0, 1), 1, arc).beatIndex, 0);
    assert.equal(foldArcState(chat, chat.length, createArcFromTemplate('mystery')).beatIndex, 0);
    assert.equal(foldArcState([], 0, arc, {startIndex:99}).beatIndex, 4);
});

test('custom arcs keep all editable beats beyond the original eight', () => {
    const arc = createArcFromTemplate('mystery');
    arc.beats.push(...arc.beats.map(beat => ({...beat,id:beat.id + '-later'})));
    assert.equal(validateStoryArc(arc).beats.length,10);
    assert.equal(normalizeNarrativeConfig({arc}).arc.beats.length,10);
});

test('single-beat arcs can be saved and played, while an empty arc needs a beat', () => {
    const arc = createArcFromTemplate('mystery');
    arc.beats.length = 1;
    assert.equal(validateStoryArc(arc).beats.length,1);
    const config = normalizeNarrativeConfig({arcEnabled:true,arc});
    const {arcState} = foldNarrative([user(),user()],2,{arcConfig:config});
    assert.equal(arcState.beat.id,arc.beats[0].id);
    assert.equal(arcState.advanceRecommended,false);
    assert.throws(() => validateStoryArc({...arc,beats:[]}),/幕/);
});

test('a confirmed storyline completion recommends advancing only on its visible branch', () => {
    const arc = createArcFromTemplate('mystery'), chat = [];
    const turn = {turnId:'t',newThreadId:'line',baseRevision:foldNarrative(chat).revision,candidates:[]};
    chat.push({...user(),extra:{auto_random_input:{narrative:turn}}});
    const report = {version:1,turnId:'t',baseRevision:turn.baseRevision,uses:[],updates:[],
        newThread:{title:'信件',cause:'失踪',question:'去了哪里',evidence:'发现信件'}};
    chat.push({mes:'发现信件',extra:{[NARRATIVE_KEY]:{uid:'r',swipes:{0:{report}}}}});
    chat[1].extra[NARRATIVE_KEY].swipes[0].actions = [{type:'complete',threadId:'line',baseRevision:foldNarrative(chat).revision}];
    assert.equal(foldArcState(chat, 2, arc).advanceRecommended, true);
    chat[1].swipe_id = 1;
    assert.equal(foldArcState(chat, 2, arc).advanceRecommended, false);
});

test('an activation on an existing chat starts at zero and later anchors require their visible prefix', () => {
    const arc = createArcFromTemplate('dungeon'), chat = [user(),reply(),user(),reply()];
    setArcBeat(chat,0,arc.beats[0].title,arc);
    assert.equal(foldArcState(chat,4,arc).turnsInBeat,0);
    chat.push(user(),reply()); setArcBeat(chat,1,arc.beats[1].title,arc);
    chat[1].swipe_id = 1;
    assert.equal(foldArcState(chat,6,arc).beatIndex,0);
    assert.doesNotMatch(buildAdventureChronicle(chat),/机关试炼/);
    chat[1].swipe_id = 0;
    assert.equal(foldArcState(chat,6,arc).beatIndex,1);
});

test('the active beat constrains tension immediately, chooses its own scene group and sends its tone without MVU', () => {
    const arc = createArcFromTemplate('mystery'), beat = arc.beats[1];
    Object.assign(beat, {sceneGroupId:'special', tensionMin:78, tensionMax:85});
    const chat = [user(),reply()]; setArcBeat(chat, 1, beat.title, arc);
    const cfg = normalizeNarrativeConfig({enabled:true, arcEnabled:true, arc, sceneGroupId:'old', sceneGroupRevision:'stale'});
    const state = foldNarrative(chat, 2, {arcConfig:cfg});
    assert.equal(state.pacing.tension,78); assert.equal(state.pacing.phase,'peak');
    const groups = ['special','old'].map(id => ({id,rules:[{id,enabled:true,diceSides:1,commands:[id]}]}));
    const turn = prepareNarrativeTurn({groups},cfg,state,()=>0);
    assert.equal(turn.rolls.length,1); assert.equal(turn.rolls[0].groupId,'special');
    assert.ok(turn.narrative.prompt.includes(beat.tone)); assert.ok(!turn.block.includes(beat.tone));
    assert.equal(foldNarrative([...chat,user(),user()],4,{arcConfig:cfg}).pacing.tension,85);
});

test('beat topic weights work independently and multiply phase weights', () => {
    const items = ['daily','conflict'].map(topic => ({metadata:{topic}}));
    const beat = {preferTopics:['daily'], reduceTopics:['conflict']};
    const first = (phase,n) => weightedOrder(items,phase,()=>n,beat)[0].metadata.topic;
    assert.equal(first(null, 0.79), 'daily'); assert.equal(first(null,0.81), 'conflict');
    assert.equal(first('peak',0.42), 'daily'); assert.equal(first('peak',0.45), 'conflict');
});

test('beat tension and chronicle follow skill and scene snapshots on the selected user swipe', () => {
    const arc = createArcFromTemplate('mystery');
    Object.assign(arc.beats[0], {tensionMin:0, tensionMax:100});
    const extra = (id, scene) => ({auto_random_input:{
        skills:{request:{id}, results:[{id, name:scene, critical:'failure', passed:false, sides:20, result:1}]},
        narrative:{snapshot:{sceneValue:scene}, candidates:[]},
    }});
    const first = extra('a','街道'), second = extra('b','地窖');
    const message = {...user(), swipe_id:1, extra:first, swipe_info:[{extra:first},{extra:second}]};
    const report = {requestId:'b', reports:[{检定ID:'b',处理:'采用检定',说明:'失手'}]};
    const chat = [message,{mes:'回应',extra:{auto_random_input_skill_reports:{swipes:{0:report}}}}];
    const tension = () => foldNarrative(chat,2,{arcConfig:{arcEnabled:true,arc}}).pacing.tension;
    assert.equal(tension(),15);
    assert.match(buildAdventureChronicle(chat),/关键检定 · 地窖/);
    assert.doesNotMatch(buildAdventureChronicle(chat),/街道/);
    message.swipe_id = 0;
    assert.equal(tension(),47);
    assert.match(buildAdventureChronicle(chat),/场景 · 街道/);
    assert.doesNotMatch(buildAdventureChronicle(chat),/地窖/);
});
