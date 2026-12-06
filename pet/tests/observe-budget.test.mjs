import assert from 'node:assert/strict';
import test from 'node:test';
import {
    applyFeedback, assessBudget, recordSpeech, recordThink, rollBudget, speakTendency,
} from '../observe-relay/budget.mjs';

const MINUTE = 60_000;
const NOW = new Date(2026, 11, 6, 12).getTime();
const OBSERVATION = { now: NOW, category: 'office', ocr: '设计', visionAllowed: true };
const speak = (state, turn = 'a', now = NOW) =>
    recordSpeech(state, { now, turn, category: 'office', random: () => 0.5 });

test('quiet flags, an in-flight reply, recent chats and private observations suppress both model calls', () => {
    for (const flag of ['fullscreen', 'game', 'meeting', 'microphone', 'typing']) {
        const result = assessBudget(null, { ...OBSERVATION, quiet: { [flag]: true } });
        assert.deepEqual(result, { canThink: false, wantImage: false, reason: 'quiet' });
    }
    for (const flags of [{ replying: true }, { skipped: '在聊天' }, { lastChatAt: NOW - 2 * MINUTE + 1 }]) {
        const result = assessBudget(null, { ...OBSERVATION, ...flags });
        assert.equal(result.canThink, false);
        assert.equal(result.wantImage, false);
    }
    assert.equal(assessBudget(null, { ...OBSERVATION, lastChatAt: NOW - 2 * MINUTE }).canThink, true);
});

test('speech cooldown samples jitter once per turn and the day stops at eight utterances', () => {
    assert.deepEqual(speakTendency({ random: () => 0.5 }), { minIntervalMin: 20, dailyMax: 8, jitter: 0.2 });
    assert.equal(speakTendency({ random: () => 0 }).minIntervalMin, 16);
    assert.equal(speakTendency({ random: () => 1 }).minIntervalMin, 24);
    const state = recordSpeech(null, { now: NOW, turn: 'a', category: 'office', random: () => 1 });
    assert.equal(assessBudget(state, { ...OBSERVATION, now: NOW + 24 * MINUTE - 1 }).canThink, false);
    assert.equal(assessBudget(state, { ...OBSERVATION, now: NOW + 24 * MINUTE }).canThink, true);
    let full = state;
    for (let index = 1; index < 8; index += 1) full = speak(full, String(index));
    assert.equal(assessBudget(full, { ...OBSERVATION, now: NOW + 60 * MINUTE }).reason, 'daily-limit');
});

test('thought and vision each keep their cooldown, vision requires permission and sparse text or a visual category', () => {
    const state = recordThink(null, { now: NOW, vision: true });
    assert.deepEqual([state.dailyThinks, state.dailyImages], [1, 1]);
    assert.equal(assessBudget(state, { ...OBSERVATION, now: NOW + 5 * MINUTE - 1 }).canThink, false);
    assert.deepEqual(assessBudget(state, { ...OBSERVATION, now: NOW + 5 * MINUTE }), {
        canThink: true, wantImage: false, reason: null,
    });
    const later = { ...OBSERVATION, now: NOW + 10 * MINUTE };
    assert.equal(assessBudget(state, later).wantImage, true);
    assert.equal(assessBudget(state, { ...later, visionAllowed: false }).wantImage, false);
    const dense = { ...later, ocr: '字'.repeat(40) };
    assert.equal(assessBudget(state, dense).wantImage, false);
    assert.equal(assessBudget(state, { ...dense, ocr: '字'.repeat(39) }).wantImage, true);
    for (const category of ['video', 'gaming', 'other']) assert.equal(assessBudget(state, { ...dense, category }).wantImage, true);
    assert.equal(assessBudget({ ...state, dailyImages: 30 }, later).wantImage, false);
    const textOnly = recordThink(state, { now: later.now });
    assert.deepEqual([textOnly.dailyThinks, textOnly.dailyImages, textOnly.lastImageAt], [2, 1, NOW]);
});

test('feedback changes cadence, respects the bounds, and hush blocks only the same category', () => {
    const base = speak(null);
    const feedback = (previous, value) => applyFeedback(previous, { now: NOW, turn: 'a', value });
    const hush = feedback(base, 'hush');
    assert.equal(hush.intervalMin, 40);
    assert.equal(feedback(base, 'ok').intervalMin, 16);
    assert.equal(feedback(base, 'ignored').intervalMin, 24);
    assert.equal(feedback(hush, 'hush').intervalMin, 40);
    const later = { ...OBSERVATION, now: NOW + 40 * MINUTE };
    assert.equal(assessBudget(hush, later).canThink, false);
    assert.equal(assessBudget(hush, { ...later, category: 'coding' }).canThink, true);
    assert.equal(feedback({ ...base, intervalMin: 200 }, 'hush').intervalMin, 240);
    assert.equal(feedback({ ...base, intervalMin: 11 }, 'ok').intervalMin, 10);
    assert.equal(base.intervalMin, 20);
});

test('a later explicit response replaces ignored feedback without consuming another pending turn', () => {
    const counted = applyFeedback(speak(null), { now: NOW, turn: 'a', value: 'ignored' });
    const next = speak(counted, 'b');
    const late = applyFeedback(next, { now: NOW, turn: 'a', category: 'office', previousValue: 'ignored', value: 'ok' });
    assert.equal(late.intervalMin, 16);
    assert.equal(late.pending.turn, 'b');
    assert.deepEqual(applyFeedback(late, { now: NOW, turn: 'a', category: 'office', previousValue: 'ok', value: 'hush' }), late);
});

test('midnight resets daily counters, halves deviation per elapsed day and preserves model cooldowns', () => {
    const midnight = new Date(2026, 11, 7).getTime();
    let state = recordSpeech(null, { now: midnight - 1, turn: 'a', category: 'office', random: () => 0.5 });
    state = recordThink(state, { now: midnight - 1, vision: true });
    state = applyFeedback(state, { now: midnight - 1, turn: 'a', value: 'hush' });
    const rolled = rollBudget(state, midnight);
    assert.deepEqual([rolled.dailyImages, rolled.dailySpoken, rolled.dailyThinks, rolled.intervalMin], [0, 0, 0, 30]);
    assert.deepEqual(rolled.mutedCategories, []);
    assert.equal(rolled.lastImageAt, midnight - 1);
    assert.equal(rolled.lastThinkAt, midnight - 1);
    assert.equal(assessBudget(rolled, { ...OBSERVATION, now: midnight }).wantImage, false);
    assert.equal(rollBudget(state, new Date(2026, 11, 8).getTime()).intervalMin, 25);
});
