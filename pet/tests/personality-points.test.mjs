import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCharacterCore } from '../launcher/character-core.mjs';
import {
    BANDS, PRESETS, POINT_TOTAL, makeTuning, personalitySeed, rollTuning, seedDescription, validateTuning,
} from '../launcher/personality-points.mjs';

test('blank creation carries no points, voice, demographic or backstory', async () => {
    const core = await loadCharacterCore();
    const { manifest } = core.blankPack('雾团', 'zh-CN');
    assert.deepEqual(core.validatePackManifest(manifest), []);
    assert.deepEqual(makeTuning().points, [0, 0, 0, 0]);
    assert.equal(personalitySeed(makeTuning()), null);
    assert.equal(seedDescription(null), '');
    assert.equal(manifest.profile.age, null);
    assert.equal(manifest.profile.occupation, '');
    assert.equal(manifest.profile.background, '');
    assert.equal(manifest.summary, '');
    assert.deepEqual(manifest.profile.goals, []);
    assert.ok(Object.values(manifest.voice.proactive).every(lines => !lines.length));
    const descriptions = PRESETS.map(({ id }) => seedDescription(personalitySeed(makeTuning(id))));
    assert.equal(new Set(descriptions).size, PRESETS.length);
    assert.doesNotMatch(descriptions.join(' '), /岁|职业|学者|店主|当铺|码头|长大|家乡/);
});

test('each preset and concentration samples every eligible ordered allocation equally, including tied leaders', () => {
    const all = [];
    for (let a = 0; a <= 12; a++) {
        for (let b = 0; b <= 12 - a; b++) {
            for (let c = 0; c <= 12 - a - b; c++) all.push([a, b, c, 12 - a - b - c]);
        }
    }
    assert.equal(all.length, 455);
    assert.equal(all.filter(points => Math.max(...points) >= 9).length, 80);
    for (const [preset, seed] of PRESETS.entries()) {
        for (const [band, range] of BANDS.entries()) {
            const tuning = makeTuning();
            tuning.presetWeights = PRESETS.map((_, index) => index === preset ? 2 : 0);
            tuning.bandWeights = BANDS.map((_, index) => index === band ? 0.25 : 0);
            const eligible = all.filter(points => {
                const peak = Math.max(...points);
                return points[preset] === peak && peak >= range.min && peak <= range.max;
            });
            const sampled = new Set();
            for (let i = 0; i < eligible.length; i++) {
                const draws = [0.5, 0.5, (i + 0.5) / eligible.length];
                const rolled = rollTuning(tuning, () => draws.shift());
                assert.equal(rolled.preset, seed.id);
                sampled.add(rolled.points.join(','));
            }
            assert.deepEqual(sampled, new Set(eligible.map(points => points.join(','))));
            assert.equal(tuning.preset, 'blank');
        }
    }
});

test('relative weights determine both draws and zero weights stay editable', () => {
    const tuning = makeTuning();
    tuning.presetWeights = [1, 3, 0, 0];
    for (const [presetDraw, preset, bandDraw, band] of [
        [0.24, 'traveler', 0.69, 0], [0.26, 'scholar', 0.71, 1], [0.99, 'scholar', 0.971, 2],
    ]) {
        const draws = [presetDraw, bandDraw, 0.55];
        const rolled = rollTuning(tuning, () => draws.shift());
        assert.equal(rolled.preset, preset);
        assert.ok(Math.max(...rolled.points) >= BANDS[band].min && Math.max(...rolled.points) <= BANDS[band].max);
    }
    tuning.presetWeights.fill(0);
    assert.deepEqual(validateTuning(tuning), tuning);
    assert.throws(() => rollTuning(tuning), /预设.*正权重/);
    tuning.presetWeights[0] = 1;
    tuning.bandWeights.fill(0);
    assert.throws(() => rollTuning(tuning), /集中程度.*正权重/);
    tuning.bandWeights[0] = -1;
    assert.throws(() => validateTuning(tuning), /非负/);
    for (const points of [[3, 3, 3, 2], [3, 3, 3, 4], [12.5, 0, 0, -0.5], [12]]) {
        assert.throws(() => validateTuning({ ...makeTuning(), points }), /12 点/);
    }
    for (const index of [0, 1, 2, 3]) {
        const points = PRESETS.map((_, i) => i === index ? POINT_TOTAL : 0);
        assert.deepEqual(validateTuning({ ...makeTuning(), points }).points, points);
    }
});

test('a seed snapshots only behavioral points and never changes its source recipe', () => {
    const recipe = makeTuning('scholar');
    const seed = personalitySeed(recipe);
    recipe.points[1] = 0;
    assert.deepEqual(seed, { preset: 'scholar', points: [2, 7, 2, 1] });
    assert.match(seedDescription(seed), /核对依据 7\/12/);
    assert.throws(() => personalitySeed({ preset: 'scholar', points: [0, 0, 0, 0] }), /12 点/);
});
