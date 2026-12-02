// The editor's roll weights are local preferences. An instance keeps only its chosen points.
export const POINT_TOTAL = 12;

export const PRESETS = [
    { id: 'traveler', label: '逍遥旅者', trait: '探索', points: [7, 2, 2, 1] },
    { id: 'scholar', label: '理性学者', trait: '求证', points: [2, 7, 2, 1] },
    { id: 'companion', label: '热情伙伴', trait: '亲和', points: [2, 1, 7, 2] },
    { id: 'adventurer', label: '狂野冒险家', trait: '冒险', points: [3, 1, 1, 7] },
];

export const BANDS = [
    { id: 'balanced', label: '均衡', min: 3, max: 5 },
    { id: 'focused', label: '偏重一项', min: 6, max: 8 },
    { id: 'extreme', label: '高度集中', min: 9, max: 12 },
];

export function makeTuning(preset = 'blank') {
    const entry = PRESETS.find(item => item.id === preset);
    if (!entry && preset !== 'blank') throw new Error('请选择已有的人格种子。');
    return {
        preset, points: [...(entry?.points ?? [0, 0, 0, 0])],
        presetWeights: [1, 1, 1, 1], bandWeights: [70, 27, 3],
    };
}

export function personalitySeed(tuning) {
    if (tuning == null) return null;
    if (tuning.preset !== 'blank' && !PRESETS.some(item => item.id === tuning.preset)) {
        throw new Error('请选择已有的人格种子。');
    }
    const { points } = tuning;
    if (Array.isArray(points) && points.length === PRESETS.length &&
        [...points].every(point => Number.isInteger(point) && point >= 0)) {
        const total = points.reduce((sum, point) => sum + point, 0);
        if (total === 0 && tuning.preset === 'blank') return null;
        if (total === POINT_TOTAL) return { preset: tuning.preset, points: [...points] };
    }
    throw new Error('无种子可留 0 点，自选种子请分满 12 点，每项应为非负整数。');
}

function validWeights(weights, length) {
    return Array.isArray(weights) && weights.length === length &&
        [...weights].every(weight => Number.isFinite(weight) && weight >= 0);
}

export function validateTuning(tuning) {
    if (!tuning || typeof tuning !== 'object') throw new Error('请选择已有的人格种子。');
    personalitySeed(tuning);
    const { points, presetWeights, bandWeights } = tuning;
    if (!validWeights(presetWeights, PRESETS.length) || !validWeights(bandWeights, BANDS.length)) {
        throw new Error('预设和集中程度的权重应为非负数字。');
    }
    return { preset: tuning.preset, points: [...points], presetWeights: [...presetWeights], bandWeights: [...bandWeights] };
}

export function seedDescription(seed) {
    if (!seed) return '';
    const axes = ['对新线索的好奇', '判断时核对依据', '交流时关注对方', '面对未知时愿意尝试'];
    return seed.points.map((points, i) => axes[i] + ' ' + points + '/12').join('，');
}

function weightedIndex(weights, label, random) {
    const largest = Math.max(...weights);
    if (largest === 0) throw new Error(`请给${label}至少设置一个正权重，再重新抽取。`);
    const scaled = weights.map(weight => weight / largest);
    let ticket = random() * scaled.reduce((sum, weight) => sum + weight, 0);
    for (const [index, weight] of scaled.entries()) {
        if (ticket < weight) return index;
        ticket -= weight;
    }
    return scaled.findLastIndex(weight => weight > 0);
}

export function rollTuning(tuning, random = Math.random) {
    const result = validateTuning(tuning);
    const chosen = weightedIndex(result.presetWeights, '人格预设', random);
    const band = BANDS[weightedIndex(result.bandWeights, '集中程度', random)];
    const choices = [];
    for (let explore = 0; explore <= POINT_TOTAL; explore++) {
        for (let reason = 0; reason <= POINT_TOTAL - explore; reason++) {
            const left = POINT_TOTAL - explore - reason;
            for (let rapport = 0; rapport <= left; rapport++) {
                const points = [explore, reason, rapport, left - rapport];
                const peak = Math.max(...points);
                if (points[chosen] === peak && peak >= band.min && peak <= band.max) choices.push(points);
            }
        }
    }
    result.preset = PRESETS[chosen].id;
    result.points = choices[Math.floor(random() * choices.length)];
    return result;
}
