import { foldNarrative } from './narrative.js';
import { reportsForSkillTurn } from './skill-stats.js';
import { skillFormula, skillOutcome } from './skills.js';
import { visibleArcEvents } from './story-arc.js';
import { selectedExtra, SETTINGS_KEY } from './draw-state.js';

const labels = { create:'新建', advance:'推进', correct:'纠正', pause:'暂停', complete:'完结', resume:'恢复' };
const statuses = { active:'进行中', paused:'已暂停', completed:'已完结' };
const line = text => String(text ?? '').replace(/[\r\n]+/g, ' ').trim();
const sceneName = value => typeof value === 'string' ? value : JSON.stringify(value);

// The UI supplies the export time once, so changing filters is deterministic.
export function buildAdventureChronicle(chat = [], options = {}) {
    const { title = '当前聊天', includeCompletedThreads = true, includePausedThreads = true,
        skillScope = 'critical', includePassiveChecks = true, includeSceneChanges = true,
        format = 'full', legacyReport, exportedAt } = options;
    const entries = [];
    const add = (index, kind, text, threadId) => entries.push({ floor: index + 1, kind, text: line(text), threadId });
    for (const event of visibleArcEvents(chat)) add(event.index, '剧作幕次', '切换至「' + event.beatTitle + '」');
    const { threads } = foldNarrative(chat, chat.length, { legacyReport,
        onThreadEvent(index, id, type, fact, user) {
            add(index, '剧情线', `${user ? '用户' : ''}${labels[type]}${fact ? ' · ' + fact : ''}`, id);
        } });
    const visibleThreads = threads.filter(t => (includeCompletedThreads || t.status !== 'completed') &&
        (includePausedThreads || t.status !== 'paused'));
    const names = new Map(visibleThreads.map(t => [t.id, line(t.title)]));
    let previousScene;
    chat.forEach((message, i) => {
        if (!message?.is_user || message.is_system) return;
        const record = selectedExtra(message)?.[SETTINGS_KEY];
        const turn = record?.narrative, value = turn?.snapshot?.sceneValue;
        if (includeSceneChanges && value != null) {
            const current = sceneName(value), path = turn.snapshot.scenePath ?? '';
            if (!previousScene || previousScene.path !== path) add(i, '场景', current);
            else if (current !== previousScene.value) add(i, '场景切换', `${previousScene.value} → ${current}`);
            previousScene = { path, value: current };
        }
        const passive = record?.passiveSkill;
        if (includePassiveChecks && passive?.injected && passive.passed)
            add(i, '被动直觉', `${passive.name} · ${skillOutcome(passive)}${format === 'compact' ? '' : ' · ' + skillFormula(passive)}`);
        if (skillScope === 'none' || !record?.skills?.results?.length) return;
        const floors = new Map();
        const { reports } = reportsForSkillTurn(chat, i, legacyReport, floors);
        for (const result of record.skills.results) {
            const adopted = reports.find(r => r.检定ID === result.id && r.处理 === '采用检定');
            if (!adopted || (skillScope !== 'adopted' && !['success','failure'].includes(result.critical))) continue;
            const formula = Number.isFinite(result.dc) ? skillFormula(result) : `d${result.sides} = ${result.result}`;
            add(floors.get(result.id) ?? i, '关键检定', [result.name, result.action, skillOutcome(result),
                format === 'compact' ? '' : formula, adopted.说明].filter(Boolean).join(' · '));
        }
    });
    const timeline = entries.filter(e => !e.threadId || names.has(e.threadId)).sort((a,b) => a.floor - b.floor);
    if (!timeline.length && !visibleThreads.length) return '当前分支在所选范围内还没有可收录的冒险记录。';
    const lines = [`# ${line(title)} · ${format === 'compact' ? '前情提要' : '冒险大事记'}`];
    if (format !== 'compact') {
        lines.push('', `可见楼层 ${chat.length} · 进行中 ${threads.filter(t => t.status === 'active').length} · 已完结 ${threads.filter(t => t.status === 'completed').length}${exportedAt ? ' · 导出时间 ' + line(exportedAt) : ''}`, '', '## 剧情线总览');
        if (!visibleThreads.length) lines.push('', '没有符合筛选条件的剧情线。');
        for (const [status, label] of Object.entries(statuses)) {
            const group = visibleThreads.filter(t => t.status === status);
            if (!group.length) continue;
            lines.push('', `### ${label}`);
            for (const t of group) lines.push('', `- **${line(t.title)}**`,
                `  - 起因：${line(t.cause)}${t.causeUserCorrected ? '（用户纠正）' : ''}`,
                `  - 未解决：${line(t.question)}${t.questionUserCorrected ? '（用户纠正）' : ''}`,
                ...t.facts.map(f => `  - ${f.user ? '用户纠正' : '进展'}：${line(f.fact)}`));
        }
        lines.push('', '## 冒险时间轴');
    } else {
        for (const thread of visibleThreads) {
            lines.push('- ' + statuses[thread.status] + ' · ' + line(thread.title) +
                (thread.status === 'active' ? ' · ' + line(thread.question) : ''));
        }
    }
    let lastFloor;
    for (const e of timeline) {
        if (format !== 'compact' && e.floor !== lastFloor) lines.push('', `### 第 ${e.floor} 层`);
        lines.push(`- ${format === 'compact' ? '第 ' + e.floor + ' 层 · ' : ''}${e.kind} · ${e.threadId ? names.get(e.threadId) + ' · ' : ''}${e.text}`);
        lastFloor = e.floor;
    }
    return lines.join('\n');
}
