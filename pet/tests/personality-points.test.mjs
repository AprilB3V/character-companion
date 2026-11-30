import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCharacterCore } from '../launcher/character-core.mjs';
import {
    BANDS, PRESETS, POINT_TOTAL, applyPersonalitySuggestions, makeTuning, personalitySuggestions,
    rollTuning, seedManifest, validateTuning,
} from '../launcher/personality-points.mjs';

test('blank stays the Studio draft and the four authored starts are distinct valid packs', async () => {
    const core = await loadCharacterCore();
    const { manifest } = core.blankPack('小满', 'zh-CN');
    assert.deepEqual(seedManifest(manifest, 'blank'), manifest);
    const backgrounds = new Set();
    for (const { id } of PRESETS) {
        const pack = seedManifest(manifest, id);
        assert.deepEqual(core.validatePackManifest(pack), []);
        assert.equal(pack.id, manifest.id);
        assert.equal(pack.profile.name, '小满');
        assert.notEqual(pack.summary, manifest.summary);
        assert.deepEqual(pack.profile.contentBoundaries, manifest.profile.contentBoundaries);
        backgrounds.add(pack.profile.background);
    }
    assert.equal(backgrounds.size, 4);
    assert.equal(manifest.profile.occupation, '（待填写）');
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

test('a points transfer proposes only affected real fields and a manual edit survives unless adopted', async () => {
    const core = await loadCharacterCore();
    const before = makeTuning('scholar');
    const after = { ...before, points: [2, 5, 4, 1] };
    const manifest = seedManifest(core.blankPack('阿晚', 'zh-CN').manifest, 'scholar');
    manifest.profile.relationshipNotes = '手改的相处方式';
    manifest.profile.speechStyle = '手改的说话方式';
    const changes = personalitySuggestions(after, before);
    const paths = changes.map(change => change.path);
    assert.ok(paths.includes('profile.speechStyle'));
    assert.ok(paths.includes('profile.relationshipNotes'));
    assert.ok(!paths.includes('profile.goals'));
    assert.deepEqual(personalitySuggestions({ ...after, bandWeights: [0, 5, 2] }, after), []);
    assert.deepEqual(applyPersonalitySuggestions(manifest, changes, []), manifest);
    const used = applyPersonalitySuggestions(manifest, changes, ['profile.speechStyle']);
    assert.equal(used.profile.speechStyle, '先听对方在意什么，再一起找依据。');
    assert.equal(used.profile.relationshipNotes, '手改的相处方式');
    assert.equal(manifest.profile.speechStyle, '手改的说话方式');
    assert.deepEqual(core.validatePackManifest(used), []);
});
