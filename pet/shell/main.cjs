// Desktop companion shell (Electron): transparent always-on-top window that loads the relay's /companion page
// (built-in Jingjing and custom characters alike; JINGJING_LEGACY_OVERLAY=1 restores the old /overlay panel).
// Unlike the pywebview window, per-pixel alpha works here, so the panel can be translucent while the portrait stays opaque.
const { app, BrowserWindow, Tray, Menu, nativeImage, globalShortcut, ipcMain, screen, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const geometry = require('./companion-geometry.cjs');
const { watchFullscreen } = require('./companion-fullscreen.cjs');
const { createObserveControls } = require('./companion-observe.cjs');
const { createObservePipeline, localOrigin } = require('../observe/pipeline.cjs');
const { watchLookRequests } = require('../observe/requests.cjs');
const { createObserveWorker } = require('../observe/worker.cjs');
const { surfaceRequest } = require('../companion/model.mjs');

const OVERLAY_DIR = path.resolve(__dirname, '..');
const RELAY_ORIGIN = process.env.JINGJING_RELAY_ORIGIN || 'http://127.0.0.1:8790';
const ELECTRON_DATA_DIR = process.env.JINGJING_ELECTRON_DATA || path.join(OVERLAY_DIR, 'electron-data');
const STATE_PATH = path.join(ELECTRON_DATA_DIR, 'window-state.json');
// Only the main process posts observations. Drop the inherited value before creating windows or helpers.
const OBSERVE_TOKEN = process.env.JINGJING_OBSERVE_TOKEN;
delete process.env.JINGJING_OBSERVE_TOKEN;
const CUSTOM_CHARACTER = Boolean(process.env.CL_COMPANION_PACK);
const COMPANION = process.env.JINGJING_LEGACY_OVERLAY !== '1';
const BUDDY_SIZE = { width: 640, height: 560 };
const CHARACTER_NAME = CUSTOM_CHARACTER ? process.env.CL_COMPANION_NAME || '桌面角色' : '鲸鲸';
const DEFAULT_STATE = { width: 420, height: 520, x: null, y: null, compact: false, panelAlpha: 0.78, alwaysOnTop: true, clickThrough: false };
const COMPACT_SIZE = { width: 260, height: 300 };
const MIN_SIZE = { width: 240, height: 220 };
// The full panel's toolbar needs more room than the portrait-only compact mode.
const MIN_FULL_SIZE = { width: 340, height: 300 };
const SHORTCUT_TOGGLE = 'Control+Alt+J';
const SHORTCUT_CLICK_THROUGH = 'Control+Alt+K';
const SHORTCUT_MINI = 'Control+Alt+M';
const SHORTCUT_OBSERVE = 'Control+Alt+O';
const SHORTCUT_LOOK = 'Control+Alt+L';

app.setPath('userData', ELECTRON_DATA_DIR);
// Chimes must play without a click, as the old window did.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Exact origin comparison: prefix checks accept URLs such as http://127.0.0.1:8790@evil.example/.
function isRelayUrl(url) {
    try { return new URL(url).origin === RELAY_ORIGIN; } catch { return false; }
}

let win = null;
let tray = null;
let state = loadState();
if (CUSTOM_CHARACTER) state.compact = false;
let characterIcon;
let saveTimer = null;
let pointerTask = null;
let quitting = false;
let autoRestore = state.autoMini !== false && ['compact', 'expanded'].includes(state.autoReturn)
    ? surfaceRequest(state.autoReturn, { gutter: true }) : null;
let surface = state.mini === true || autoRestore ? 'mini' : 'compact';
let side = 'right';
let characterWidth = surfaceRequest(surface).characterWidth;
let surfaceLayout = null;
let miniBubble = false;
let fullscreenActive = Boolean(autoRestore);
let sampledFullscreen = fullscreenActive;
let consentExpandedMini = false;
let stopFullscreen = null;
let stopLookRequests = null;
let samplerMode = 'off';
let observe = null;
let observeWorker = null;
let pipeline = null;
// Transparent margin the page asks for beside and below her (room for the right-click ring).
let gutter = { x: 0, y: 0 };
let hit = false;
let ignoringMouse = null;

function loadState() {
    try { return { ...DEFAULT_STATE, ...JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) }; }
    catch { return { ...DEFAULT_STATE }; }
}

function saveStateSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
        fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 4));
    }, 300);
}

function rememberBounds() {
    if (!win || win.isDestroyed() || win.isMinimized()) return;
    const bounds = win.getBounds();
    if (COMPANION) {
        state.companion = geometry.anchor(bounds, side, gutter);
        saveStateSoon();
        return;
    }
    state.x = bounds.x; state.y = bounds.y;
    // Compact mode has its own fixed-ish size; keep the full-mode size for when it returns.
    if (state.compact) { state.compactWidth = bounds.width; state.compactHeight = bounds.height; }
    else { state.width = bounds.width; state.height = bounds.height; }
    saveStateSoon();
}

function visibleBounds(bounds) {
    // Keep the window reachable if a monitor was unplugged since the last run.
    const known = Number.isFinite(bounds.x) && Number.isFinite(bounds.y);
    const display = (known ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay()).workArea;
    const width = Math.min(bounds.width, display.width);
    const height = Math.min(bounds.height, display.height);
    const x = Math.min(Math.max(bounds.x ?? display.x + display.width - width - 24, display.x), display.x + display.width - width);
    const y = Math.min(Math.max(bounds.y ?? display.y + display.height - height - 24, display.y), display.y + display.height - height);
    return { x, y, width, height };
}

function overlayUrl() {
    if (COMPANION) return `${RELAY_ORIGIN}/companion?shell=1`;
    const params = new URLSearchParams({ size: '20', turns: '3', shell: 'electron', panelAlpha: String(state.panelAlpha) });
    if (state.compact) params.set('compact', '1');
    // Bigger caption box for backends that talk longer (the dsh edition sets these).
    if (process.env.JINGJING_CAPTION_LINES) params.set('lines', process.env.JINGJING_CAPTION_LINES);
    if (process.env.JINGJING_CAPTION_CHARS) params.set('chars', process.env.JINGJING_CAPTION_CHARS);
    return `${RELAY_ORIGIN}/overlay?${params}`;
}

function pushState() {
    win?.webContents.send('shell:state', { compact: COMPANION ? surface === 'compact' : state.compact, ...(COMPANION ? { surface, side, observe: observe.state() } : {}), panelAlpha: state.panelAlpha, alwaysOnTop: state.alwaysOnTop, clickThrough: state.clickThrough, visible: win.isVisible() });
    rebuildTrayMenu();
}

function companionBounds(size, saved) {
    const valid = ['left', 'right'].includes(saved?.side) && Number.isFinite(saved.anchorX) && Number.isFinite(saved.anchorY);
    const area = (valid ? screen.getDisplayNearestPoint({ x: saved.anchorX - (saved.side === 'right' ? 1 : 0), y: saved.anchorY - 1 }) : screen.getPrimaryDisplay()).workArea;
    side = valid ? saved.side : 'right';
    return geometry.fromAnchor(valid ? saved : { side, anchorX: area.x + area.width - 24, anchorY: area.y + area.height - 24 }, size, area, gutter);
}

function companionArea(bounds) {
    return screen.getDisplayMatching(geometry.characterStrip(bounds, side, characterWidth, gutter)).workArea;
}

function miniSize() {
    return miniBubble ? geometry.MINI_BUBBLE_SIZE : geometry.MINI_SIZE;
}

function setCompanionSurface(request, manual = true) {
    if (pointerTask) stopPointerTask();
    const bounds = win.getBounds();
    const area = companionArea(bounds);
    const corner = geometry.anchor(bounds, side, gutter);
    if (manual) {
        consentExpandedMini = false;
        autoRestore = null;
        delete state.autoReturn;
        state.mini = request.mode === 'mini';
    }
    miniBubble = false;
    surface = request.mode;
    surfaceLayout = request;
    characterWidth = request.characterWidth;
    gutter = geometry.normalGutter({ x: request.gutterX, y: request.gutterY });
    win.setBounds(geometry.fromAnchor(corner, surface === 'mini' ? miniSize() : request, area, gutter));
    rememberBounds();
    pushState();
}

function toggleMini() {
    setCompanionSurface(surfaceRequest(surface === 'mini' ? 'compact' : 'mini', { gutter: true }));
}

function setMiniBubble(visible) {
    if (surface !== 'mini' || miniBubble === visible) return;
    miniBubble = visible;
    // A drag owns its initial bounds until pointerEnd, which applies the latest bubble size.
    if (pointerTask) return;
    const bounds = win.getBounds();
    win.setBounds(geometry.fromAnchor(geometry.anchor(bounds, side), miniSize(), companionArea(bounds)));
}

function updateFullscreen(active) {
    if (fullscreenActive === active) return;
    fullscreenActive = active;
    if (active && surface !== 'mini') {
        autoRestore = surfaceLayout ?? surfaceRequest(surface, { gutter: true });
        state.autoReturn = surface;
        setCompanionSurface(surfaceRequest('mini'), false);
    } else if (!active && autoRestore) {
        const previous = autoRestore;
        autoRestore = null;
        delete state.autoReturn;
        setCompanionSurface(previous, false);
    }
}

function lookFromHotkey() {
    const { enabled, consented, paused } = observe.state();
    if (enabled && consented && !paused) void pipeline.lookNow('hotkey');
}

function syncSampler() {
    const { enabled, consented, paused } = observe.state();
    const observing = enabled && consented && !paused;
    const mode = observing ? 'observe' : state.autoMini !== false ? 'fullscreen' : 'off';
    // The capture/OCR worker lives only while observation is on.
    if (!observing) observeWorker?.stop();
    if (samplerMode === mode || quitting) return;
    stopFullscreen?.();
    stopFullscreen = null;
    stopLookRequests?.();
    stopLookRequests = observing ? watchLookRequests({
        origin: RELAY_ORIGIN, token: OBSERVE_TOKEN, lookNow: ticket => pipeline.lookNow(ticket),
    }) : null;
    samplerMode = mode;
    if (mode !== 'off') {
        sampledFullscreen = fullscreenActive;
        stopFullscreen = watchFullscreen(active => {
            sampledFullscreen = active;
            if (state.autoMini !== false && !observe.isPending()) updateFullscreen(active);
        }, {
            initiallyActive: fullscreenActive,
            ...(observing && { onSample: sample => { void pipeline.sample(sample); } }),
        });
    }
}

function initObserve() {
    const file = path.join(ELECTRON_DATA_DIR, 'observe-settings.json');
    const legacyLife = process.env.CL_COMPANION_LIFE_LEGACY === '1';
    const available = Boolean(localOrigin(RELAY_ORIGIN) && OBSERVE_TOKEN && process.env.CL_COMPANION_SAVE_ID && process.env.CL_COMPANION_ENTRY && !legacyLife);
    // Tell the owner why the switch is greyed out: v1 only observes inside an upgraded named life.
    const unavailableHint = available ? null
        : !process.env.CL_COMPANION_SAVE_ID ? 'need-life'
        : !process.env.CL_COMPANION_ENTRY ? 'need-entry'
        : legacyLife ? 'legacy-life'
        : 'reenter';
    observe = createObserveControls({
        file, available, unavailableHint, lookNow: lookFromHotkey, openPath: target => shell.openPath(target),
        onChange: () => {
            if (quitting) return;
            pipeline.reset();
            if (!observe.isPending()) {
                if (consentExpandedMini && surface === 'compact') setCompanionSurface(surfaceRequest('mini'), false);
                consentExpandedMini = false;
                if (state.autoMini !== false) updateFullscreen(sampledFullscreen);
            }
            syncSampler();
            applyHit();
            pushState();
        },
        requestConsent: () => {
            if (!win) return;
            if (surface === 'mini') {
                consentExpandedMini = true;
                setCompanionSurface(surfaceRequest('compact', { gutter: true }), false);
            }
            if (!win.isVisible()) toggleVisible(true);
            win.webContents.send('shell:request', 'observeConsent');
        },
    });
    observeWorker = createObserveWorker();
    pipeline = createObservePipeline({
        nativeImage, worker: observeWorker, relayOrigin: RELAY_ORIGIN,
        getSettings: () => observe.settings(), getToken: () => available ? OBSERVE_TOKEN : null,
        onLooking: looking => { observe.setLooking(looking); if (!quitting) pushState(); },
    });
}

function setAutoMini(enabled) {
    state.autoMini = enabled;
    if (!enabled) updateFullscreen(false);
    else if (samplerMode === 'observe' && !observe.isPending()) updateFullscreen(sampledFullscreen);
    syncSampler();
    saveStateSoon();
    rebuildTrayMenu();
}

function applyHit() {
    const ignore = !observe?.isPending() && (state.clickThrough || (!pointerTask && !hit));
    if (ignore === ignoringMouse) return;
    win.setIgnoreMouseEvents(ignore, { forward: true });
    ignoringMouse = ignore;
}

function createWindow() {
    const size = state.compact
        ? { width: state.compactWidth ?? COMPACT_SIZE.width, height: state.compactHeight ?? COMPACT_SIZE.height }
        : { width: state.width, height: state.height };
    const bounds = COMPANION ? companionBounds(surface === 'mini' ? miniSize() : BUDDY_SIZE, state.companion) : visibleBounds({ x: state.x, y: state.y, ...size });
    win = new BrowserWindow({
        ...bounds,
        minWidth: COMPANION ? 0 : (state.compact ? MIN_SIZE : MIN_FULL_SIZE).width,
        minHeight: COMPANION ? 0 : (state.compact ? MIN_SIZE : MIN_FULL_SIZE).height,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        hasShadow: false,
        resizable: !COMPANION,
        maximizable: false,
        fullscreenable: false,
        alwaysOnTop: state.alwaysOnTop,
        skipTaskbar: false,
        title: CHARACTER_NAME,
        icon: characterIcon,
        webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, backgroundThrottling: false },
    });
    // At 150% scaling a new transparent window comes out ~2px larger than asked; reapplying the bounds corrects it,
    // otherwise the saved size creeps up on every restart.
    win.setBounds(bounds);
    // 'screen-saver' level stays above full-screen-windowed games.
    if (state.alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver');
    if (COMPANION) applyHit();
    else if (state.clickThrough) win.setIgnoreMouseEvents(true, { forward: true });
    win.loadURL(overlayUrl());
    win.webContents.on('did-fail-load', () => setTimeout(() => win && !win.isDestroyed() && win.loadURL(overlayUrl()), 2000));
    win.webContents.on('did-finish-load', () => { pushState(); observe?.requestIfPending(); });
    // The preload bridge must only ever serve the relay page: block navigation anywhere else.
    win.webContents.on('will-navigate', (event, url) => { if (!isRelayUrl(url)) event.preventDefault(); });
    win.webContents.on('will-redirect', (event, url) => { if (!isRelayUrl(url)) event.preventDefault(); });
    // A drag must never outlive the page that started it.
    win.webContents.on('render-process-gone', () => stopPointerTask());
    win.webContents.on('did-start-navigation', details => {
        if (COMPANION && details.isMainFrame && !details.isSameDocument) {
            hit = false;
            setMiniBubble(false);
            applyHit();
        }
        stopPointerTask();
    });
    win.on('hide', () => stopPointerTask());
    win.on('moved', rememberBounds);
    win.on('resized', rememberBounds);
    win.on('show', pushState);
    win.on('hide', pushState);
    win.on('close', event => {
        // Closing hides to the tray; quit from the tray menu.
        if (quitting) return;
        event.preventDefault();
        win.hide();
    });
}

function toggleVisible(force) {
    if (!win) return;
    const show = force ?? !win.isVisible();
    if (show) { win.showInactive(); if (state.alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver'); }
    else win.hide();
}

function setCompact(compact) {
    if (COMPANION || CUSTOM_CHARACTER || !win || state.compact === compact) return;
    rememberBounds();
    state.compact = compact;
    const current = win.getBounds();
    const size = compact
        ? { width: state.compactWidth ?? COMPACT_SIZE.width, height: state.compactHeight ?? COMPACT_SIZE.height }
        : { width: state.width, height: state.height };
    // Anchor the bottom-right corner, where the portrait's feet sit.
    const minimum = compact ? MIN_SIZE : MIN_FULL_SIZE;
    win.setMinimumSize(minimum.width, minimum.height);
    size.width = Math.max(size.width, minimum.width);
    size.height = Math.max(size.height, minimum.height);
    win.setBounds(visibleBounds({ x: current.x + current.width - size.width, y: current.y + current.height - size.height, ...size }));
    saveStateSoon();
    pushState();
}

function setClickThrough(enabled) {
    state.clickThrough = enabled;
    if (COMPANION) {
        if (enabled) { hit = false; stopPointerTask(); }
        applyHit();
    } else win?.setIgnoreMouseEvents(enabled, { forward: true });
    saveStateSoon();
    pushState();
}

function setAlwaysOnTop(enabled) {
    state.alwaysOnTop = enabled;
    win?.setAlwaysOnTop(enabled, 'screen-saver');
    saveStateSoon();
    pushState();
}

function setPanelAlpha(alpha) {
    state.panelAlpha = Math.min(1, Math.max(0, Number(alpha) || 0));
    saveStateSoon();
    pushState();
}

function resetPosition() {
    if (COMPANION) {
        win.setBounds(companionBounds(surface === 'mini' ? miniSize() : win.getBounds()));
        rememberBounds();
        toggleVisible(true);
        pushState();
        return;
    }
    state.x = null; state.y = null;
    const bounds = win.getBounds();
    win.setBounds(visibleBounds({ x: null, y: null, width: bounds.width, height: bounds.height }));
    toggleVisible(true);
}

function menuTemplate() {
    const alphaItems = [[0, '全透明'], [0.45, '45%'], [0.78, '78%（默认）'], [0.96, '不透明']].map(([value, label]) => ({
        label, type: 'radio', checked: Math.abs(state.panelAlpha - value) < 0.01, click: () => setPanelAlpha(value),
    }));
    return [
        { label: (win.isVisible() ? '隐藏' : '显示') + CHARACTER_NAME + '\t' + SHORTCUT_TOGGLE, click: () => toggleVisible() },
        ...(COMPANION ? [
            { label: '摊开日记', type: 'checkbox', checked: surface === 'expanded', click: () => {
                win.webContents.send('shell:request', surface === 'expanded' ? 'collapse' : 'expand');
                rebuildTrayMenu();
            } },
            { label: '小鱼模式', type: 'checkbox', checked: surface === 'mini', click: toggleMini },
            { label: '全屏时自动缩小', type: 'checkbox', checked: state.autoMini !== false, click: item => setAutoMini(item.checked) },
            observe.menu(),
        ] : !CUSTOM_CHARACTER ? [{ label: '紧凑模式（只看立绘）', type: 'checkbox', checked: state.compact, click: item => setCompact(item.checked) }] : []),
        { label: '置顶', type: 'checkbox', checked: state.alwaysOnTop, click: item => setAlwaysOnTop(item.checked) },
        { label: `鼠标穿透\t${SHORTCUT_CLICK_THROUGH}`, type: 'checkbox', checked: state.clickThrough, click: item => setClickThrough(item.checked) },
        { label: '面板背景', submenu: alphaItems },
        { type: 'separator' },
        { label: '返回主界面…', click: () => openLocalPage('launcher-app.mjs') },
        { label: '模型 / API 设置…', click: () => openLocalPage('config-app.mjs') },
        { label: '重置位置', click: resetPosition },
        { label: '重新加载', click: () => win.loadURL(overlayUrl()) },
        { type: 'separator' },
        { label: '退出浮窗', click: () => { quitting = true; app.quit(); } },
    ];
}

// The launcher and settings pages are separate local Node servers; node comes from PATH (the portable launcher adds its runtime).
function openLocalPage(script) {
    try {
        const env = { ...process.env };
        for (const key of ['CL_COMPANION_PACK', 'CL_COMPANION_CHARACTER_ID', 'CL_COMPANION_TEMPLATE_ID', 'CL_COMPANION_NAME', 'CL_COMPANION_SAVE_ID']) delete env[key];
        const child = spawn('node', [path.join(OVERLAY_DIR, script)], { cwd: OVERLAY_DIR, env, detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', error => console.error(`Cannot open ${script}:`, error.message));
        child.unref();
    } catch (error) {
        console.error(`Cannot open ${script}:`, error.message);
    }
}

function rebuildTrayMenu() {
    if (!tray || !win) return;
    tray.setContextMenu(Menu.buildFromTemplate(menuTemplate()));
    tray.setToolTip(CHARACTER_NAME + (state.clickThrough ? '（鼠标穿透中）' : ''));
}

async function loadIcon() {
    if (!CUSTOM_CHARACTER) return nativeImage.createFromPath(path.join(OVERLAY_DIR, 'assets', 'jingjing-avatar.png'));
    try {
        const response = await fetch(RELAY_ORIGIN + '/portrait', { signal: AbortSignal.timeout(3000) });
        if (response.ok) {
            const icon = nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()));
            if (!icon.isEmpty()) return icon;
        }
    } catch { /* The default application icon also works without a portrait. */ }
    return app.getFileIcon(process.execPath);
}

function createTray() {
    const icon = characterIcon.resize({ width: 32, height: 32 });
    tray = new Tray(icon);
    tray.on('click', () => toggleVisible());
    rebuildTrayMenu();
}

// Window drag and resize follow the system cursor from the main process, so they keep working over the
// portrait iframe and on transparent windows, where native edge resizing is unreliable on Windows.
function startPointerTask(kind, edge) {
    if (COMPANION && state.clickThrough) return;
    stopPointerTask();
    const start = screen.getCursorScreenPoint();
    const origin = win.getBounds();
    const [minWidth, minHeight] = win.getMinimumSize();
    const updateBounds = () => {
        if (!win || win.isDestroyed()) return stopPointerTask();
        const cursor = screen.getCursorScreenPoint();
        const dx = cursor.x - start.x;
        const dy = cursor.y - start.y;
        // setPosition grows the window ~1px per call at fractional display scaling (150%); always pin the size.
        if (kind === 'move') {
            if (Math.hypot(dx, dy) > 5) pointerTask.dragged = true;
            win.setBounds({ ...origin, x: origin.x + dx, y: origin.y + dy });
            return;
        }
        let { x, y, width, height } = origin;
        if (edge.includes('e')) width = Math.max(minWidth, origin.width + dx);
        if (edge.includes('s')) height = Math.max(minHeight, origin.height + dy);
        if (edge.includes('w')) { width = Math.max(minWidth, origin.width - dx); x = origin.x + origin.width - width; }
        if (edge.includes('n')) { height = Math.max(minHeight, origin.height - dy); y = origin.y + origin.height - height; }
        win.setBounds({ x, y, width, height });
    };
    const timer = setInterval(updateBounds, 16);
    // Safety net: never keep following the cursor if the renderer missed pointerup.
    pointerTask = { kind, timer, updateBounds, dragged: false, guard: setTimeout(stopPointerTask, 30000) };
    if (COMPANION) applyHit();
}

function stopPointerTask() {
    if (!pointerTask) return;
    clearInterval(pointerTask.timer);
    clearTimeout(pointerTask.guard);
    const { kind, dragged } = pointerTask;
    pointerTask = null;
    if (COMPANION && win && !win.isDestroyed()) {
        applyHit();
        if (kind === 'move') {
            const bounds = win.getBounds();
            const area = companionArea(bounds);
            const mini = surface === 'mini';
            const next = geometry.layout(bounds, side, characterWidth, mini ? miniSize() : bounds, area, gutter);
            side = next.side;
            win.setBounds(mini && dragged ? geometry.snapMini(next.bounds, side, area) : next.bounds);
            pushState();
        }
    }
    rememberBounds();
}

ipcMain.on('shell:command', (event, command, value) => {
    if (!win || event.sender !== win.webContents || !isRelayUrl(event.senderFrame?.url ?? '')) return;
    if ((command === 'observeConsent' || command === 'observeOpen') && (!observe ||
        event.senderFrame !== win.webContents.mainFrame || new URL(event.senderFrame.url).pathname !== '/companion')) return;
    switch (command) {
        case 'observeConsent':
            if (typeof value === 'boolean') observe.consent(value);
            break;
        case 'observeOpen':
            if (value === undefined) observe.open();
            break;
        case 'surface':
            if (!COMPANION || !['compact', 'expanded', 'mini'].includes(value?.mode) || ![value.width, value.height, value.characterWidth].every(n => Number.isFinite(n) && n > 0)) break;
            if (!['gutterX', 'gutterY'].every(key => !Object.hasOwn(value, key)
                || (Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 400))) break;
            setCompanionSurface(value.mode === 'mini' ? surfaceRequest('mini') : value);
            break;
        case 'miniBubble':
            if (COMPANION && typeof value === 'boolean') setMiniBubble(value);
            break;
        case 'hit':
            if (COMPANION && !state.clickThrough && typeof value === 'boolean') { hit = value; applyHit(); }
            break;
        case 'hide': toggleVisible(false); break;
        case 'minimize': win.minimize(); break;
        case 'compact': setCompact(Boolean(value)); break;
        case 'clickThrough': setClickThrough(Boolean(value)); break;
        case 'alwaysOnTop': setAlwaysOnTop(Boolean(value)); break;
        case 'panelAlpha': setPanelAlpha(value); break;
        case 'moveStart': startPointerTask('move'); break;
        case 'resizeStart': if (/^(n|s|e|w|ne|nw|se|sw)$/.test(String(value))) startPointerTask('resize', String(value)); break;
        case 'pointerEnd':
            if (COMPANION) pointerTask?.updateBounds();
            stopPointerTask();
            break;
        case 'menu': Menu.buildFromTemplate(menuTemplate()).popup({ window: win }); break;
        case 'state':
            if (COMPANION && !surfaceLayout) setCompanionSurface(surfaceRequest(surface, { gutter: true }), false);
            else pushState();
            break;
    }
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
    app.on('second-instance', () => toggleVisible(true));
    app.whenReady().then(async () => {
        // The overlay needs the microphone for voice input; nothing else is granted ('media' would also cover the camera).
        session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
            const audioOnly = permission === 'media' && Array.isArray(details.mediaTypes) && details.mediaTypes.length > 0 && details.mediaTypes.every(type => type === 'audio');
            callback(!CUSTOM_CHARACTER && audioOnly && isRelayUrl(details.requestingUrl ?? contents.getURL()));
        });
        session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => !CUSTOM_CHARACTER && permission === 'media' && details?.mediaType === 'audio' && isRelayUrl(requestingOrigin));
        // Links such as the 立绘 settings page open as plain windows instead of inside the overlay.
        app.on('web-contents-created', (_event, contents) => contents.setWindowOpenHandler(({ url }) => ({
            action: !CUSTOM_CHARACTER && isRelayUrl(url) ? 'allow' : 'deny',
            overrideBrowserWindowOptions: { width: 960, height: 640, autoHideMenuBar: true, title: CHARACTER_NAME + ' · 立绘设置' },
        })));
        characterIcon = await loadIcon();
        if (COMPANION) initObserve();
        createWindow();
        createTray();
        globalShortcut.register(SHORTCUT_TOGGLE, () => toggleVisible());
        globalShortcut.register(SHORTCUT_CLICK_THROUGH, () => setClickThrough(!state.clickThrough));
        if (COMPANION) {
            globalShortcut.register(SHORTCUT_MINI, toggleMini);
            globalShortcut.register(SHORTCUT_OBSERVE, observe.togglePause);
            globalShortcut.register(SHORTCUT_LOOK, lookFromHotkey);
            observe.start();
            syncSampler();
        }
    });
    app.on('before-quit', () => { quitting = true; stopLookRequests?.(); observe?.stop(); stopFullscreen?.(); pipeline?.reset(); observeWorker?.stop(); stopPointerTask(); rememberBounds(); });
    app.on('will-quit', () => {
        globalShortcut.unregisterAll();
        clearTimeout(saveTimer);
        try { fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true }); fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 4)); } catch { /* best effort */ }
    });
    app.on('window-all-closed', () => { /* stays in the tray */ });
}
