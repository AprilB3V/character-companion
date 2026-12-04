import test from 'node:test';
import assert from 'node:assert/strict';
import geometry from '../shell/companion-geometry.cjs';

const area = { x: 0, y: 0, width: 1800, height: 1000 };
const bounds = { x: 1100, y: 400, width: 640, height: 560 };
const expanded = { width: 1000, height: 700 };

test('resize preserves either bottom corner and round trips', () => {
    for (const [side, initial, x] of [['right', bounds, 740], ['left', { ...bounds, x: 30 }, 30]]) {
        const result = geometry.layout(initial, side, 180, expanded, area);
        assert.deepEqual(result, { side, bounds: { x, y: 260, ...expanded } });
        assert.deepEqual(geometry.layout(result.bounds, side, 180, initial, area).bounds, initial);
    }
});

test('clamp edges, round pixels, constrain size to limits and available space', () => {
    assert.deepEqual(geometry.clampBounds({ x: 1700, y: -25, width: 400.7, height: 300.4 }, area), { x: 1399, y: 0, width: 401, height: 300 });
    assert.deepEqual(geometry.clampBounds({ x: 0, y: 0, width: 2000, height: 40 }, area), { x: 0, y: 0, width: 1600, height: 240 });
    assert.deepEqual(geometry.clampBounds({ x: 20, y: 80, width: 1700, height: 1500 }, { ...area, width: 800, height: 600 }), { x: 0, y: 0, width: 800, height: 600 });
});

test('character center decides side on negative-coordinate display; midpoint goes right', () => {
    const secondary = { ...area, x: -1800 };
    for (const [center, side] of [[-901, 'left'], [-900, 'right'], [-899, 'right']]) {
        assert.equal(geometry.layout({ ...bounds, x: center - 90 }, 'left', 180, bounds, secondary).side, side);
    }
});

test('flipping either way keeps character strip still', () => {
    for (const [from, to, x, nextX] of [['right', 'left', 100, 560], ['left', 'right', 1050, 590]]) {
        assert.deepEqual(geometry.layout({ ...bounds, x }, from, 180, bounds, area), { side: to, bounds: { ...bounds, x: nextX } });
    }
});
