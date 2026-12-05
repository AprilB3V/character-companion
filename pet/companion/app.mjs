// Companion desktop page: compact "buddy" (portrait + bubbles + composer) and expanded "journal" in one window.
// Data comes only from the relay (/events, /history, /api/chat, /api/status); nothing here is mocked.
import { createStage } from './stage.mjs';
import {
    BUBBLE_HOLD_MS, EMOTION_LABELS, applyEvent, bubbleTurns, createTurnStore, groupByDay, radialLayout, replyPlaceholder, RING_GUTTER, surfaceRequest,
} from './model.mjs';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const NAME = params.get('name') || '鲸鲸';
const BINDING = 'jingjing';
const CHARS_PER_SECOND = 28;
const shell = window.jingjingShell ?? null;

const store = createTurnStore();
const shown = new Map();
let surface = 'compact';
let side = params.get('side') === 'left' ? 'left' : 'right';
let stage = null;
let collapseTimer = null;
let typingTimer = null;
let thoughtTimer = null;
let historyRecords = [];
let historyRevision = 0;
let sending = false;
let modelReady = true;
let lastHit = null;

document.title = NAME;
$('name').textContent = NAME;
$('journalTitle').textContent = `和${NAME}的交换日记`;
$('input').placeholder = `跟${NAME}说…`;
$('journalInput').placeholder = `写给${NAME}…（Enter 交给她）`;
$('loading').style.backgroundImage = 'url(/assets/jingjing-avatar.png)';
applySide(side);

// ---------- shell bridge (no-op in a plain browser tab) ----------
function applySide(value) {
    side = value === 'left' ? 'left' : 'right';
    document.body.classList.toggle('side-left', side === 'left');
}
if (shell) {
    shell.onState(state => {
        if (state.side) applySide(state.side);
        if (state.surface && state.surface !== surface) setSurface(state.surface, { fromShell: true });
    });
    shell.onRequest?.(request => {
        if (request === 'expand') setSurface('expanded');
        if (request === 'collapse') setSurface('compact');
    });
    // The shell window carries a transparent gutter beside and below her so the ring can open around the cursor.
    document.body.style.setProperty('--gutter-x', RING_GUTTER.x + 'px');
    document.body.style.setProperty('--gutter-y', RING_GUTTER.y + 'px');
    shell.send('state');
    shell.send('surface', surfaceRequest('compact', { gutter: true }));
}

// Per-pixel click-through: tell the shell whether the pointer is over her or over any UI.
function reportHit(event) {
    if (!shell) return;
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const overUi = Boolean(target?.closest('.bubble, #badge, #composer:not(.closed), #journal:not(.closed), #radial:not([hidden]) button, #thought'));
    const overHer = stage ? stage.hit(event.clientX, event.clientY) : Boolean(target?.closest('#loading'));
    const hit = overUi || overHer;
    if (hit !== lastHit) { lastHit = hit; shell.send('hit', hit); }
}
document.addEventListener('mousemove', reportHit, { passive: true });

// ---------- surfaces ----------
function setSurface(mode, { fromShell = false, focus = true } = {}) {
    surface = mode === 'expanded' ? 'expanded' : 'compact';
    const expanded = surface === 'expanded';
    document.body.classList.toggle('expanded', expanded);
    $('journal').classList.toggle('closed', !expanded);
    $('journal').setAttribute('aria-hidden', String(!expanded));
    if (!fromShell) shell?.send('surface', surfaceRequest(surface, { gutter: true }));
    if (expanded) {
        openComposer(false);
        stage?.react('smug', 700);
        refreshHistory({ toBottom: true });
        if (focus) setTimeout(() => $('journalInput').focus(), 250);
    } else {
        renderBubbles();
        armCollapse();
    }
}

function openComposer(open = true) {
    if (surface === 'expanded' && open) return;
    $('composer').classList.toggle('closed', !open);
    document.body.classList.toggle('composing', open);
    if (open) setTimeout(() => $('input').focus(), 40);
}

// ---------- bubbles ----------
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function visibleText(turn) {
    return [...turn.text].slice(0, shown.get(turn.id) ?? 0).join('');
}

function renderBubbles() {
    if (surface === 'expanded') return;
    const turns = bubbleTurns(store);
    $('stack').replaceChildren(...turns.map((turn, index) => {
        const latest = index === turns.length - 1;
        const bubble = el('div', 'bubble' + (latest ? ' latest' : ' old') + (turn.proactive ? ' proactive' : '') + (turn.status === 'error' ? ' error' : ''));
        if (turn.you && !turn.proactive) bubble.append(el('span', 'echo', turn.you));
        if (turn.proactive) bubble.append(el('span', 'tag-proactive', '她先开口'));
        const text = visibleText(turn);
        if (!text && ['waiting', 'thinking', 'streaming'].includes(turn.status)) bubble.append(el('span', 'dots', '···'));
        else bubble.append(el('span', (shown.get(turn.id) ?? 0) < [...turn.text].length || turn.status === 'streaming' ? 'typing' : '', text));
        if (latest && turn.status === 'done' && (shown.get(turn.id) ?? 0) >= [...turn.text].length) {
            const more = el('button', 'more', '已写进日记 · 摊开看 📖');
            more.type = 'button';
            more.onclick = () => setSurface('expanded');
            bubble.append(more);
        }
        return bubble;
    }));
    $('stack').hidden = false;
    $('badge').hidden = true;
}

function armCollapse() {
    clearTimeout(collapseTimer);
    collapseTimer = setTimeout(() => {
        if (surface === 'expanded' || document.activeElement === $('input')) return armCollapse();
        const count = bubbleTurns(store).length;
        $('stack').hidden = true;
        $('badge').textContent = `💬 ${count} · 日记`;
        $('badge').hidden = count === 0;
    }, BUBBLE_HOLD_MS);
}

// Reveal streamed text at a readable pace; the mouth moves while characters are still coming out.
function tickTyping() {
    let pending = false;
    for (const id of store.order) {
        const turn = store.turns.get(id);
        if (turn.replayed) { shown.set(id, [...turn.text].length); continue; }
        const total = [...turn.text].length;
        const current = shown.get(id) ?? 0;
        if (current < total) {
            const backlog = total - current;
            shown.set(id, Math.min(total, current + Math.max(1, Math.round(backlog / 24))));
            pending = true;
        }
    }
    if (pending) {
        stage?.talk(160);
        renderBubbles();
        updateLiveEntry();
        typingTimer = setTimeout(tickTyping, 1000 / CHARS_PER_SECOND);
    } else {
        typingTimer = null;
        renderBubbles();
        updateLiveEntry();
    }
}
const startTyping = () => { if (!typingTimer) typingTimer = setTimeout(tickTyping, 1000 / CHARS_PER_SECOND); };

// ---------- events ----------
function onRelayEvent(event) {
    const turn = applyEvent(store, event);
    if (!turn) return;
    if (turn.replayed) { shown.set(turn.id, [...turn.text].length); return; }
    if (event.type === 'user' && turn.you) stage?.setState('thinking');
    if (event.type === 'thinking') { stage?.setState('thinking'); stage?.setEmotion('thinking'); }
    if (event.type === 'start' || event.type === 'end') {
        if (turn.emotion) { stage?.setEmotion(turn.emotion); setMood(turn.emotion); }
    }
    if (event.type === 'start' && turn.proactive) stage?.react('curious', 600);
    if (['cancel', 'silent'].includes(event.type)) stage?.setState('idle');
    if (event.type === 'presentation' && turn.innerOS && surface === 'compact') showThought(turn.innerOS);
    if (['end', 'error', 'cancel', 'silent'].includes(event.type)) refreshHistory();
    startTyping();
    renderBubbles();
    updateLiveEntry();
    armCollapse();
}

function showThought(text) {
    $('thought').textContent = text;
    $('thought').hidden = false;
    clearTimeout(thoughtTimer);
    thoughtTimer = setTimeout(() => { $('thought').hidden = true; }, 5000);
}

function setMood(emotion) {
    $('mood').textContent = EMOTION_LABELS[emotion] ?? '';
}

function connectEvents() {
    const source = new EventSource('/events?presentation=1');
    source.onmessage = message => {
        try { onRelayEvent(JSON.parse(message.data)); } catch { /* malformed frame */ }
    };
    // EventSource reconnects by itself (retry: 2000 from the relay) and resumes from Last-Event-ID.
}

// ---------- status ----------
async function refreshStatus() {
    try {
        const response = await fetch('/api/status', { headers: { 'X-Companion-Binding': BINDING }, cache: 'no-store' });
        const status = await response.json();
        $('offline').hidden = status.model?.mode !== 'demo';
        modelReady = status.model ? Boolean(status.model.ready) : true;
        const problem = !modelReady ? '还没有配置模型，先在设置里填好，再回来找她。'
            : status.cl && !status.cl.connected ? `暂时连不上${NAME}的记忆服务，稍后再试。` : '';
        showNotice(problem);
    } catch {
        showNotice(`暂时连不上${NAME}，稍后再试。`);
    }
}

function showNotice(text) {
    for (const id of ['notice', 'jnotice']) { $(id).textContent = text; $(id).hidden = !text; }
}

// ---------- sending ----------
async function send(text, input) {
    text = text.trim();
    if (!text || sending) return;
    sending = true;
    for (const button of document.querySelectorAll('.send')) button.disabled = true;
    try {
        const response = await fetch('/api/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Companion-Binding': BINDING },
            body: JSON.stringify({ text, stream: true }),
        });
        const reply = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(reply.error || `${NAME}暂时没法回复。`);
        // Only clear what was sent; anything typed meanwhile stays.
        if (input.value.trim() === text) input.value = '';
        autoGrow();
        showNotice(reply.notice ?? '');
    } catch (error) {
        showNotice(error.message || `${NAME}暂时没法回复。`);
    } finally {
        sending = false;
        for (const button of document.querySelectorAll('.send')) button.disabled = false;
    }
}

$('composer').addEventListener('submit', event => { event.preventDefault(); send($('input').value, $('input')); });
$('journalForm').addEventListener('submit', event => { event.preventDefault(); send($('journalInput').value, $('journalInput')); });
$('journalInput').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); send($('journalInput').value, $('journalInput')); }
});
function autoGrow() {
    const area = $('journalInput');
    area.style.height = 'auto';
    area.style.height = Math.min(110, area.scrollHeight) + 'px';
    // Only show a scrollbar once the text is taller than the box can grow.
    area.style.overflowY = area.scrollHeight > 110 ? 'auto' : 'hidden';
}
$('journalInput').addEventListener('input', () => { autoGrow(); stage?.setState($('journalInput').value ? 'listening' : 'idle'); });
$('input').addEventListener('focus', () => stage?.setState('listening'));
$('input').addEventListener('blur', () => stage?.setState('idle'));

// ---------- journal ----------
const pages = $('pages');
const atBottom = () => pages.scrollTop + pages.clientHeight >= pages.scrollHeight - 30;

async function refreshHistory({ toBottom = false } = {}) {
    if (surface !== 'expanded') return;
    const revision = ++historyRevision;
    try {
        const response = await fetch('/history?q=' + encodeURIComponent($('search').hidden ? '' : $('search').value.trim()), { cache: 'no-store' });
        const { conversations } = await response.json();
        if (revision !== historyRevision) return;
        historyRecords = conversations ?? [];
        renderJournal({ toBottom });
    } catch {
        showNotice('日记暂时打不开，稍后再试。');
    }
}

function time(record) {
    const date = new Date(record.createdAt);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function hersEntry(text, { proactive = false, innerOS = '', muted = false, live = false } = {}) {
    const entry = el('div', 'entry hers' + (muted ? ' muted' : ''));
    if (proactive) entry.append(el('span', 'proactive-note', '— 她先写的'));
    entry.append(el('span', 'who', NAME));
    entry.append(el('span', live ? 'body typing' : 'body', text));
    if (innerOS) entry.append(el('div', 'margin', innerOS));
    return entry;
}

function renderJournal({ toBottom = false } = {}) {
    const stick = toBottom || atBottom();
    const nodes = [];
    const searching = !$('search').hidden && $('search').value.trim();
    for (const day of groupByDay(historyRecords)) {
        nodes.push(el('div', 'day', day.label));
        for (const record of day.entries) {
            const userText = (record.userText ?? '').trim();
            if (userText) {
                const mine = el('div', 'entry mine');
                const who = el('span', 'who', '你写');
                who.append(el('time', '', time(record)));
                mine.append(who, userText);
                nodes.push(mine);
            }
            const reply = (record.assistantText ?? '').trim();
            if (reply) nodes.push(hersEntry(reply, { proactive: !userText }));
            else if (replyPlaceholder(record.status)) nodes.push(hersEntry(replyPlaceholder(record.status), { muted: true }));
        }
    }
    if (!nodes.length) nodes.push(el('p', 'empty', searching ? '没有找到这句话。' : `日记还是空的。\n跟${NAME}说点什么，这里就会有第一页。`));
    const live = el('div', 'live');
    live.id = 'liveEntries';
    nodes.push(live);
    pages.replaceChildren(...nodes);
    updateLiveEntry();
    if (stick) pages.scrollTop = pages.scrollHeight;
}

// Turns still in progress are not in /history yet; show them at the end of today's page.
function updateLiveEntry() {
    const live = $('liveEntries');
    if (!live || surface !== 'expanded') return;
    const stick = atBottom();
    const open = store.order.map(id => store.turns.get(id)).filter(turn => !turn.replayed && ['waiting', 'thinking', 'streaming'].includes(turn.status)
        || (turn.status === 'done' && (shown.get(turn.id) ?? 0) < [...turn.text].length));
    live.replaceChildren(...open.flatMap(turn => {
        const nodes = [];
        if (turn.you && !turn.proactive) {
            const mine = el('div', 'entry mine');
            mine.append(el('span', 'who', '你写'), turn.you);
            nodes.push(mine);
        }
        const text = visibleText(turn);
        nodes.push(hersEntry(text || '…', { proactive: turn.proactive, innerOS: turn.innerOS, live: true }));
        return nodes;
    }));
    if (stick) pages.scrollTop = pages.scrollHeight;
}

let searchTimer = null;
$('searchBtn').onclick = () => {
    const show = $('search').hidden;
    $('search').hidden = !show;
    $('searchBtn').setAttribute('aria-pressed', String(show));
    if (show) $('search').focus();
    else { $('search').value = ''; refreshHistory({ toBottom: true }); }
};
$('search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => refreshHistory({ toBottom: true }), 250); });
$('collapseBtn').onclick = () => setSurface('compact');
$('openJournal').onclick = () => setSurface('expanded');
$('badge').onclick = () => setSurface('expanded');

// ---------- pointer on her: click talks, double-click opens the journal, drag moves the window ----------
const canvas = $('stage');
let press = null;
let clickTimer = null;
canvas.addEventListener('pointerdown', event => {
    if (event.button !== 0 || (stage && !stage.hit(event.clientX, event.clientY))) return;
    press = { x: event.screenX, y: event.screenY, moved: false };
    canvas.setPointerCapture(event.pointerId);
    shell?.send('moveStart');
});
canvas.addEventListener('pointermove', event => {
    if (press && Math.hypot(event.screenX - press.x, event.screenY - press.y) > 5) press.moved = true;
});
canvas.addEventListener('pointerup', event => {
    if (!press) return;
    shell?.send('pointerEnd');
    const moved = press.moved || Math.hypot(event.screenX - press.x, event.screenY - press.y) > 5;
    press = null;
    if (moved) return;
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
        if (surface === 'expanded') setSurface('compact');
        else { stage?.react('curious', 800); openComposer($('composer').classList.contains('closed')); }
    }, 230);
});
canvas.addEventListener('dblclick', event => {
    if (stage && !stage.hit(event.clientX, event.clientY)) return;
    clearTimeout(clickTimer);
    setSurface(surface === 'expanded' ? 'compact' : 'expanded');
});
// Where the ring may be drawn: the window, clipped to the visible screen when running in the shell, so it only
// shifts away from the cursor at a real screen edge.
function ringArea() {
    const area = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    if (!shell || !Number.isFinite(screen.availLeft)) return area;
    return {
        left: Math.max(area.left, screen.availLeft - screenX),
        top: Math.max(area.top, screen.availTop - screenY),
        right: Math.min(area.right, screen.availLeft + screen.availWidth - screenX),
        bottom: Math.min(area.bottom, screen.availTop + screen.availHeight - screenY),
    };
}
canvas.addEventListener('contextmenu', event => {
    event.preventDefault();
    const items = [
        ['说话', () => { setSurface('compact'); openComposer(true); }],
        [surface === 'expanded' ? '合上日记' : '摊开日记', () => setSurface(surface === 'expanded' ? 'compact' : 'expanded')],
        ...(shell ? [['更多…', () => shell.send('menu')], ['藏起来', () => shell.send('hide')]] : []),
    ];
    const radial = $('radial');
    const { center, buttons } = radialLayout(items.length, { x: event.clientX, y: event.clientY }, ringArea());
    radial.style.left = center.x + 'px';
    radial.style.top = center.y + 'px';
    // Dot marks where the user clicked (differs from the centre only when the ring was shifted off an edge).
    radial.style.setProperty('--cursor-x', event.clientX - center.x + 'px');
    radial.style.setProperty('--cursor-y', event.clientY - center.y + 'px');
    radial.replaceChildren(...items.map(([label, action], index) => {
        const button = el('button', '', label);
        button.type = 'button';
        button.style.left = buttons[index].x + 'px';
        button.style.top = buttons[index].y + 'px';
        // Fan out from the centre of the ring.
        button.style.setProperty('--from-x', -buttons[index].x + 'px');
        button.style.setProperty('--from-y', -buttons[index].y + 'px');
        button.onclick = () => { radial.hidden = true; action(); };
        return button;
    }));
    radial.hidden = false;
});
document.addEventListener('pointerdown', event => { if (!event.target.closest('#radial')) $('radial').hidden = true; });
document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
        if (!$('radial').hidden) $('radial').hidden = true;
        else if (surface === 'expanded') setSurface('compact');
        else openComposer(false);
    }
    if (event.key === '/' && !event.target.closest('input, textarea')) {
        event.preventDefault();
        if (surface === 'expanded') $('journalInput').focus(); else openComposer(true);
    }
});

// ---------- start ----------
connectEvents();
refreshStatus();
setInterval(refreshStatus, 15000);
try {
    stage = await createStage(canvas);
    $('loading').hidden = true;
    stage.setEmotion('neutral');
} catch {
    // Portrait art failed to load: keep the avatar placeholder so she is still there to click.
    $('loading').style.animation = 'none';
}
window.__companion = { store, setSurface, send: text => send(text, surface === 'expanded' ? $('journalInput') : $('input')) };
