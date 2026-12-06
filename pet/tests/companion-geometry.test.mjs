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

test('gutter: anchor names her corner, window grows outward and may hang off screen, flips keep her still', () => {
    const gutter = { x: 152, y: 80 };
    const size = { width: 792, height: 640 };
    // Right side at the screen corner: her corner stays inside, the gutter hangs past the right and bottom edges.
    const right = geometry.fromAnchor({ side: 'right', anchorX: 1800, anchorY: 1000 }, size, area, gutter);
    assert.deepEqual(right, { x: 1160, y: 440, width: 792, height: 640 });
    assert.deepEqual(geometry.anchor(right, 'right', gutter), { side: 'right', anchorX: 1800, anchorY: 1000 });
    const left = geometry.fromAnchor({ side: 'left', anchorX: 0, anchorY: 1000 }, size, area, gutter);
    assert.deepEqual(left, { x: -152, y: 440, width: 792, height: 640 });
    assert.deepEqual(geometry.characterStrip(left, 'left', 270, gutter), { ...left, x: 0, width: 270 });
    // Adding the gutter to a plain window keeps her where she was.
    const plain = { x: 1100, y: 400, width: 640, height: 560 };
    const grown = geometry.layout(plain, 'right', 270, size, area, undefined, gutter);
    assert.deepEqual(geometry.characterStrip(grown.bounds, grown.side, 270, gutter), { ...grown.bounds, x: 1470, width: 270 });
    assert.equal(grown.bounds.y + grown.bounds.height - gutter.y, 960);
    // Dragged to the left half and flipped: her strip does not move.
    const dragged = { ...right, x: 100 - (792 - 152 - 270) };
    const flipped = geometry.layout(dragged, 'right', 270, size, area, gutter, gutter);
    assert.equal(flipped.side, 'left');
    assert.equal(geometry.characterStrip(flipped.bounds, 'left', 270, gutter).x, 100);
});
