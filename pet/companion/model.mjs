// Pure state for the companion desktop page (no DOM, no I/O) so it can be unit-tested in Node.
// Turns are rebuilt from the relay's /events stream (or, on the custom-character desktop relay, from the page's own
// /api/chat calls); the journal is built from /history records and the named-life drawer from /api/life.

// Events replayed on (re)connect that are older than this are history, not something to animate.
export const REPLAY_GRACE_MS = 3000;
// Bubbles stay on screen this long after the last change, then fold into the badge.
export const BUBBLE_HOLD_MS = 16000;
export const MAX_BUBBLES = 3;

export function createTurnStore() {
    return { turns: new Map(), order: [] };
}

function ensureTurn(store, id, at) {
    let turn = store.turns.get(id);
    if (!turn) {
        turn = { id, you: '', text: '', emotion: null, proactive: false, status: 'waiting', innerOS: '', at: at ?? 0, replayed: false, registration: '' };
        store.turns.set(id, turn);
        store.order.push(id);
    }
    return turn;
}

/**
 * Apply one relay event. Returns the affected turn (or null when the event does not belong to a turn).
 * `now` is injected for tests; events older than REPLAY_GRACE_MS are marked as replayed.
 */
export function applyEvent(store, event, now = Date.now()) {
    if (!event || typeof event !== 'object') return null;
    if (event.type === 'presentation') {
        // Inner OS arrives on the presentation channel as a thought result; attach it to the newest open turn.
        const thought = event.event?.type === 'thought' ? event.event.result : null;
        if (!thought?.innerOS) return null;
        const open = [...store.order].reverse().map(id => store.turns.get(id)).find(turn => turn.status !== 'done');
        const target = open ?? store.turns.get(store.order.at(-1));
        if (target) target.innerOS = String(thought.innerOS);
        return target ?? null;
    }
    if (event.turn === undefined || event.turn === null) return null;
    const turn = ensureTurn(store, event.turn, event.at);
    if (event.at && now - event.at > REPLAY_GRACE_MS) turn.replayed = true;
    switch (event.type) {
        case 'user':
            turn.you = typeof event.text === 'string' ? event.text : '';
            if (event.proactive) turn.proactive = true;
            if (event.shareRequested) turn.registration = 'pending';
            break;
        case 'thinking':
            if (turn.status === 'waiting') turn.status = 'thinking';
            break;
        case 'start':
            turn.status = 'streaming';
            if (event.emotion) turn.emotion = event.emotion;
            if (event.proactive) turn.proactive = true;
            break;
        case 'delta':
            turn.status = 'streaming';
            turn.text += event.text ?? '';
            break;
        case 'end': {
            const full = event.text ?? '';
            // The final text wins; the stream may have carried only a checked prefix.
            turn.text = full || turn.text;
            if (turn.registration === 'pending') turn.registration = event.sharedItem ? 'marked' : '';
            if (event.emotion) turn.emotion = event.emotion;
            turn.status = 'done';
            break;
        }
        case 'error':
            turn.registration = '';
            turn.text = event.text ?? '';
            turn.status = 'error';
            break;
        case 'cancel':
            turn.status = 'cancelled';
            break;
        case 'silent':
            turn.status = 'silent';
            break;
        default:
            return null;
    }
    return turn;
}

/** Turns worth showing as bubbles: live (not replayed), with something to say. */
export function bubbleTurns(store, limit = MAX_BUBBLES) {
    return store.order
        .map(id => store.turns.get(id))
        .filter(turn => !turn.replayed && (turn.text || turn.you || ['thinking', 'streaming'].includes(turn.status)) && !['cancelled', 'silent'].includes(turn.status))
        .slice(-limit);
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

export function dayKey(time) {
    const date = new Date(time);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function dayLabel(time, now = Date.now()) {
    const date = new Date(time);
    const base = `${date.getMonth() + 1}月${date.getDate()}日 周${WEEKDAYS[date.getDay()]}`;
    if (dayKey(time) === dayKey(now)) return `${base} · 今天`;
    if (dayKey(time) === dayKey(now - 86400000)) return `${base} · 昨天`;
    return date.getFullYear() === new Date(now).getFullYear() ? base : `${date.getFullYear()}年${base}`;
}

/**
 * Group /history records (newest first, as the relay returns them) into days, oldest day first,
 * each day's entries oldest first. Records without any text are dropped.
 */
export function groupByDay(records, now = Date.now()) {
    const days = new Map();
    const sorted = [...records]
        .filter(record => (record.userText ?? '').trim() || (record.assistantText ?? '').trim())
        .sort((a, b) => a.createdAt - b.createdAt);
    for (const record of sorted) {
        const key = dayKey(record.createdAt);
        if (!days.has(key)) days.set(key, { key, label: dayLabel(record.createdAt, now), today: key === dayKey(now), entries: [] });
        days.get(key).entries.push(record);
    }
    return [...days.values()];
}

/** Text for a history record whose reply is missing, matching the old overlay's wording. */
export function replyPlaceholder(status) {
    return { pending: '回复中…', interrupted: '上次回复中断了', error: '这次没能回复', unanswered: '' }[status] ?? '';
}

export const EMOTION_LABELS = Object.freeze({
    neutral: '平静', curious: '好奇', thinking: '在想', smug: '得意', panic: '慌张', stubborn: '嘴硬',
    serious: '认真', worried: '担心', crying: '难过', disgust: '嫌弃',
});

/**
 * Window size the page asks the shell for. Compact leaves room for bubbles above and the composer beside her;
 * expanded fits the journal next to her (she overlaps the book edge by `overlap`). Sizes are for the scene; in the
 * shell the window adds a transparent gutter on her outer side and below her so the right-click ring can open
 * around the cursor anywhere on her (see RADIAL).
 */
export const LAYOUT = Object.freeze({
    character: { width: 270, height: 320 },
    mini: { width: 72, height: 72 },
    compact: { width: 640, height: 560 },
    journal: { width: 470, overlap: 46, maxHeight: 660 },
    expanded: { width: 740, height: 700 },
});

// Right-click ring: buttons sit on an ellipse centred on the click point, first one at the top, then clockwise,
// so the cursor stays in the middle of a symmetric ring. Radii keep neighbours one button apart; near a window edge
// the whole ring shifts just enough to stay inside, keeping its shape.
export const RADIAL = Object.freeze({ buttonWidth: 84, buttonHeight: 32, radiusX: 104, radiusY: 58, margin: 6 });

// Room the ring needs on each side of the cursor; the shell window keeps this much gutter around her.
export const RING_GUTTER = Object.freeze({
    x: RADIAL.radiusX + RADIAL.buttonWidth / 2 + RADIAL.margin,
    y: RADIAL.radiusY + RADIAL.buttonHeight / 2 + RADIAL.margin,
});

export function surfaceRequest(mode, { gutter = false } = {}) {
    if (mode === 'mini') return { mode, ...LAYOUT.mini, characterWidth: LAYOUT.mini.width };
    mode = mode === 'expanded' ? 'expanded' : 'compact';
    const size = LAYOUT[mode];
    const extra = gutter ? RING_GUTTER : { x: 0, y: 0 };
    const request = { mode, width: size.width + extra.x, height: size.height + extra.y, characterWidth: LAYOUT.character.width };
    return gutter ? { ...request, gutterX: extra.x, gutterY: extra.y } : request;
}

const MINI_PREVIEW_LENGTH = 40;
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });

export function miniPreview(text) {
    const characters = [];
    for (const { segment } of graphemes.segment(text.trim().replace(/\s+/gu, ' '))) {
        if (characters.length === MINI_PREVIEW_LENGTH) return characters.slice(0, -1).join('') + '…';
        characters.push(segment);
    }
    return characters.join('');
}

/**
 * Place the ring around `point`. `area` is where it may be drawn, in client pixels: either {width, height} (the
 * window) or {left, top, right, bottom} (the window clipped to the visible screen).
 */
export function radialLayout(count, point, area) {
    const { buttonWidth, buttonHeight, radiusX, radiusY, margin } = RADIAL;
    const offsets = Array.from({ length: count }, (_, index) => {
        if (count === 1) return { x: 0, y: -radiusY };
        const angle = -Math.PI / 2 + index * 2 * Math.PI / count;
        return { x: Math.cos(angle) * radiusX, y: Math.sin(angle) * radiusY };
    });
    const halfW = buttonWidth / 2;
    const halfH = buttonHeight / 2;
    const minX = Math.min(...offsets.map(item => item.x)) - halfW;
    const maxX = Math.max(...offsets.map(item => item.x)) + halfW;
    const minY = Math.min(...offsets.map(item => item.y)) - halfH;
    const maxY = Math.max(...offsets.map(item => item.y)) + halfH;
    const { left = 0, top = 0, right = area.width, bottom = area.height } = area;
    const clamp = (value, low, high) => low > high ? (low + high) / 2 : Math.min(high, Math.max(low, value));
    const center = {
        x: clamp(point.x, left + margin - minX, right - margin - maxX),
        y: clamp(point.y, top + margin - minY, bottom - margin - maxY),
    };
    return { center, buttons: offsets.map(offset => ({ x: Math.round(offset.x), y: Math.round(offset.y) })) };
}

// ---------- named-life records (custom-character desktop relay only) ----------

const WORLD_NAMES = Object.freeze({ desktop: '桌面', 'probably-stolen': '当铺' });
const KIND_LABELS = Object.freeze({ promise: '约定', marker: '标记', receipt: '成交', memory: '聊天' });

/** What the next message can be registered as at this entry: a promise in the shop, a marker on the desktop. */
export function shareKind(entry) {
    return entry === 'probably-stolen' ? 'promise' : 'marker';
}

export function shareLabel(entry) {
    return entry === 'probably-stolen' ? '把这条消息登记为约定，允许桌面读回' : '把这条消息登记为可跨入口读取的标记';
}

/**
 * Display data for one /api/life item: a kind chip, and an origin chip when it was carried over from the other entry
 * (the "return" marker: a shop promise read on the desktop, or a desktop marker read back in the shop).
 */
export function lifeItemView(item, entry) {
    const kind = Object.hasOwn(KIND_LABELS, item?.kind) ? item.kind : 'memory';
    const world = item?.sourceWorld;
    const carried = Boolean(world && entry && world !== entry);
    return {
        kind, label: KIND_LABELS[kind], text: String(item?.text ?? ''),
        origin: carried ? `从${WORLD_NAMES[world] ?? '另一入口'}带回` : '',
    };
}

/** Case-insensitive text filter for the life drawer; the journal's search box drives both pages. */
export function filterLifeItems(items, query) {
    const needle = String(query ?? '').trim().toLowerCase();
    if (!needle) return [...items];
    return items.filter(item => String(item?.text ?? '').toLowerCase().includes(needle));
}
