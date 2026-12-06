import assert from 'node:assert/strict';
import test from 'node:test';
import {
    RADIAL, REPLAY_GRACE_MS, RING_GUTTER, applyEvent, bubbleTurns, createTurnStore, dayLabel, filterLifeItems, groupByDay, lifeItemView, radialLayout,
    miniPreview, replyPlaceholder, shareKind, shareLabel, surfaceRequest,
} from '../companion/model.mjs';

const NOW = new Date(2026, 11, 5, 21, 30).getTime();

test('a streamed turn collects the user line, emotion, deltas and final text', () => {
    const store = createTurnStore();
    applyEvent(store, { type: 'user', turn: 1, text: '今天有点累', at: NOW }, NOW);
    applyEvent(store, { type: 'thinking', turn: 1, at: NOW }, NOW);
    assert.equal(store.turns.get(1).status, 'thinking');
    applyEvent(store, { type: 'start', turn: 1, emotion: 'worried', at: NOW }, NOW);
    applyEvent(store, { type: 'delta', turn: 1, text: '又熬', at: NOW }, NOW);
    applyEvent(store, { type: 'delta', turn: 1, text: '夜了？', at: NOW }, NOW);
    assert.equal(store.turns.get(1).text, '又熬夜了？');
    applyEvent(store, { type: 'end', turn: 1, text: '又熬夜了？早点睡。', at: NOW }, NOW);
    const turn = store.turns.get(1);
    assert.deepEqual([turn.you, turn.text, turn.emotion, turn.status], ['今天有点累', '又熬夜了？早点睡。', 'worried', 'done']);
});

test('an end event without text keeps the streamed text', () => {
    const store = createTurnStore();
    applyEvent(store, { type: 'delta', turn: 2, text: '嗯。', at: NOW }, NOW);
    applyEvent(store, { type: 'end', turn: 2, at: NOW }, NOW);
    assert.equal(store.turns.get(2).text, '嗯。');
});

test('proactive turns are flagged from either the user or the start event', () => {
    const store = createTurnStore();
    applyEvent(store, { type: 'start', turn: 3, proactive: true, emotion: 'curious', at: NOW }, NOW);
    assert.equal(store.turns.get(3).proactive, true);
});

test('replayed events older than the grace period never become bubbles', () => {
    const store = createTurnStore();
    const old = NOW - REPLAY_GRACE_MS - 1;
    applyEvent(store, { type: 'user', turn: 4, text: '旧话', at: old }, NOW);
    applyEvent(store, { type: 'end', turn: 4, text: '旧回复', at: old }, NOW);
    applyEvent(store, { type: 'user', turn: 5, text: '新话', at: NOW }, NOW);
    assert.deepEqual(bubbleTurns(store).map(turn => turn.id), [5]);
});

test('cancelled and silent turns are not shown; only the last three bubbles remain', () => {
    const store = createTurnStore();
    for (let id = 10; id < 15; id++) applyEvent(store, { type: 'end', turn: id, text: `第${id}句`, at: NOW }, NOW);
    applyEvent(store, { type: 'user', turn: 15, text: '打断', at: NOW }, NOW);
    applyEvent(store, { type: 'cancel', turn: 15, at: NOW }, NOW);
    applyEvent(store, { type: 'silent', turn: 16, at: NOW }, NOW);
    assert.deepEqual(bubbleTurns(store).map(turn => turn.id), [12, 13, 14]);
});

test('inner OS from the presentation channel attaches to the open turn', () => {
    const store = createTurnStore();
    applyEvent(store, { type: 'end', turn: 20, text: '好。', at: NOW }, NOW);
    applyEvent(store, { type: 'start', turn: 21, at: NOW }, NOW);
    applyEvent(store, { type: 'presentation', event: { type: 'thought', result: { innerOS: '其实很开心。' } } }, NOW);
    assert.equal(store.turns.get(21).innerOS, '其实很开心。');
    assert.equal(store.turns.get(20).innerOS, '');
    assert.equal(applyEvent(store, { type: 'presentation', event: { type: 'overlay', state: 'idle' } }, NOW), null);
});

test('events without a turn and unknown types are ignored', () => {
    const store = createTurnStore();
    assert.equal(applyEvent(store, { type: 'end', text: 'x' }, NOW), null);
    assert.equal(applyEvent(store, null, NOW), null);
    assert.equal(applyEvent(store, { type: 'mystery', turn: 1 }, NOW), null);
});

test('history groups into days, oldest day first, entries in time order, empty rows dropped', () => {
    const day = 86400000;
    const records = [
        { userText: '今天第二句', assistantText: '嗯', createdAt: NOW, status: 'complete' },
        { userText: '今天第一句', assistantText: '在', createdAt: NOW - 3600000, status: 'complete' },
        { userText: '', assistantText: '', createdAt: NOW - 100, status: 'silent' },
        { userText: '昨天', assistantText: '好', createdAt: NOW - day, status: 'complete' },
    ];
    const days = groupByDay(records, NOW);
    assert.deepEqual(days.map(item => item.label), ['12月4日 周五 · 昨天', '12月5日 周六 · 今天']);
    assert.deepEqual(days[1].entries.map(item => item.userText), ['今天第一句', '今天第二句']);
    assert.equal(days[1].today, true);
});

test('day labels include the year only for other years', () => {
    assert.equal(dayLabel(new Date(2025, 0, 2).getTime(), NOW), '2025年1月2日 周四');
    assert.equal(dayLabel(new Date(2026, 10, 30).getTime(), NOW), '11月30日 周一');
});

test('placeholders and surface requests', () => {
    assert.equal(replyPlaceholder('interrupted'), '上次回复中断了');
    assert.equal(replyPlaceholder('complete'), '');
    assert.deepEqual(surfaceRequest('expanded'), { mode: 'expanded', width: 740, height: 700, characterWidth: 270 });
    assert.deepEqual(surfaceRequest('anything'), { mode: 'compact', width: 640, height: 560, characterWidth: 270 });
    assert.deepEqual(surfaceRequest('mini', { gutter: true }), { mode: 'mini', width: 72, height: 72, characterWidth: 72 });
    assert.deepEqual(RING_GUTTER, { x: 152, y: 80 });
    assert.deepEqual(surfaceRequest('compact', { gutter: true }), { mode: 'compact', width: 792, height: 640, characterWidth: 270, gutterX: 152, gutterY: 80 });
});

test('mini previews flatten line breaks and truncate whole visible characters', () => {
    const family = '👩‍👩‍👦';
    assert.equal(miniPreview('   潮水\n 又来了。 '), '潮水 又来了。');
    assert.equal(miniPreview(family.repeat(40)), family.repeat(40));
    assert.equal(miniPreview(family.repeat(41)), family.repeat(39) + '…');
});

test('radial menu buttons never overlap and stay inside the window, even at the edges', () => {
    const { buttonWidth: width, buttonHeight: height } = RADIAL;
    const viewport = { width: 640, height: 560 };
    for (const count of [2, 3, 4, 5]) {
        for (const point of [{ x: 320, y: 280 }, { x: 5, y: 5 }, { x: 635, y: 5 }, { x: 5, y: 555 }, { x: 635, y: 555 }]) {
            const { center, buttons } = radialLayout(count, point, viewport);
            const rects = buttons.map(({ x, y }) => ({ left: center.x + x - width / 2, top: center.y + y - height / 2 }));
            for (const rect of rects) {
                assert.ok(rect.left >= 0 && rect.left + width <= viewport.width, `inside horizontally (${count} at ${point.x},${point.y})`);
                assert.ok(rect.top >= 0 && rect.top + height <= viewport.height, `inside vertically (${count} at ${point.x},${point.y})`);
            }
            for (let a = 0; a < rects.length; a++) {
                for (let b = a + 1; b < rects.length; b++) {
                    const apart = Math.abs(rects[a].left - rects[b].left) >= width || Math.abs(rects[a].top - rects[b].top) >= height;
                    assert.ok(apart, `buttons ${a} and ${b} overlap with ${count} items at ${point.x},${point.y}`);
                }
            }
        }
    }
});

test('radial menu is centred on the click point and symmetric when there is room', () => {
    for (const count of [2, 3, 4]) {
        const point = { x: 320, y: 280 };
        const { center, buttons } = radialLayout(count, point, { width: 640, height: 560 });
        assert.deepEqual(center, point);
        assert.deepEqual(buttons[0], { x: 0, y: -RADIAL.radiusY }, 'first button straight above the cursor');
        const sum = buttons.reduce((acc, item) => ({ x: acc.x + item.x, y: acc.y + item.y }), { x: 0, y: 0 });
        assert.ok(Math.abs(sum.x) <= 1 && Math.abs(sum.y) <= 1, `ring of ${count} is balanced around the cursor`);
        const mirrored = buttons.map(item => `${-item.x},${item.y}`).sort();
        assert.deepEqual(mirrored, buttons.map(item => `${item.x},${item.y}`).sort(), `ring of ${count} is left-right symmetric`);
    }
});

test('the ring gutter is enough to centre the ring on any point of her, and screen clipping shifts it', () => {
    // Shell compact window: scene 640x560 plus gutter; she stands in the scene's bottom-right corner.
    const area = { width: 640 + RING_GUTTER.x, height: 560 + RING_GUTTER.y };
    for (const point of [{ x: 640, y: 240 }, { x: 640, y: 560 }, { x: 370, y: 560 }]) {
        assert.deepEqual(radialLayout(4, point, area).center, point);
    }
    // Same click with the screen edge right at her outer side: the ring moves inward just enough.
    const clipped = radialLayout(4, { x: 640, y: 300 }, { left: 0, top: 0, right: 640, bottom: area.height });
    assert.equal(clipped.center.x, 640 - RING_GUTTER.x);
    assert.equal(clipped.center.y, 300);
});

test('desktop registration stays pending until the relay confirms a shared item', () => {
    const store = createTurnStore();
    for (const [id, reply, expected] of [
        [1, { type: 'end', sharedItem: { id: 'promise-1' } }, 'marked'],
        [2, { type: 'end' }, ''],
        [3, { type: 'error' }, ''],
    ]) {
        const turn = applyEvent(store, { type: 'user', turn: id, text: '约好周五', shareRequested: true });
        assert.equal(turn.registration, 'pending');
        applyEvent(store, { ...reply, turn: id });
        assert.equal(turn.registration, expected);
    }
});

test('life items: share kind per entry, kind chips, carried-over origin and search', () => {
    assert.equal(shareKind('probably-stolen'), 'promise');
    assert.equal(shareKind('desktop'), 'marker');
    assert.match(shareLabel('probably-stolen'), /约定/);
    assert.match(shareLabel('desktop'), /标记/);
    assert.deepEqual(lifeItemView({ kind: 'promise', sourceWorld: 'probably-stolen', text: '周五还灯' }, 'desktop'),
        { kind: 'promise', label: '约定', text: '周五还灯', origin: '从当铺带回' });
    assert.deepEqual(lifeItemView({ kind: 'marker', sourceWorld: 'desktop', text: '蓝色回形针' }, 'probably-stolen').origin, '从桌面带回');
    assert.equal(lifeItemView({ kind: 'receipt', sourceWorld: 'probably-stolen', text: '台灯' }, 'probably-stolen').origin, '');
    assert.equal(lifeItemView({ kind: 'weird', text: 1 }, 'desktop').label, '聊天');
    const items = [{ text: 'Blue Clip' }, { text: '台灯' }];
    assert.deepEqual(filterLifeItems(items, ' blue '), [items[0]]);
    assert.deepEqual(filterLifeItems(items, ''), items);
});
