import test from 'node:test';
import assert from 'node:assert/strict';
import { foldNarrative, normalizeNarrativeConfig, prepareNarrativeTurn, NARRATIVE_KEY } from '../narrative.js';
import { buildAdventureChronicle } from '../chronicle.js';
import { SKILL_REPORTS_KEY } from '../skill-stats.js';

const user = record => ({ is_user:true, extra:{ auto_random_input:record } });
const activeCheck = { id:'roll', name:'观察', action:'检查密室', sides:20, result:1, modifier:3, total:4, dc:12, critical:'failure', passed:false };
const adopted = { 检定ID:'roll', 处理:'采用检定', 说明:'错过机关' };
const skillReply = () => ({ mes:'走廊响起警铃。', swipe_id:0, extra:{ [SKILL_REPORTS_KEY]:{
    swipes:{ 0:{ requestId:'request', reports:[adopted] }, 1:{ requestId:'request', reports:[] } },
} } });
const skills = { request:{ id:'request' }, results:[activeCheck] };
test('tension warms on quiet turns, releases after adopted failure and rebuilds across swipe and deletion', () => {
    const chat = [user({}),user({}),user({})];
    assert.deepEqual(foldNarrative(chat).pacing,{tension:71,phase:'peak',breathingLeft:0,lastDelta:12});
    chat.push(user({skills}),skillReply());
    assert.deepEqual(foldNarrative(chat).pacing,{tension:36,phase:'breathing',breathingLeft:2,lastDelta:-35});
    chat.push(user({}));
    assert.equal(foldNarrative(chat).pacing.tension,41);
    chat[4].swipe_id = 1;
    assert.equal(foldNarrative(chat).pacing.tension,95);
    assert.equal(foldNarrative(chat,4).pacing.tension,83);
    assert.equal(foldNarrative(chat.slice(0,3)).pacing.tension,71);
});

test('pacing changes selection frequency while disabling it preserves the old shuffle', () => {
    const group = { id:'g', rules:['conflict','daily'].map(topic => ({id:topic,name:topic,enabled:true,
        diceSides:1,commands:[topic],commandMetadata:[{topic,effect:'event'}]})) };
    const cfg = normalizeNarrativeConfig({enabled:true,longGroupId:'g',pacingEnabled:true});
    const base = foldNarrative([]);
    function sample(phase,enabled) {
        let count = 0, seed = 3;
        const random = () => (seed = Math.imul(seed,1664525) + 1013904223 >>> 0) / 2**32;
        for (let i=0;i<350;i++) {
            const turn = prepareNarrativeTurn({groups:[group]}, {...cfg,pacingEnabled:enabled}, {...base,pacing:{...base.pacing,phase}}, random);
            if (enabled) assert.equal(turn.narrative.pacing.phase,phase);
            if (turn.rolls.find(r => r.reason === 'selected').ruleId === 'conflict') count++;
        }
        return count;
    }
    assert.ok(sample('peak',true) > 260);
    assert.ok(sample('breathing',true) < 65);
    assert.equal(sample('peak',false),sample('breathing',false));
});

test('chronicle merges only accepted branch events, adopted current swipes, local insights and locations', () => {
    const chat = [];
    const addTurn = (id, value, extra = {}) => {
        const narrative = {turnId:id,newThreadId:'thread',candidates:[],baseRevision:foldNarrative(chat).revision,
            sceneRevision:id,snapshot:{sceneValue:value,scenePath:'stat_data.地点'}};
        chat.push(user({narrative,...extra}));
        return {version:1, turnId:id,baseRevision:narrative.baseRevision,uses:[],updates:[],newThread:null};
    };
    const first = addTurn('a','城门');
    first.newThread = {title:'寻找钥匙',cause:'发现密门',question:'谁持有钥匙？',evidence:'发现密门'};
    chat.push({mes:'发现密门',extra:{[NARRATIVE_KEY]:{uid:'reply',swipes:{0:{report:first},1:{}}}}});
    const second = addTurn('b','古墓',{skills,passiveSkill:{...activeCheck,name:'聆听',result:20,passed:true,critical:'success',injected:true}});
    second.updates = [{threadId:'thread',action:'advance',fact:'找到铜片',evidence:'听见回声'}];
    const reply = skillReply();
    reply.mes = '听见回声';
    reply.extra[NARRATIVE_KEY] = {uid:'end',swipes:{0:{report:second},1:{}}};
    chat.push(reply);
    reply.extra[NARRATIVE_KEY].swipes[0].actions = [{type:'correct',threadId:'thread',fact:'找到铁片',factIndex:0,baseRevision:foldNarrative(chat).revision}];
    const text = buildAdventureChronicle(chat,{title:'测试',exportedAt:'2026-12-02'});
    for (const word of ['剧情线总览','寻找钥匙','城门 → 古墓','大失败','检查密室','DC 12','用户纠正','找到铁片','被动直觉','2026-12-02'])
        assert.ok(text.includes(word),word);
    assert.ok(text.indexOf('### 第 2 层') < text.indexOf('### 第 3 层'));
    const compact = buildAdventureChronicle(chat,{format:'compact',skillScope:'none',includePassiveChecks:false});
    assert.match(compact,/前情提要/); assert.doesNotMatch(compact,/剧情线总览|DC 12|被动直觉/);
    reply.swipe_id = 1;
    assert.doesNotMatch(buildAdventureChronicle(chat),/找到铜片|找到铁片|检查密室/);
    assert.doesNotMatch(buildAdventureChronicle(chat.slice(0,2)),/古墓|聆听/);
    assert.match(buildAdventureChronicle([]),/没有可收录/);
});

test('chronicle respects completed, paused and skill adoption filters including legacy readers', () => {
    for (const action of ['pause','complete']) {
        const turn = {turnId:'one',newThreadId:'t',baseRevision:foldNarrative([]).revision,candidates:[]};
        const chat = [user({narrative:turn}), {mes:'海边',extra:{[NARRATIVE_KEY]:{uid:'r',swipes:{0:{report:{
            version:1,turnId:'one',baseRevision:turn.baseRevision,uses:[],updates:[],
            newThread:{title:'遗迹',cause:'地图',question:'入口在哪',evidence:'海边'}
        }}}}}}];
        chat[1].extra[NARRATIVE_KEY].swipes[0].actions = [{type:action,threadId:'t',baseRevision:foldNarrative(chat).revision}];
        assert.match(buildAdventureChronicle(chat),action === 'pause' ? /已暂停/ : /已完结/);
        assert.doesNotMatch(buildAdventureChronicle(chat,{includePausedThreads:false,includeCompletedThreads:false}),/遗迹/);
    }
    const chat = [user({skills:{...skills,results:[{...activeCheck,critical:null,passed:true}]}}),{mes:'成功'}];
    const legacyReport = () => [adopted];
    assert.doesNotMatch(buildAdventureChronicle(chat,{legacyReport}),/检查密室/);
    assert.match(buildAdventureChronicle(chat,{legacyReport,skillScope:'adopted'}),/检查密室/);
});
