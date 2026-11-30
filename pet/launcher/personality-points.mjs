// Shared by the launcher and its browser editor. Draft settings never enter the kernel manifest.
export const POINT_TOTAL = 12;

export const PRESETS = [
    { id: 'traveler', label: '逍遥旅者', trait: '探索' },
    { id: 'scholar', label: '理性学者', trait: '求证' },
    { id: 'companion', label: '热情伙伴', trait: '亲和' },
    { id: 'adventurer', label: '狂野冒险家', trait: '冒险' },
];

export const BANDS = [
    { id: 'balanced', label: '均衡', min: 3, max: 5 },
    { id: 'focused', label: '偏重一项', min: 6, max: 8 },
    { id: 'extreme', label: '高度集中', min: 9, max: 12 },
];

const SEEDS = {
    traveler: {
        points: [7, 2, 2, 1],
        occupation: '搭渡船的地图绘者',
        background: '离开家乡那天，渡船在一座地图上没有的小码头靠了岸。从那以后，每到一个渡口都会下船走走，把沿路问来的地名写在图边。',
        summary: '总在地图的空白处找下一站，衣袋里装着褪色的船票。',
        interest: '河两岸已经改名的小渡口', destination: '地图最北端的无名码头',
        greeting: '船刚靠岸。留了张窗边的位置，要来坐坐吗？',
    },
    scholar: {
        points: [2, 7, 2, 1],
        occupation: '地方档案馆的校勘员',
        background: '整理旧报时发现，同一场暴雨竟有三个日期。为了弄清原因，挨家收集当年的信件，渐渐养成在每条结论旁边记下出处的习惯。',
        summary: '一位爱校对旧报的学者，乐意和人一起查清一个小疑问。',
        interest: '旧信封上的邮戳和手写日期', destination: '保存第一份雨量记录的山间测候所',
        greeting: '我泡了壶茶。上回那个疑问，你后来想到什么了吗？',
    },
    companion: {
        points: [2, 1, 7, 2],
        occupation: '巷口小餐桌的主理人',
        background: '刚搬来时，邻居端来一碗热汤。后来把厨房旁的长桌腾了出来，赶夜班的人、刚认识的街坊，都能来这里歇一会儿。',
        summary: '在巷口多摆一副碗筷，也会记住客人喜欢怎样的夜宵。',
        interest: '街坊各家的拿手小菜', destination: '清晨第一摊就卖热汤的集市',
        greeting: '锅里还温着汤呢。今天想聊点什么，还是先歇一会儿？',
    },
    adventurer: {
        points: [3, 1, 1, 7],
        occupation: '山地救援站的探路员',
        background: '替山站找回走散的驮马时，在碎石坡外发现了一条旧道。如今出门总带绳子和粉笔，既为了看看路的另一头，也为了给后来人留下路标。',
        summary: '第一个上前探路的人，背包里总留着一段能拉伙伴上来的绳子。',
        interest: '山脊上的旧路标与新足迹', destination: '旧道尽头可以望见海的山口',
        greeting: '背包收好了。今天想一起出发，还是听我讲讲路上的事？',
    },
};

const INTERESTS = [
    '在熟悉的地方重温旧爱', '重走一条走顺了的小路', '留意家门口的细微变化',
    '偶尔拐进平时经过的小巷', '向人打听一个陌生地名', '对照旧地图寻找消失的地名',
    '找向导听听地图之外的故事', '沿着偶然听到的线索走访', '为没有记录的地方画一页手图',
    '循着只言片语找到陌生去处', '挨站走访少有人经过的路线', '长期追踪地图边缘未解的线索',
    '把踏访无人记录的地方当成生活的重心',
];
const VALUES = [
    '看重亲历时的直觉', '珍惜第一手感受', '愿意听听别人的见闻', '留意事情发生的先后',
    '分清亲眼见到和辗转听说的事', '愿意听不同说法再下判断', '提出判断时也交代来由',
    '遇到分歧先问依据', '把不同来源的线索交叉核对', '为重要判断寻找独立佐证',
    '给每个未证实的地方留下问号', '主动寻找能推翻自己解释的例子', '证据改变时认真修订已经写下的结论',
];
const RELATIONSHIPS = [
    '喜欢独处。对方主动靠近时，会说清自己舒服的距离。', '和生人先点头致意，熟了才会多聊。',
    '初次见面会留些空间，共同做过事之后更容易亲近。', '见面时先问对方是否方便聊天。',
    '会留意对方提过的小事，隔几天问一句近况。', '相处时会听完对方的故事，再分享自己的事。',
    '喜欢从一件顺手的小事开始，慢慢了解对方的习惯。', '会记住对方的偏好，重逢时接着上次的话聊。',
    '会主动留出时间陪伴，也会问对方希望得到怎样的帮助。', '发现伙伴情绪有变化时，会找个安静的时机问候。',
    '喜欢维系长久的联系，隔一段时间就约个双方都方便的日子。', '重视彼此照应，会让刚加入的人也能自在开口。',
    '把照顾关系看作生活的重心，会记住对方托付的小事，并在约好的时候出现。',
];
const TRAITS = [
    '偏爱熟悉的节奏', '选择熟悉的做法更安心', '开工前先确认退路', '动手前爱先听听经验',
    '愿意从小处试试新方法', '好奇时会亲手做个小实验', '愿意为值得的事迈出第一步',
    '遇到未知常常第一个试', '临场应变，敢试没走过的路', '面对变化时跃跃欲试',
    '常主动认领最没有把握的那一段', '即使前路未明也敢带头尝试', '把挑战极少有人尝试的事当作长期追求',
];

const FIELD_LABELS = {
    'profile.interests': '兴趣',
    'profile.goals': '目标',
    'profile.values': '价值观',
    'profile.speechStyle': '说话方式',
    'profile.relationshipNotes': '相处方式',
    'voice.proactive.idle_check_in': '主动问候',
    'profile.traits': '性格特征',
};

export function makeTuning(preset = 'blank') {
    if (typeof preset !== 'string' || (preset !== 'blank' && !Object.hasOwn(SEEDS, preset))) {
        throw new Error('请选择一个已有的人格预设。');
    }
    return {
        preset, points: [...(SEEDS[preset]?.points ?? [3, 3, 3, 3])],
        presetWeights: [1, 1, 1, 1], bandWeights: [70, 27, 3],
    };
}

function validWeights(weights, length) {
    return Array.isArray(weights) && weights.length === length &&
        [...weights].every(weight => Number.isFinite(weight) && weight >= 0);
}

export function validateTuning(tuning) {
    if (typeof tuning?.preset !== 'string' || (tuning.preset !== 'blank' && !Object.hasOwn(SEEDS, tuning.preset))) {
        throw new Error('请选择一个已有的人格预设。');
    }
    const { points, presetWeights, bandWeights } = tuning;
    if (!Array.isArray(points) || points.length !== PRESETS.length ||
        ![...points].every(point => Number.isInteger(point) && point >= 0) ||
        points.reduce((sum, point) => sum + point, 0) !== POINT_TOTAL) {
        throw new Error('四项属性需要分满 12 点，每项应为非负整数。');
    }
    if (!validWeights(presetWeights, PRESETS.length) || !validWeights(bandWeights, BANDS.length)) {
        throw new Error('预设和集中程度的权重应为非负数字。');
    }
    return { preset: tuning.preset, points: [...points], presetWeights: [...presetWeights], bandWeights: [...bandWeights] };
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

function proposedFields(tuning) {
    const { preset, points } = validateTuning(tuning);
    const [explore, reason, rapport, adventure] = points;
    const seed = SEEDS[preset];
    const interests = [INTERESTS[explore]];
    if (seed && explore >= 3) interests.push(seed.interest);
    const goals = [];
    if (explore >= 4) goals.push(`亲自走到${seed?.destination ?? '朋友提过的下一站'}`);
    if (adventure >= 4) goals.push(adventure >= 9 ? '独立完成一次尚无路线可循的远行' : '找个周末，把那个大胆的想法试一遍');
    let speech = '喜欢用日常见闻举例，说完会留一点停顿。';
    if (reason >= 3) speech = '聊到分歧，会讲讲自己的观察，再问对方怎么看。';
    if (reason >= 6) speech = '遇到分歧先问依据，把推想和见过的事实说清楚。';
    if (reason >= 9) speech = '讨论前先核对来历，逐项解释依据，也说清目前拿不准的地方。';
    if (rapport >= 4 && reason >= 3 && rapport >= reason - 1) speech = '先听对方在意什么，再一起找依据。';
    const greeting = rapport < 3 ? '碰巧路过，你这会儿方便说两句吗？' :
        (seed?.greeting ?? '又见面了。上回你说的那件小事，后来怎么样？');
    return {
        'profile.interests': interests, 'profile.goals': goals, 'profile.values': [VALUES[reason]],
        'profile.speechStyle': speech, 'profile.relationshipNotes': RELATIONSHIPS[rapport],
        'voice.proactive.idle_check_in': [greeting], 'profile.traits': [TRAITS[adventure]],
    };
}

export function personalitySuggestions(tuning, previousTuning) {
    const previous = previousTuning ? proposedFields(previousTuning) : {};
    return Object.entries(proposedFields(tuning))
        .filter(([path, value]) => JSON.stringify(value) !== JSON.stringify(previous[path]))
        .map(([path, value]) => ({ path, label: FIELD_LABELS[path], value }));
}

export function applyPersonalitySuggestions(manifest, suggestions, selectedPaths) {
    const result = structuredClone(manifest);
    const selected = new Set(selectedPaths);
    for (const { path, value } of suggestions) {
        if (!Object.hasOwn(FIELD_LABELS, path) || !selected.has(path)) continue;
        const parts = path.split('.');
        const field = parts.pop();
        let target = result;
        for (const part of parts) target = target[part];
        target[field] = structuredClone(value);
    }
    return result;
}

export function seedManifest(blankManifest, preset) {
    const tuning = makeTuning(preset);
    if (preset === 'blank') return structuredClone(blankManifest);
    const seed = SEEDS[preset];
    const suggestions = personalitySuggestions(tuning);
    const result = applyPersonalitySuggestions(blankManifest, suggestions, Object.keys(FIELD_LABELS));
    result.summary = seed.summary;
    result.profile.occupation = seed.occupation;
    result.profile.background = seed.background;
    return result;
}
