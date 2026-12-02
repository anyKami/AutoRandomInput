import { reportsForSkillTurn } from './skill-stats.js';
import { selectedExtra, SETTINGS_KEY } from './draw-state.js';

export const initialPacing = () => ({ tension: 35, phase: 'calm', breathingLeft: 0, lastDelta: 0 });
const phases = {
    calm: { daily: 1.2, clue: 1.2, relationship: 1.2 },
    rising: { clue: 1.5, opportunity: 1.5, callback: 1.5, conflict: 1.3, obstacle: 1.3 },
    peak: { conflict: 2.6, obstacle: 2.6, clue: 1.8, opportunity: 1.8, daily: 0.5, atmosphere: 0.5 },
    breathing: { daily: 2.6, relationship: 2.6, atmosphere: 2.6, callback: 1.4, conflict: 0.25, obstacle: 0.25 },
};

export function constrainPacing(pacing, beat, previous = pacing.tension) {
    const tension = Math.max(beat?.tensionMin ?? 0, Math.min(beat?.tensionMax ?? 100, pacing.tension));
    const phase = pacing.breathingLeft || tension <= 25 ? 'breathing' : tension >= 70 ? 'peak' : tension >= 45 ? 'rising' : 'calm';
    return { ...pacing, tension, phase, lastDelta: tension - previous };
}

export function nextPacing(previous, chat, index, legacyReport, beat) {
    const record = selectedExtra(chat[index])?.[SETTINGS_KEY];
    const { reports } = reportsForSkillTurn(chat, index, legacyReport);
    const adopted = new Set(reports.filter(r => r.处理 === '采用检定').map(r => r.检定ID));
    const failures = (record?.skills?.results ?? []).filter(r => adopted.has(r.id) && r.passed === false);
    const topics = (record?.narrative?.injected === false ? [] : record?.rolls ?? [])
        .filter(r => ['selected','persistent'].includes(r.reason) && r.metadata?.effect === 'event').map(r => r.metadata.topic);
    let { tension, breathingLeft } = previous;
    const critical = failures.some(r => r.critical === 'failure');
    const high = critical || failures.length || topics.some(t => ['obstacle','conflict'].includes(t));
    if (high && (critical || tension >= 65 || topics.includes('conflict') && topics.includes('obstacle'))) {
        tension = Math.max(15, tension - 35);
        breathingLeft = 2;
    } else if (high) tension += 18;
    else if (!record?.narrative?.quiet && topics.some(t => ['clue','opportunity','callback','general'].includes(t))) tension += 6;
    else {
        tension += breathingLeft ? 5 : 12;
        breathingLeft = Math.max(0, breathingLeft - 1);
    }
    return constrainPacing({tension, breathingLeft}, beat, previous.tension);
}

export function weightedOrder(candidates, phase, random, beat) {
    const pool = candidates.map(candidate => {
        const topic = candidate.metadata.topic;
        const phaseWeight = phases[phase]?.[topic] ?? (phase === 'breathing' ? 0.8 : 1);
        const beatWeight = beat?.preferTopics.includes(topic) ? 1.8 : beat?.reduceTopics.includes(topic) ? 0.45 : 1;
        return { candidate, weight: phaseWeight * beatWeight };
    });
    const ordered = [];
    let total = pool.reduce((sum, item) => sum + item.weight, 0);
    while (pool.length) {
        let point = random() * total;
        let i = 0;
        while (i < pool.length - 1 && point >= pool[i].weight) point -= pool[i++].weight;
        const [item] = pool.splice(i, 1);
        ordered.push(item.candidate);
        total -= item.weight;
    }
    return ordered;
}
