import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { surfaceRequest } from '../companion/model.mjs';

const entry = new URL('../shell/main.cjs', import.meta.url);
const localRequire = createRequire(entry);
const source = readFileSync(entry, 'utf8');
const legacyState = { width: 410, height: 521, x: 15, y: 32, compact: true, compactWidth: 275, compactHeight: 311 };
const dataRoot = mkdtempSync(join(tmpdir(), 'companion-shell-test-'));
const openShells = new Set();
after(() => {
    for (const quit of openShells) quit();
    rmSync(dataRoot, { recursive: true, force: true });
});

async function shell(env = {}, saved = legacyState) {
    env = { JINGJING_ELECTRON_DATA: mkdtempSync(join(dataRoot, 'data-')), ...env };
    const app = new EventEmitter();
    const ipcMain = new EventEmitter();
    const area = { x: 0, y: 0, width: 1800, height: 1000 };
    const result = { looks: [], mouse: [], cursor: { x: 0, y: 0 }, shortcuts: new Map(), data: env.JINGJING_ELECTRON_DATA, resets: 0 };
    const displayAt = x => ({ workArea: x < 0 ? { ...area, x: -area.width } : area });
    class BrowserWindow extends EventEmitter {
        constructor(options) {
            super();
            result.options = options;
            result.win = this;
            this.webContents = new EventEmitter();
            this.webContents.send = (channel, value) => { result[channel] = value; };
        }
        getBounds() { return { ...this.bounds }; }
        setBounds(bounds) { this.bounds = { ...bounds }; }
        getMinimumSize() { return [0, 0]; }
        isDestroyed() { return false; }
        isVisible() { return true; }
        isMinimized() { return false; }
        setAlwaysOnTop() {}
        setIgnoreMouseEvents(ignore, options) { assert.deepEqual(options, { forward: true }); result.mouse.push(ignore); }
        loadURL(url) { result.url = url; this.webContents.mainFrame = { url }; }
    }
    class Tray extends EventEmitter {
        setContextMenu(menu) { result.menu = menu; }
        setToolTip() {}
    }
    Object.assign(app, { setPath() {}, commandLine: { appendSwitch() {} }, requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(), getFileIcon: () => icon });
    const icon = { resize() {} };
    const electron = {
        app, ipcMain, BrowserWindow, Tray, Menu: { buildFromTemplate: items => items },
        shell: { openPath: async path => { result.opened = path; return ''; } },
        nativeImage: { createFromPath: () => icon },
        globalShortcut: { register: (name, callback) => result.shortcuts.set(name, callback), unregisterAll() {} },
        session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } },
        screen: {
            getPrimaryDisplay: () => displayAt(0),
            getDisplayMatching: bounds => displayAt(bounds.x + bounds.width / 2),
            getDisplayNearestPoint: point => displayAt(point.x),
            getCursorScreenPoint: () => result.cursor,
        },
    };
    const files = { readFileSync: () => JSON.stringify(saved), mkdirSync() {}, writeFileSync: (_path, data) => { result.saved = JSON.parse(data); } };
    const fullscreen = { watchFullscreen: (callback, options) => {
        result.foreground = callback;
        result.observeSample = options?.onSample;
        return () => { result.foreground = undefined; result.observeSample = undefined; };
    } };
    const pipeline = { ...localRequire('../observe/pipeline.cjs'), createObservePipeline: options => {
        result.pipeline = options;
        return { sample: async sample => { result.lastSample = sample; }, lookNow: async ticket => { result.looks.push(ticket); },
            reset: () => { result.resets++; } };
    } };
    const requests = { watchLookRequests: options => {
        result.subscription = options;
        return () => { result.subscription = undefined; };
    } };
    const mocks = { '../observe/requests.cjs': requests, electron, 'node:fs': files, './companion-fullscreen.cjs': fullscreen, '../observe/pipeline.cjs': pipeline };
    const requireMock = name => mocks[name] ?? localRequire(name);
    const run = new Function('require', 'process', '__dirname', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'fetch', source);
    run(requireMock, { env }, import.meta.dirname, callback => { result.tick = callback; }, () => {}, () => {}, () => {}, async () => ({ ok: false }));
    await new Promise(done => setImmediate(done));
    result.send = (command, value, senderFrame = result.win.webContents.mainFrame) => ipcMain.emit('shell:command', { sender: result.win.webContents, senderFrame }, command, value);
    result.quit = () => {
        if (!openShells.delete(result.quit)) return;
        app.emit('before-quit');
        app.emit('will-quit');
    };
    openShells.add(result.quit);
    result.item = label => result.menu.find(item => item.label === label);
    result.observeMenu = () => result.menu.find(item => item.label?.startsWith('屏幕观察'));
    result.observeItem = label => result.observeMenu().submenu.find(item => item.label === label);
    return result;
}

test('companion routes, tray requests, drag flip and independent persisted anchor', async () => {
    const runtime = await shell();
    assert.equal(new URL(runtime.url).pathname + new URL(runtime.url).search, '/companion?shell=1');
    assert.equal(runtime.options.resizable, false);
    const initial = { x: 1136, y: 416, width: 640, height: 560 };
    assert.deepEqual(runtime.win.getBounds(), initial);
    const diary = () => runtime.menu.find(item => item.label === '摊开日记');
    const resize = (mode, width, height) => runtime.send('surface', { mode, width, height, characterWidth: 180 });
    diary().click();
    assert.equal(runtime['shell:request'], 'expand');
    assert.equal(diary().checked, false);
    resize('expanded', 1000, 700);
    assert.deepEqual(runtime.win.getBounds(), { x: 776, y: 276, width: 1000, height: 700 });
    assert.equal(diary().checked, true);
    diary().click();
    assert.equal(runtime['shell:request'], 'collapse');
    resize('compact', 640, 560);
    assert.deepEqual(runtime.win.getBounds(), initial);
    runtime.send('moveStart');
    runtime.cursor = { x: -1000, y: 0 };
    runtime.send('pointerEnd');
    assert.equal(runtime['shell:state'].side, 'left');
    resize('expanded', 1000, 700);
    assert.deepEqual(runtime.win.getBounds(), { x: 596, y: 276, width: 1000, height: 700 });
    runtime.quit();
    assert.deepEqual(runtime.saved.companion, { side: 'left', anchorX: 596, anchorY: 976 });
    for (const [key, value] of Object.entries(legacyState)) assert.equal(runtime.saved[key], value);
    const restored = await shell({}, runtime.saved);
    assert.deepEqual(restored.win.getBounds(), { ...initial, x: 596 });
});

test('deduplicates forwarded hit transitions, honors pointer capture, manual override and reload', async () => {
    const runtime = await shell();
    for (const [command, value] of [['hit', false], ['hit', true], ['hit', true], ['moveStart'], ['hit', false], ['pointerEnd'], ['clickThrough', true], ['hit', true], ['moveStart'], ['clickThrough', false], ['hit', true]]) runtime.send(command, value);
    assert.deepEqual(runtime.mouse, [true, false, true, false]);
    runtime.win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    assert.deepEqual(runtime.mouse, [true, false, true, false, true]);
});

test('custom characters use the companion page too', async () => {
    const runtime = await shell({ CL_COMPANION_PACK: 'example', CL_COMPANION_NAME: '小青' });
    assert.equal(new URL(runtime.url).pathname + new URL(runtime.url).search, '/companion?shell=1');
    assert.equal(runtime.options.resizable, false);
    assert.equal(runtime.options.title, '小青');
    assert.ok(runtime.menu.some(item => item.label === '摊开日记'));
    runtime.send('surface', { mode: 'expanded', width: 740, height: 700, characterWidth: 270 });
    assert.deepEqual(runtime.win.getBounds(), { x: 1036, y: 276, width: 740, height: 700 });
});

test('surface rejects invalid gutter on either axis and lets a valid margin extend beyond the work area', async () => {
    const runtime = await shell();
    const initial = runtime.win.getBounds();
    const expanded = { mode: 'expanded', width: 1000, height: 700, characterWidth: 180, gutterX: 0, gutterY: 0 };
    for (const axis of ['gutterX', 'gutterY']) {
        for (const value of [401, 400.1, -1, NaN, Infinity, '100', null, undefined]) {
            runtime.send('surface', { ...expanded, [axis]: value });
            assert.deepEqual(runtime.win.getBounds(), initial, `${axis}=${value}`);
            assert.equal(runtime.menu.find(item => item.label === '摊开日记').checked, false);
        }
    }
    runtime.send('surface', expanded);
    assert.deepEqual(runtime.win.getBounds(), { x: 776, y: 276, width: 1000, height: 700 });
    runtime.send('surface', { ...expanded, gutterX: 400, gutterY: 400 });
    assert.deepEqual(runtime.win.getBounds(), { x: 1176, y: 676, width: 1000, height: 700 });
});

test('legacy routes keep their old sizing and ignore new commands', async () => {
    for (const env of [{ JINGJING_LEGACY_OVERLAY: '1' }, { JINGJING_LEGACY_OVERLAY: '1', CL_COMPANION_PACK: 'example' }]) {
        const runtime = await shell(env);
        assert.equal(new URL(runtime.url).pathname, '/overlay');
        assert.equal(runtime.options.resizable, true);
        assert.equal(runtime.options.width, env.CL_COMPANION_PACK ? legacyState.width : legacyState.compactWidth);
        runtime.send('hit', false);
        runtime.send('surface', { mode: 'expanded', width: 1000, height: 700, characterWidth: 180 });
        assert.deepEqual(runtime.mouse, []);
        assert.equal(runtime.win.getBounds().width, runtime.options.width);
        assert.equal(runtime.shortcuts.has('Control+Alt+M'), false);
        assert.equal(runtime.foreground, undefined);
    }
});

test('mini shortcut, tray and first page handshake preserve the saved corner on the secondary monitor', async () => {
    const saved = { ...legacyState, companion: { side: 'right', anchorX: 0, anchorY: 850 } };
    const runtime = await shell({}, saved);
    runtime.send('state');
    const compact = runtime.win.getBounds();
    runtime.shortcuts.get('Control+Alt+M')();
    const whale = { x: -72, y: 778, width: 72, height: 72 };
    assert.deepEqual(runtime.win.getBounds(), whale);
    assert.equal(runtime.item('小鱼模式').checked, true);
    runtime.send('miniBubble', 'true');
    assert.deepEqual(runtime.win.getBounds(), whale);
    runtime.send('miniBubble', true);
    assert.deepEqual(runtime.win.getBounds(), { ...whale, x: -352, width: 352 });
    runtime.quit();
    assert.deepEqual(runtime.saved.companion, saved.companion);
    const restored = await shell({}, runtime.saved);
    assert.deepEqual(restored.win.getBounds(), whale);
    restored.send('state');
    assert.equal(restored['shell:state'].surface, 'mini');
    restored.item('小鱼模式').click();
    assert.deepEqual(restored.win.getBounds(), compact);
    assert.equal(restored['shell:state'].side, 'right');
});

test('mini snaps on a drag, preserves its whale while the bubble changes, and ignores a stationary press', async () => {
    const runtime = await shell({}, { mini: true, companion: { side: 'left', anchorX: 12, anchorY: 300 } });
    runtime.send('moveStart');
    runtime.send('pointerEnd');
    assert.equal(runtime.win.getBounds().x, 12);
    runtime.send('moveStart');
    runtime.send('miniBubble', true);
    runtime.cursor = { x: -8, y: -216 };
    runtime.send('pointerEnd');
    assert.deepEqual(runtime.win.getBounds(), { x: 4, y: 4, width: 352, height: 72 });
    runtime.send('miniBubble', false);
    assert.deepEqual(runtime.win.getBounds(), { x: 4, y: 4, width: 72, height: 72 });
});

test('fullscreen restores the exact prior layout until the user chooses a surface', async () => {
    const runtime = await shell();
    assert.equal(runtime.item('全屏时自动缩小').checked, true);
    runtime.send('surface', { mode: 'expanded', width: 860, height: 760, characterWidth: 300 });
    const journal = runtime.win.getBounds();
    runtime.foreground(true);
    assert.equal(runtime['shell:state'].surface, 'mini');
    runtime.send('state');
    runtime.foreground(false);
    assert.equal(runtime['shell:state'].surface, 'expanded');
    assert.deepEqual(runtime.win.getBounds(), journal);
    runtime.foreground(true);
    runtime.send('surface', surfaceRequest('compact', { gutter: true }));
    runtime.foreground(true);
    runtime.foreground(false);
    assert.equal(runtime['shell:state'].surface, 'compact');
    runtime.send('surface', surfaceRequest('mini'));
    runtime.foreground(true);
    runtime.foreground(false);
    assert.equal(runtime['shell:state'].surface, 'mini');
});

test('disabling auto-mini restores an automatic shrink and keeps the preference after restart', async () => {
    const runtime = await shell();
    runtime.foreground(true);
    runtime.item('全屏时自动缩小').click({ checked: false });
    assert.equal(runtime['shell:state'].surface, 'compact');
    assert.equal(runtime.foreground, undefined);
    runtime.quit();
    const restored = await shell({}, runtime.saved);
    assert.equal(restored.item('全屏时自动缩小').checked, false);
    assert.equal(restored.foreground, undefined);
    restored.item('全屏时自动缩小').click({ checked: true });
    restored.foreground(true);
    assert.equal(restored['shell:state'].surface, 'mini');
    restored.quit();
    assert.equal(restored.saved.autoMini, true);
    assert.notEqual(restored.saved.mini, true, 'an automatic shrink never overwrites the manual choice');
});

test('restarting during fullscreen remembers an automatic mini and restores its journal on exit', async () => {
    const runtime = await shell();
    runtime.send('surface', surfaceRequest('expanded', { gutter: true }));
    const journal = runtime.win.getBounds();
    runtime.foreground(true);
    runtime.quit();
    const restored = await shell({}, runtime.saved);
    restored.send('state');
    assert.equal(restored['shell:state'].surface, 'mini');
    restored.foreground(true);
    restored.foreground(false);
    assert.equal(restored['shell:state'].surface, 'expanded');
    assert.deepEqual(restored.win.getBounds(), journal);
    restored.quit();
    assert.equal(restored.saved.autoReturn, undefined);
});

const observeEnv = { JINGJING_OBSERVE_TOKEN: 'fixture', CL_COMPANION_SAVE_ID: 'fixture-life', CL_COMPANION_ENTRY: 'desktop' };

test('the hotkey and tray share the consent gate and the ticket channel follows observation', async () => {
    const runtime = await shell(observeEnv);
    const hotkey = runtime.shortcuts.get('Control+Alt+L');
    const item = () => runtime.observeItem('让她看一眼');
    assert.equal(item().enabled, false);
    hotkey();
    runtime.observeItem('开启屏幕观察').click({ checked: true });
    hotkey();
    assert.deepEqual(runtime.looks, []);
    assert.equal(runtime.subscription, undefined);
    runtime.send('observeConsent', true);
    assert.equal(item().enabled, true);
    assert.equal(runtime.subscription.token, 'fixture');
    hotkey();
    item().click();
    runtime.subscription.lookNow('fixture-ticket');
    assert.deepEqual(runtime.looks, ['hotkey', 'hotkey', 'fixture-ticket']);
    runtime.pipeline.onLooking(true);
    assert.equal(runtime['shell:state'].observe.vision, false);
    assert.equal(runtime['shell:state'].observe.looking, true);
    runtime.observeItem('暂停直到我恢复').click();
    hotkey();
    assert.equal(item().enabled, false);
    assert.equal(runtime.subscription, undefined);
    assert.equal(runtime.looks.length, 3);
    runtime.observeItem('恢复观察').click();
    assert.ok(runtime.subscription);
    runtime.quit();
    assert.equal(runtime.subscription, undefined);
});

test('observation consent can only answer a pending tray request from the relay main frame', async () => {
    const runtime = await shell(observeEnv);
    const enable = checked => runtime.observeItem('开启屏幕观察').click({ checked });
    const state = () => runtime['shell:state'].observe;
    runtime.send('state');
    const initial = { enabled: false, consented: false, paused: false, pausedUntil: null, vision: false, looking: false };
    assert.deepEqual(state(), initial);
    runtime.send('observeConsent', true);
    runtime.shortcuts.get('Control+Alt+O')();
    assert.deepEqual(state(), initial);
    enable(true);
    assert.equal(runtime['shell:request'], 'observeConsent');
    assert.deepEqual(state(), { ...initial, enabled: true });
    assert.equal(runtime.observeSample, undefined);
    runtime.send('observeConsent', 'yes');
    runtime.send('observeConsent', true, { url: runtime.url });
    runtime.send('observeConsent', true, { url: 'https://example.test/' });
    runtime.win.webContents.mainFrame.url = new URL('/portrait', runtime.url).href;
    runtime.send('observeConsent', true);
    runtime.win.webContents.mainFrame.url = runtime.url;
    assert.equal(state().consented, false);
    runtime.send('observeConsent', false);
    assert.deepEqual(state(), initial);
    enable(true);
    enable(false);
    runtime.send('observeConsent', true);
    assert.equal(runtime.observeSample, undefined);
    enable(true);
    runtime.send('observeConsent', true);
    assert.equal(state().consented, true);
    assert.equal(typeof runtime.observeSample, 'function');
    runtime.observeSample(null);
    assert.equal(runtime.lastSample, null);
    runtime.item('全屏时自动缩小').click({ checked: false });
    runtime.foreground(true);
    assert.equal(runtime['shell:state'].surface, 'compact');
    assert.equal(typeof runtime.observeSample, 'function');
    enable(false);
    assert.equal(runtime.foreground, undefined);
    runtime.quit();
});

test('tray, file edits and the pause shortcut update persisted observation policy', async () => {
    const runtime = await shell(observeEnv);
    const file = join(runtime.data, 'observe-settings.json');
    const state = () => runtime['shell:state'].observe;
    runtime.observeItem('开启屏幕观察').click({ checked: true });
    runtime.send('observeConsent', true);
    runtime.observeItem('允许她看截图（发给模型）').click({ checked: true });
    runtime.pipeline.onLooking(true);
    assert.equal(state().looking, true);
    runtime.pipeline.onLooking(false);
    runtime.observeItem('暂停 30 分钟').click();
    assert.equal(state().paused, true);
    assert.ok(Math.abs(state().pausedUntil - Date.now() - 30 * 60_000) < 5000);
    assert.equal(runtime.observeSample, undefined);
    assert.equal(typeof runtime.foreground, 'function');
    runtime.observeItem('暂停到明天').click();
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    assert.equal(state().pausedUntil, +midnight);
    const shortcut = runtime.shortcuts.get('Control+Alt+O');
    shortcut();
    assert.equal(state().paused, false);
    shortcut();
    assert.equal(state().pausedUntil, 'forever');
    runtime.send('observeOpen', 'another-path');
    assert.equal(runtime.opened, undefined);
    runtime.send('observeOpen');
    assert.equal(runtime.opened, file);
    runtime.observeItem('编辑名单…').click();
    const savedSettings = JSON.parse(readFileSync(file));
    assert.equal(savedSettings.pausedUntil, 'forever');
    const beforeBudgetUpdate = runtime.resets;
    writeFileSync(file, JSON.stringify({ ...savedSettings, budget: { count: 1 } }));
    runtime.pipeline.getSettings();
    assert.equal(runtime.resets, beforeBudgetUpdate);
    writeFileSync(file, JSON.stringify({ ...savedSettings, pausedUntil: null, listMode: 'whitelist' }));
    assert.equal(runtime.pipeline.getSettings().listMode, 'whitelist');
    assert.equal(typeof runtime.observeSample, 'function');
    runtime.quit();
    const restored = await shell({ ...observeEnv, JINGJING_ELECTRON_DATA: runtime.data });
    restored.send('state');
    assert.deepEqual(restored['shell:state'].observe, {
        enabled: true, consented: true, paused: false, pausedUntil: null, vision: true, looking: false,
    });
    restored.quit();
});

test('observation stays off without a token, on another origin, and for the original save', async () => {
    const titles = new Map([['JINGJING_OBSERVE_TOKEN', '需要重新进入'], ['JINGJING_RELAY_ORIGIN', '需要重新进入'],
        ['CL_COMPANION_SAVE_ID', '需要新开一段'], ['CL_COMPANION_ENTRY', '需要从世界进入'], ['CL_COMPANION_LIFE_LEGACY', '旧记录还没升级']]);
    for (const override of [{ JINGJING_OBSERVE_TOKEN: '' }, { JINGJING_RELAY_ORIGIN: 'http://example.test' }, { CL_COMPANION_SAVE_ID: '' },
        { CL_COMPANION_ENTRY: '' }, { CL_COMPANION_LIFE_LEGACY: '1' }]) {
        const runtime = await shell({ ...observeEnv, ...override });
        assert.equal(runtime.observeItem('开启屏幕观察').enabled, false);
        assert.equal(runtime.observeMenu().label, `屏幕观察（${titles.get(Object.keys(override)[0])}）`);
        runtime.observeItem('开启屏幕观察').click({ checked: true });
        runtime.send('observeConsent', true);
        runtime.shortcuts.get('Control+Alt+O')();
        runtime.send('state');
        assert.equal(runtime['shell:state'].observe.enabled, false);
        assert.equal(runtime.observeSample, undefined);
        runtime.quit();
    }
});

test('a timed pause resumes the shared sampler automatically at expiry', async t => {
    const runtime = await shell(observeEnv);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 6) });
    runtime.observeItem('开启屏幕观察').click({ checked: true });
    runtime.send('observeConsent', true);
    runtime.observeItem('暂停 30 分钟').click();
    t.mock.timers.tick(30 * 60_000 - 1);
    assert.equal(runtime.observeSample, undefined);
    t.mock.timers.tick(1);
    assert.equal(typeof runtime.observeSample, 'function');
    assert.equal(runtime['shell:state'].observe.pausedUntil, null);
    runtime.quit();
});

test('the consent card temporarily opens a clickable surface for a click-through mini', async () => {
    const runtime = await shell(observeEnv, { mini: true, clickThrough: true });
    runtime.observeItem('开启屏幕观察').click({ checked: true });
    assert.equal(runtime['shell:state'].surface, 'compact');
    assert.equal(runtime.mouse.at(-1), false);
    runtime.send('observeConsent', false);
    assert.equal(runtime['shell:state'].surface, 'mini');
    assert.equal(runtime.mouse.at(-1), true);
    runtime.quit();
});
