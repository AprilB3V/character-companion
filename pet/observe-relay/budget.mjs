const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BASE = Object.freeze({ minIntervalMin: 20, dailyMax: 8, jitter: 0.2 });

export function localDay(now) {
    const date = new Date(now);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

export function daysBetween(start, end) {
    return (Date.parse(end + 'T00:00:00Z') - Date.parse(start + 'T00:00:00Z')) / DAY;
}

// Sample once per spoken turn. Polling the budget must not reroll the interval.
export function speakTendency({ character, random = Math.random } = {}) {
    const factor = 1 + (2 * random() - 1) * BASE.jitter;
    return { minIntervalMin: BASE.minIntervalMin * factor, dailyMax: BASE.dailyMax, jitter: BASE.jitter };
}

export function rollBudget(state, now, tendency = BASE) {
    const day = localDay(now);
    if (!state?.day) {
        return {
            day, intervalMin: tendency.minIntervalMin, dailySpoken: 0, dailyThinks: 0, dailyImages: 0,
            lastSpokeAt: null, lastThinkAt: null, lastImageAt: null, jitterFactor: 1,
            mutedCategories: [], pending: null,
        };
    }
    const elapsed = daysBetween(state.day, day);
    if (elapsed <= 0) return { ...state };
    const intervalMin = tendency.minIntervalMin + (state.intervalMin - tendency.minIntervalMin) * 0.5 ** elapsed;
    return { ...state, day, intervalMin, dailySpoken: 0, dailyThinks: 0, dailyImages: 0, mutedCategories: [] };
}

function recent(at, now, minutes) {
    return at != null && now - at < minutes * MINUTE;
}

export function assessBudget(previous, observation, tendency = BASE) {
    const { now, quiet, replying, lastChatAt, category, ocr, visionAllowed, skipped } = observation;
    const state = rollBudget(previous, now, tendency);
    const interval = Math.max(10, Math.min(240, state.intervalMin * state.jitterFactor));
    let reason = null;
    if (skipped) reason = 'skipped';
    else if (Object.values(quiet ?? {}).some(value => value === true)) reason = 'quiet';
    else if (replying) reason = 'replying';
    else if (recent(lastChatAt, now, 2)) reason = 'recent-chat';
    else if (state.mutedCategories.includes(category)) reason = 'muted-category';
    else if (state.dailySpoken >= tendency.dailyMax) reason = 'daily-limit';
    else if (recent(state.lastSpokeAt, now, interval)) reason = 'interval';
    else if (recent(state.lastThinkAt, now, 5)) reason = 'think-interval';
    const sparse = Array.from(String(ocr ?? '').replace(/\s+/gu, '')).length < 40
        || ['video', 'gaming', 'other'].includes(category);
    const wantImage = !reason && visionAllowed === true && sparse
        && !recent(state.lastImageAt, now, 10) && state.dailyImages < 30;
    return { canThink: !reason, wantImage, reason };
}

export function recordThink(previous, { now, vision = false }) {
    const state = rollBudget(previous, now);
    return {
        ...state, lastThinkAt: now, dailyThinks: state.dailyThinks + 1,
        ...(vision ? { lastImageAt: now, dailyImages: state.dailyImages + 1 } : {}),
    };
}

export function recordSpeech(previous, { now, random, character, turn, category }) {
    const state = rollBudget(previous, now);
    return {
        ...state, lastSpokeAt: now, dailySpoken: state.dailySpoken + 1,
        jitterFactor: speakTendency({ character, random }).minIntervalMin / BASE.minIntervalMin,
        pending: { turn, category, at: now },
    };
}

export function applyFeedback(previous, { now, value, turn, category, previousValue }) {
    const state = rollBudget(previous, now);
    const pending = state.pending?.turn === turn;
    const historical = typeof category === 'string' && ['ok', 'hush'].includes(value)
        && [null, 'ignored'].includes(previousValue);
    if ((!pending && !historical) || ['ok', 'hush'].includes(previousValue)) return state;
    const factor = { ok: 0.8, hush: 2, ignored: 1.2 }[value];
    if (typeof factor !== 'number') return state;
    if (pending) category = state.pending.category;
    const mutedCategories = value === 'hush' && !state.mutedCategories.includes(category)
        ? [...state.mutedCategories, category] : state.mutedCategories;
    const previousInterval = previousValue === 'ignored' ? state.intervalMin / 1.2 : state.intervalMin;
    return {
        ...state, intervalMin: Math.min(240, Math.max(10, previousInterval * factor)),
        mutedCategories, pending: pending ? null : state.pending,
    };
}
