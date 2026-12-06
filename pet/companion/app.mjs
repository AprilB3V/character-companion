// The companion window hosts the mini whale, the compact buddy and the expanded journal.
// Both relays stream events. The desktop relay also uses the page's blocking /api/chat for player-initiated turns.
// Data comes only from the relay; nothing here is mocked.
import {
    BUBBLE_HOLD_MS, EMOTION_LABELS, applyEvent, bubbleTurns, createTurnStore, filterLifeItems, groupByDay, lifeItemView,
    miniPreview, radialLayout, replyPlaceholder, RING_GUTTER, shareKind, shareLabel, surfaceRequest,
} from './model.mjs';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const host = document.body.dataset;
const DESK = host.desk === '1';
// Screen observation as the shell reports it; chat turns pass it on so she knows whether she can see.
let observing = false;
const NAME = host.name || params.get('name') || '鲸鲸';
const BINDING = host.binding || 'jingjing';
const ENTRY = host.entry || '';
const ENTRY_NAME = host.entryName || '';
const SHOP = ENTRY === 'probably-stolen';
// Layered sprites exist only for Jingjing; other packs stand as a portrait card (or an initial when they have none).
const CARD = DESK && host.figure === 'card';
const AVATAR = DESK ? (host.portrait === '1' ? '/portrait' : '') : '/assets/jingjing-avatar.png';
const THEY = CARD ? 'TA' : '她';
const HEADERS = { 'X-Companion-Binding': BINDING };
const CHARS_PER_SECOND = 28;
const SWITCHED = '当前角色已切换，请重新打开浮窗。';
const shell = window.jingjingShell ?? null;

const store = createTurnStore();
const shown = new Map();
const bubbleNodes = new Map(); // turn id -> { node, body, key }
const liveNodes = new Map(); // turn id -> { mine, hers, body, key }
let surface = 'compact';
let side = params.get('side') === 'left' ? 'left' : 'right';
let stage = null;
let collapseTimer = null;
let dismissedTurn = null; // latest turn id when the user closed the bubble stack
let typingTimer = null;
let thoughtTimer = null;
let historyRecords = [];
let historyRevision = 0;
let sending = false;
let modelReady = true;
let lastHit = null;
let lastPointer = null;
let clickThrough = false;
let miniUnread = null;
let miniTimer = null;
let clickTimer = null;
let statusOnline = false;
let eventsOnline = DESK;
let eventSource = null;
// Desktop relay only.
let connected = !DESK;
let switched = false;
let namedLife = false;
let tab = 'diary';
let lifeItems = [];
let lifeRevision = 0;
let currentRun = null;
let deskTurns = 0;
let consentFromMini = false;
const observationJournal = DESK ? (await import('./observation-journal.mjs')).createObservationJournal({
    call, shell, isActive: () => namedLife && !switched && surface === 'expanded' && tab === 'observe',
}) : null;

if (!DESK) document.title = NAME;
$('name').textContent = NAME;
$('journalTitle').textContent = `和${NAME}的交换日记`;
$('journalSub').textContent = `写给${THEY}的话都会留在这里`;
$('input').placeholder = `跟${NAME}说…`;
$('journalInput').placeholder = `写给${NAME}…（Enter 交给${THEY}）`;
$('journalSend').textContent = `交给${THEY}`;
$('loading').style.backgroundImage = AVATAR ? `url(${AVATAR})` : 'none';
$('shareLabel').textContent = shareLabel(ENTRY);
$('shareToggle').title = shareLabel(ENTRY);
$('shareToggle').setAttribute('aria-label', shareLabel(ENTRY));
$('lifeNote').textContent = `${ENTRY_NAME || '此入口'}能看到的记录：这里写下的，以及从另一入口带回的约定和标记。`;
$('gameControls').hidden = !SHOP;
applySide(side);

// ---------- shell bridge (no-op in a plain browser tab) ----------
function applySide(value) {
    side = value === 'left' ? 'left' : 'right';
    document.body.classList.toggle('side-left', side === 'left');
    if (surface === 'mini') refreshMiniHit();
}
if (shell) {
    shell.onState(state => {
        if (state.side) applySide(state.side);
        if (state.surface && state.surface !== surface) setSurface(state.surface, { fromShell: true, focus: false });
        if (surface === 'mini' && clickThrough && state.clickThrough === false) {
            // The shell discarded its hit while global click-through was enabled.
            lastHit = null;
            refreshMiniHit();
        }
        if (typeof state.clickThrough === 'boolean') clickThrough = state.clickThrough;
        if (DESK && state.observe) {
            const { enabled, consented, paused, looking } = state.observe;
            observing = Boolean(enabled && consented && !paused);
            for (const eye of [$('buddyEye'), $('miniEye')]) {
                eye.hidden = !(enabled && consented);
                eye.classList.toggle('paused', Boolean(paused));
                eye.classList.toggle('looking', Boolean(looking && !paused));
                eye.title = paused ? '观察已暂停' : looking ? '正在看一眼屏幕' : '正在观察屏幕';
                eye.setAttribute('aria-label', eye.title);
            }
            if (consented && $('observeConsent').open) $('observeConsent').close();
        }
    });
    shell.onRequest?.(request => {
        if (request === 'expand') setSurface('expanded');
        if (request === 'collapse') setSurface('compact');
        if (DESK && request === 'observeConsent' && !switched && !$('observeConsent').open) {
            consentFromMini = surface === 'mini';
            if (consentFromMini) setSurface('compact', { focus: false });
            $('observeConsent').showModal();
        }
    });
    // The shell window carries a transparent gutter beside and below her so the ring can open around the cursor.
    document.body.style.setProperty('--gutter-x', RING_GUTTER.x + 'px');
    document.body.style.setProperty('--gutter-y', RING_GUTTER.y + 'px');
    shell.send('state');
}

function answerConsent(value) {
    if (!$('observeConsent').open || switched) return;
    $('observeConsent').close();
    shell?.send('observeConsent', value);
    if (consentFromMini) setSurface('mini', { focus: false });
    consentFromMini = false;
}
$('consentYes').onclick = () => answerConsent(true);
$('consentNo').onclick = () => answerConsent(false);
$('observeConsent').oncancel = event => { event.preventDefault(); answerConsent(false); };

// Per-pixel click-through: tell the shell whether the pointer is over her or over any UI.
function reportHit(x, y) {
    if (!shell) return;
    const target = document.elementFromPoint(x, y);
    let hit;
    if (surface === 'mini') {
        hit = Boolean(target?.closest('#miniWhale, #miniBubble, #miniBubbleClose:not([hidden])'));
    } else {
        const overUi = Boolean(target?.closest('.bubble, #badge, #composer:not(.closed), #journal:not(.closed), #radial:not([hidden]) button, #thought, .observe-dialog[open]'));
        const overHer = stage ? stage.hit(x, y) : Boolean(target?.closest('#loading, #card'));
        hit = overUi || overHer;
    }
    if (hit !== lastHit) { lastHit = hit; shell.send('hit', hit); }
}
document.addEventListener('mousemove', event => {
    lastPointer = { x: screenX + event.clientX, y: screenY + event.clientY };
    reportHit(event.clientX, event.clientY);
}, { passive: true });
function refreshMiniHit() {
    if (shell && lastPointer) requestAnimationFrame(() => reportHit(lastPointer.x - screenX, lastPointer.y - screenY));
}
window.addEventListener('resize', () => { if (surface === 'mini') refreshMiniHit(); });

// ---------- relay requests ----------
async function call(path, body, method = body ? 'POST' : 'GET') {
    const response = await fetch(path, {
        cache: 'no-store', headers: { ...HEADERS, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        method, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 409 && data.code === 'binding-switched') markSwitched();
    if (!response.ok) throw Object.assign(new Error(data.error || `${NAME}暂时没法回复。`), { status: response.status });
    return data;
}

function markSwitched() {
    if (switched) return;
    switched = true;
    eventSource?.close();
    observationJournal?.reset();
    if ($('observeConsent').open) $('observeConsent').close();
    updateMiniOffline();
    historyRevision++;
    lifeRevision++;
    historyRecords = [];
    lifeItems = [];
    currentRun = null;
    $('gameControls').hidden = true;
    renderJournal();
    renderLife();
    updateSendable();
    showNotice(SWITCHED);
}

function updateSendable() {
    const blocked = sending || switched || !connected;
    for (const button of document.querySelectorAll('.send')) button.disabled = blocked;
}

// ---------- surfaces ----------
function setSurface(mode, { fromShell = false, focus = true } = {}) {
    const wasMini = surface === 'mini';
    surface = ['mini', 'expanded'].includes(mode) ? mode : 'compact';
    const mini = surface === 'mini';
    const expanded = surface === 'expanded';
    clearTimeout(clickTimer);
    clearTimeout(collapseTimer);
    if (wasMini && !mini) {
        if (miniUnread) shown.set(miniUnread.id, [...miniUnread.text].length);
        clearMiniUnread();
    }
    document.body.classList.toggle('mini', mini);
    document.body.classList.toggle('expanded', expanded);
    $('mini').hidden = !mini;
    $('radial').hidden = true;
    $('journal').classList.toggle('closed', !expanded);
    $('journal').setAttribute('aria-hidden', String(!expanded));
    if (!fromShell) shell?.send('surface', surfaceRequest(surface, { gutter: true }));
    if (mini || wasMini) refreshMiniHit();
    stage?.setVisible?.(!mini);
    if (mini) {
        openComposer(false);
        updateMiniDots();
    } else if (expanded) {
        openComposer(false);
        stage?.react('smug', 700);
        refreshTab();
        if (focus) setTimeout(() => { if (surface === 'expanded' && tab !== 'observe') $('journalInput').focus(); }, 250);
    } else {
        renderBubbles();
        armCollapse();
    }
}

function openComposer(open = true) {
    if (surface !== 'compact' && open) return;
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

async function giveFeedback(turn, value) {
    if (!DESK || !turn?.proactive || switched || turn.feedback) return;
    turn.feedback = 'pending';
    turn.feedbackError = false;
    renderBubbles();
    try {
        await call('/api/observe/feedback', { turn: turn.id, value });
        turn.feedback = value;
    } catch {
        turn.feedback = null;
        turn.feedbackError = true;
    }
    renderBubbles();
}

function feedbackControls(turn) {
    const row = el('div', 'feedback');
    if (['ok', 'hush'].includes(turn.feedback)) {
        row.textContent = turn.feedback === 'ok' ? '你应了一声。' : '她会安静一会儿。';
    } else {
        for (const [value, label] of [['ok', '嗯'], ['hush', '先别说']]) {
            const button = el('button', 'ink-btn', label);
            button.type = 'button';
            button.disabled = switched || turn.feedback === 'pending';
            button.onclick = () => giveFeedback(turn, value);
            row.append(button);
        }
        if (turn.feedbackError) row.append('没记下来，请再试一次。');
    }
    return row;
}

// Put `nodes` into `parent` in order, leaving nodes that are already in place attached.
// Detaching and re-inserting a node replays its CSS entrance animation, which made
// streamed bubbles flash on every typing tick.
function syncChildren(parent, nodes) {
    nodes.forEach((node, index) => {
        if (parent.children[index] !== node) parent.insertBefore(node, parent.children[index] ?? null);
    });
    while (parent.children.length > nodes.length) parent.lastElementChild.remove();
}

// Streaming state of a turn as shown on screen.
function typingView(turn) {
    const text = visibleText(turn);
    const revealing = (shown.get(turn.id) ?? 0) < [...turn.text].length;
    return {
        text,
        revealing,
        pending: !text && ['waiting', 'thinking', 'streaming'].includes(turn.status),
        typing: revealing || turn.status === 'streaming',
    };
}


function bubbleNode(turn, latest) {
    let entry = bubbleNodes.get(turn.id);
    if (!entry) {
        entry = { node: el('div'), body: el('span'), key: null };
        bubbleNodes.set(turn.id, entry);
    }
    const view = typingView(turn);
    const feedback = DESK && turn.proactive && turn.status === 'done';
    const more = latest && turn.status === 'done' && !view.revealing;
    entry.node.className = 'bubble' + (latest ? ' latest' : ' old') + (turn.proactive ? ' proactive' : '') + (turn.status === 'error' ? ' error' : '');
    // Rebuild the bubble's inner structure only when something other than the streamed text changed.
    const key = JSON.stringify([
        turn.you && !turn.proactive ? [turn.you, turn.registration] : null,
        turn.proactive,
        feedback ? [turn.feedback, turn.feedbackError, switched] : null,
        more,
        latest,
    ]);
    if (key !== entry.key) {
        entry.key = key;
        const parts = [];
        if (turn.you && !turn.proactive) parts.push(el('span', ('echo ' + turn.registration).trimEnd(), turn.you));
        if (turn.proactive) parts.push(el('span', 'tag-proactive', '她先开口'));
        parts.push(entry.body);
        if (feedback) parts.push(feedbackControls(turn));
        if (more) {
            const button = el('button', 'more', '已写进日记 · 摊开看 📖');
            button.type = 'button';
            button.onclick = () => {
                if (DESK && turn.proactive) {
                    giveFeedback(turn, 'ok');
                    setTab('diary');
                }
                setSurface('expanded');
            };
            parts.push(button);
        }
        if (latest) {
            const close = el('button', 'bubble-close', '×');
            close.type = 'button';
            close.title = '收起（Esc）';
            close.setAttribute('aria-label', '收起对话框');
            close.onclick = event => { event.stopPropagation(); collapseStack(true); };
            parts.push(close);
        }
        entry.node.replaceChildren(...parts);
    }
    const bodyClass = 'bubble-text' + (view.pending ? ' dots' : view.typing ? ' typing' : '');
    if (entry.body.className !== bodyClass) entry.body.className = bodyClass;
    const bodyText = view.pending ? '···' : view.text;
    if (entry.body.textContent !== bodyText) {
        // Long replies scroll inside the bubble; follow the stream unless the reader scrolled up to reread.
        const body = entry.body;
        const following = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
        body.textContent = bodyText;
        if (following) body.scrollTop = body.scrollHeight;
    }
    return entry.node;
}

function renderBubbles() {
    if (surface !== 'compact') return;
    const turns = bubbleTurns(store);
    const ids = new Set(turns.map(turn => turn.id));
    for (const id of bubbleNodes.keys()) if (!ids.has(id)) bubbleNodes.delete(id);
    syncChildren($('stack'), turns.map((turn, index) => bubbleNode(turn, index === turns.length - 1)));
    // Stay collapsed after a manual close until a new turn arrives.
    if (dismissedTurn !== null && turns.at(-1)?.id === dismissedTurn) return collapseStack();
    dismissedTurn = null;
    $('stack').hidden = false;
    $('badge').hidden = true;
    // Room above the stack's bottom edge caps a long bubble so it never runs off the window top.
    const room = Math.round($('stack').getBoundingClientRect().bottom);
    if ($('stack').style.getPropertyValue('--stack-room') !== room + 'px') $('stack').style.setProperty('--stack-room', room + 'px');
}

// Fold the bubble stack into the badge; `manual` keeps it folded while the current reply streams.
function collapseStack(manual = false) {
    clearTimeout(collapseTimer);
    const turns = bubbleTurns(store);
    if (manual) dismissedTurn = turns.at(-1)?.id ?? null;
    $('stack').hidden = true;
    $('badge').textContent = `💬 ${turns.length} · 日记`;
    $('badge').hidden = turns.length === 0;
}

function armCollapse() {
    clearTimeout(collapseTimer);
    if (surface !== 'compact') return;
    collapseTimer = setTimeout(() => {
        if (document.activeElement === $('input')) return armCollapse();
        collapseStack();
    }, BUBBLE_HOLD_MS);
}

function updateMiniDots() {
    const latest = bubbleTurns(store, 1)[0];
    $('miniDots').hidden = !latest || !['waiting', 'thinking', 'streaming'].includes(latest.status);
}

function showMiniBubble(open) {
    if ($('miniBubble').hidden === !open) return;
    $('miniBubble').hidden = !open;
    if (surface === 'mini') shell?.send('miniBubble', open);
    refreshMiniHit();
}

function clearMiniUnread() {
    clearTimeout(miniTimer);
    miniUnread = null;
    $('miniUnread').hidden = true;
    showMiniBubble(false);
}

function updateMiniReply(type, turn) {
    updateMiniDots();
    if (miniUnread === turn && ['cancel', 'silent', 'error'].includes(type)) clearMiniUnread();
    if (!['delta', 'end'].includes(type) || !turn.text.trim()) return;
    miniUnread = turn;
    $('miniPreview').textContent = miniPreview(turn.text);
    $('miniBubble').classList.toggle('proactive', turn.proactive);
    $('miniUnread').hidden = false;
    showMiniBubble(true);
    clearTimeout(miniTimer);
    miniTimer = setTimeout(() => showMiniBubble(false), BUBBLE_HOLD_MS);
}
$('miniBubbleClose').onclick = () => {
    clearTimeout(miniTimer);
    showMiniBubble(false);
};
$('miniBubble').onclick = () => {
    if (DESK && miniUnread?.proactive) giveFeedback(miniUnread, 'ok');
    setSurface('compact');
};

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
    }
}
const startTyping = () => { if (!typingTimer) typingTimer = setTimeout(tickTyping, 1000 / CHARS_PER_SECOND); };

// ---------- events ----------
function onRelayEvent(event) {
    const turn = applyEvent(store, event);
    if (!turn) return;
    if (turn.replayed) { shown.set(turn.id, [...turn.text].length); return; }
    if (surface === 'mini') updateMiniReply(event.type, turn);
    if (event.type === 'user' && turn.you) stage?.setState('thinking');
    if (event.type === 'thinking') { stage?.setState('thinking'); stage?.setEmotion('thinking'); }
    if (event.type === 'start' || event.type === 'end') {
        if (turn.emotion) { stage?.setEmotion(turn.emotion); setMood(turn.emotion); }
        else if (DESK) { stage?.setState('idle'); stage?.setEmotion('neutral'); }
    }
    if (event.type === 'start' && turn.proactive) stage?.react('curious', 600);
    if (['cancel', 'silent', 'error'].includes(event.type)) stage?.setState('idle');
    if (event.type === 'presentation' && turn.innerOS && surface === 'compact') showThought(turn.innerOS);
    if (['end', 'error', 'cancel', 'silent'].includes(event.type)) refreshHistory();
    if (surface === 'mini') shown.set(turn.id, [...turn.text].length);
    else startTyping();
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
    const source = new EventSource(DESK ? '/events?binding=' + encodeURIComponent(BINDING) : '/events?presentation=1');
    eventSource = source;
    source.onopen = () => { eventsOnline = true; updateMiniOffline(); };
    source.onerror = () => { eventsOnline = false; updateMiniOffline(); };
    source.onmessage = message => {
        if (switched) return;
        try { onRelayEvent(JSON.parse(message.data)); } catch { /* malformed frame */ }
    };
    // EventSource reconnects by itself (retry: 2000 from the relay) and resumes from Last-Event-ID.
}

// ---------- status ----------
function updateMiniOffline() {
    $('miniWhale').classList.toggle('offline', switched || !statusOnline || !eventsOnline);
}

async function refreshStatus() {
    if (switched) return;
    try {
        const status = await call('/api/status');
        if (switched) return;
        $('offline').hidden = status.model?.mode !== 'demo';
        modelReady = status.model ? Boolean(status.model.ready) : true;
        statusOnline = modelReady && status.cl?.connected !== false && status.model?.mode !== 'demo';
        if (DESK) {
            connected = Boolean(status.cl?.connected);
            setNamedLife(Boolean(status.cl?.namedLife));
            $('journalSub').textContent = !connected ? `${NAME}离线` : status.model?.mode === 'demo' ? '离线演示 · 固定台词'
                : `${ENTRY_NAME} · ${status.cl.memories ?? 0} 条记忆`;
        }
        const problem = !modelReady ? `还没有配置模型，先在设置里填好，再回来找${THEY}。`
            : status.cl && !status.cl.connected ? `暂时连不上${NAME}的记忆服务，稍后再试。` : '';
        showNotice(problem);
    } catch (error) {
        statusOnline = false;
        if (DESK) connected = false;
        if (!switched) showNotice(`暂时连不上${NAME}，稍后再试。`);
    } finally {
        updateMiniOffline();
        updateSendable();
    }
}

function showNotice(text) {
    if (switched) text = SWITCHED;
    for (const id of ['notice', 'jnotice']) { $(id).textContent = text; $(id).hidden = !text; }
}

// ---------- sending ----------
function sharing() {
    return namedLife && $('shareNext').checked;
}

function setShare(on) {
    $('shareNext').checked = on;
    $('shareToggle').setAttribute('aria-pressed', String(on));
}

// Desktop relay: one blocking POST per turn. The echo and "thinking" show at once; the reply is typed out like a stream.
async function deskTurn(text, share) {
    const turn = `desk-${++deskTurns}`;
    onRelayEvent({ type: 'user', turn, text, shareRequested: share, at: Date.now() });
    onRelayEvent({ type: 'thinking', turn, at: Date.now() });
    try {
        const reply = await call('/api/chat', { text, ...(observing && { observing: true }), ...(share && { shareAs: shareKind(ENTRY) }) });
        if (switched) throw new Error(SWITCHED);
        onRelayEvent({ type: 'start', turn, at: Date.now() });
        onRelayEvent({ type: 'end', turn, text: reply.reply, sharedItem: reply.sharedItem, at: Date.now() });
        return reply;
    } catch (error) {
        onRelayEvent({ type: 'error', turn, text: error.message, at: Date.now() });
        throw error;
    }
}

async function send(text, input) {
    text = text.trim();
    if (!text || sending || switched || !connected) return;
    sending = true;
    updateSendable();
    const share = sharing();
    try {
        if (DESK) {
            // The reply takes the whole model call; the line is already in her bubble, so the box clears now.
            if (input.value.trim() === text) input.value = '';
            autoGrow();
            try {
                await deskTurn(text, share);
            } catch (error) {
                if (!input.value.trim()) input.value = text;
                throw error;
            }
            if (share) setShare(false);
            showNotice('');
            refreshStatus();
            if (share) refreshLife();
        } else {
            const reply = await call('/api/chat', { text, stream: true, ...(observing && { observing: true }) });
            // Only clear what was sent; anything typed meanwhile stays.
            if (input.value.trim() === text) input.value = '';
            showNotice(reply.notice ?? '');
        }
        autoGrow();
    } catch (error) {
        showNotice(error.message || `${NAME}暂时没法回复。`);
        autoGrow();
    } finally {
        sending = false;
        updateSendable();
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
$('shareNext').addEventListener('change', () => setShare($('shareNext').checked));
$('shareToggle').onclick = () => setShare(!$('shareNext').checked);

// ---------- journal ----------
const pages = $('pages');
const atBottom = () => pages.scrollTop + pages.clientHeight >= pages.scrollHeight - 30;
const searchQuery = () => ($('search').hidden ? '' : $('search').value.trim());

async function refreshHistory({ toBottom = false } = {}) {
    if (surface !== 'expanded' || switched) return;
    const revision = ++historyRevision;
    try {
        const { conversations } = await call('/history?q=' + encodeURIComponent(searchQuery()));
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
    const searching = searchQuery();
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
    if (!nodes.length) nodes.push(el('p', 'empty', switched ? SWITCHED : searching ? '没有找到这句话。' : `日记还是空的。\n跟${NAME}说点什么，这里就会有第一页。`));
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
    if (!live || switched || surface !== 'expanded') return;
    const stick = atBottom();
    const open = store.order.map(id => store.turns.get(id)).filter(turn => !turn.replayed && ['waiting', 'thinking', 'streaming'].includes(turn.status)
        || (turn.status === 'done' && (shown.get(turn.id) ?? 0) < [...turn.text].length));
    const ids = new Set(open.map(turn => turn.id));
    for (const id of liveNodes.keys()) if (!ids.has(id)) liveNodes.delete(id);
    syncChildren(live, open.flatMap(liveEntryNodes));
    if (stick) pages.scrollTop = pages.scrollHeight;
}


// Reuse the live diary entries of a turn; only the streamed body text changes per tick.
function liveEntryNodes(turn) {
    let entry = liveNodes.get(turn.id);
    const key = JSON.stringify([turn.you && !turn.proactive ? [turn.you, turn.registration] : null, turn.proactive, turn.innerOS ?? '']);
    if (!entry || entry.key !== key) {
        let mine = null;
        if (turn.you && !turn.proactive) {
            mine = el('div', 'entry mine');
            const label = turn.registration === 'pending' ? '你写 · 待登记' : turn.registration === 'marked' ? '你写 · 已登记' : '你写';
            mine.append(el('span', 'who', label), turn.you);
        }
        const hers = hersEntry('', { proactive: turn.proactive, innerOS: turn.innerOS, live: true });
        entry = { mine, hers, body: hers.querySelector('.body'), key };
        liveNodes.set(turn.id, entry);
    }
    const bodyText = visibleText(turn) || '…';
    if (entry.body.textContent !== bodyText) entry.body.textContent = bodyText;
    return entry.mine ? [entry.mine, entry.hers] : [entry.hers];
}

// ---------- book-edge tabs: the named life's records (desktop relay) ----------
function setNamedLife(value) {
    if (namedLife === value) return;
    namedLife = value;
    $('tabs').hidden = !value;
    $('shareOption').hidden = !value;
    $('shareToggle').hidden = !value;
    if (!value) { setShare(false); if (tab !== 'diary') setTab('diary'); }
}

function refreshTab() {
    if (tab === 'observe') observationJournal?.refresh();
    else if (tab === 'life') refreshLife();
    else refreshHistory({ toBottom: true });
}

function setTab(next) {
    tab = namedLife && ['life', 'observe'].includes(next) ? next : 'diary';
    $('tabDiary').setAttribute('aria-selected', String(tab === 'diary'));
    $('tabLife').setAttribute('aria-selected', String(tab === 'life'));
    $('tabObserve').setAttribute('aria-selected', String(tab === 'observe'));
    $('pages').hidden = tab !== 'diary';
    $('lifePage').hidden = tab !== 'life';
    $('observePage').hidden = tab !== 'observe';
    $('journalForm').hidden = tab === 'observe';
    $('shareOption').hidden = !namedLife || tab === 'observe';
    $('searchBtn').hidden = tab === 'observe';
    $('search').hidden = tab === 'observe' || $('searchBtn').getAttribute('aria-pressed') !== 'true';
    $('search').placeholder = tab === 'life' ? '搜搜以前聊过的' : `搜你或${THEY}写过的话`;
    refreshTab();
}
$('tabDiary').onclick = () => setTab('diary');
$('tabLife').onclick = () => setTab('life');
$('tabObserve').onclick = () => setTab('observe');

async function refreshLife() {
    if (!namedLife || switched || surface !== 'expanded' || tab !== 'life') return;
    const revision = ++lifeRevision;
    try {
        const { items, game } = await call('/api/life');
        if (revision !== lifeRevision) return;
        lifeItems = items ?? [];
        renderLife();
        if (SHOP && game) renderGame(game);
    } catch (error) {
        showNotice(error.message);
    }
}

function renderLife() {
    const query = searchQuery();
    const items = filterLifeItems(lifeItems, query);
    $('lifeItems').replaceChildren(...(items.length ? items.map(item => {
        const view = lifeItemView(item, ENTRY);
        const li = el('li', 'life ' + view.kind);
        li.append(el('span', 'chip ' + view.kind, view.label));
        if (view.origin) li.append(el('span', 'chip origin', view.origin));
        li.append(view.text);
        return li;
    }) : [el('li', 'empty', switched ? SWITCHED : query ? '没有找到这条记录。' : '这里还没有你们的回忆。')]));
}

function renderGame(game) {
    currentRun = game.runId;
    $('gameScene').textContent = game.bound && game.ready
        ? `存档位 ${game.saveSlot} · 现金 ${game.cash}`
        : game.canBind ? `可关联存档位 ${game.saveSlot}` : '游戏还没开，或者还没连上';
    $('bindRun').hidden = !game.canBind || game.bound;
    const select = $('receipts');
    const previous = select.value;
    select.replaceChildren(...(game.events ?? []).map(event => new Option(event.summary, event.eventId)));
    if ((game.events ?? []).some(event => event.eventId === previous)) select.value = previous;
    $('receiptChoice').hidden = !game.events?.length;
    $('carryReceipt').hidden = !game.events?.length;
}

async function gameAction(button, path, body) {
    if (switched) return;
    button.disabled = true;
    try {
        await call(path, body);
        showNotice('');
        await refreshLife();
        refreshStatus();
    } catch (error) {
        showNotice(error.message);
        if (error.status === 409 && !switched) await refreshLife();
    } finally {
        button.disabled = false;
    }
}
$('bindRun').onclick = event => gameAction(event.currentTarget, '/api/life/bind', { runId: currentRun });
$('carryReceipt').onclick = event => gameAction(event.currentTarget, '/api/life/receipt', { eventId: $('receipts').value });

let searchTimer = null;
$('searchBtn').onclick = () => {
    const show = $('search').hidden;
    $('search').hidden = !show;
    $('searchBtn').setAttribute('aria-pressed', String(show));
    if (show) $('search').focus();
    else { $('search').value = ''; if (tab === 'life') renderLife(); else refreshHistory({ toBottom: true }); }
};
$('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    if (tab === 'life') return renderLife();
    searchTimer = setTimeout(() => refreshHistory({ toBottom: true }), 250);
});
$('collapseBtn').onclick = () => setSurface('compact');
$('openJournal').onclick = () => setSurface('expanded');
$('badge').onclick = () => setSurface('expanded');

// ---------- figure gestures ----------
const figure = CARD ? $('card') : $('stage');
function bindFigureGestures(element, mini) {
    let press = null;
    const onFigure = event => mini || !stage || stage.hit(event.clientX, event.clientY);
    const moved = event => Math.hypot(event.screenX - press.x, event.screenY - press.y) > 5;
    element.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !event.isPrimary || !onFigure(event)) return;
        clearTimeout(clickTimer);
        press = { x: event.screenX, y: event.screenY, moved: false };
        element.setPointerCapture(event.pointerId);
        shell?.send('moveStart');
    });
    element.addEventListener('pointermove', event => {
        if (press && event.isPrimary && moved(event)) press.moved = true;
    });
    element.addEventListener('lostpointercapture', () => {
        if (press) { press = null; shell?.send('pointerEnd'); }
    });
    element.addEventListener('pointerup', event => {
        if (!press || !event.isPrimary) return;
        shell?.send('pointerEnd');
        const dragged = press.moved || moved(event);
        press = null;
        if (dragged) return;
        clickTimer = setTimeout(() => {
            if (mini || surface === 'expanded') setSurface('compact');
            else { stage?.react('curious', 800); openComposer($('composer').classList.contains('closed')); }
        }, mini ? 500 : 230);
    });
    element.addEventListener('dblclick', event => {
        if (!onFigure(event)) return;
        clearTimeout(clickTimer);
        setSurface(surface === 'expanded' ? 'compact' : 'expanded');
    });
}
bindFigureGestures(figure, false);
bindFigureGestures($('miniWhale'), true);
$('miniWhale').addEventListener('click', event => { if (event.detail === 0) setSurface('compact'); });
$('mini').addEventListener('contextmenu', event => {
    event.preventDefault();
    shell?.send('menu');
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
figure.addEventListener('contextmenu', event => {
    event.preventDefault();
    const items = [
        ['说话', () => { setSurface('compact'); openComposer(true); }],
        [surface === 'expanded' ? '合上日记' : '摊开日记', () => setSurface(surface === 'expanded' ? 'compact' : 'expanded')],
        ['变成小鱼', () => setSurface('mini')],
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
    if (document.querySelector('.observe-dialog[open]')) return;
    if (event.key === 'Escape') {
        if (!$('radial').hidden) $('radial').hidden = true;
        else if (surface === 'expanded') setSurface('compact');
        else if (!$('composer').classList.contains('closed')) openComposer(false);
        else if (surface === 'compact' && !$('stack').hidden) collapseStack(true);
    }
    if (event.key === '/' && !(surface === 'expanded' && tab === 'observe') && !event.target.closest('input, textarea')) {
        event.preventDefault();
        if (surface === 'expanded') $('journalInput').focus(); else openComposer(true);
    }
});

// ---------- figure: Jingjing's layered sprites, or a paper portrait card ----------
function createCard(card) {
    let talkTimer = null;
    return {
        setState(state) { card.dataset.state = state; },
        // Custom packs carry no per-reply emotion, so the card keeps one face.
        setEmotion() {},
        talk(ms) {
            card.classList.add('talking');
            clearTimeout(talkTimer);
            talkTimer = setTimeout(() => card.classList.remove('talking'), ms);
        },
        react() { card.classList.remove('hop'); void card.offsetWidth; card.classList.add('hop'); },
        hit(x, y) {
            const rect = card.getBoundingClientRect();
            return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
        },
    };
}

function showCard() {
    document.body.classList.add('figure-card');
    $('stage').hidden = true;
    $('loading').hidden = true;
    $('card').hidden = false;
    $('cardName').textContent = NAME;
    $('card').querySelector('figcaption').append($('offline'));
    const initial = () => { $('cardImg').hidden = true; $('cardInitial').textContent = [...NAME][0] ?? '?'; $('cardInitial').hidden = false; };
    if (AVATAR) {
        $('cardImg').onerror = initial;
        $('cardImg').src = AVATAR;
        $('cardImg').hidden = false;
    } else initial();
    stage = createCard($('card'));
}

// ---------- start ----------
connectEvents();
refreshStatus();
setInterval(refreshStatus, 15000);
// Receipts appear while the game runs; keep the open records page current.
if (DESK) setInterval(() => {
    if (surface === 'expanded' && tab !== 'diary') refreshTab();
}, 10000);
window.__companion = { store, setSurface, setTab, send: text => send(text, surface === 'expanded' ? $('journalInput') : $('input')) };
if (CARD) showCard();
else {
    try {
        const { createStage } = await import('./stage.mjs');
        stage = await createStage($('stage'));
        stage.setVisible(surface !== 'mini');
        $('loading').hidden = true;
        stage.setEmotion('neutral');
    } catch {
        // Portrait art failed to load: keep the avatar placeholder so she is still there to click.
        $('loading').style.animation = 'none';
    }
}
