import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { surfaceRequest } from '../companion/model.mjs';

const entry = new URL('../shell/main.cjs', import.meta.url);
const localRequire = createRequire(entry);
const source = readFileSync(entry, 'utf8');
const legacyState = { width: 410, height: 521, x: 15, y: 32, compact: true, compactWidth: 275, compactHeight: 311 };

async function shell(env = {}, saved = legacyState) {
    const app = new EventEmitter();
    const ipcMain = new EventEmitter();
    const area = { x: 0, y: 0, width: 1800, height: 1000 };
    const result = { mouse: [], cursor: { x: 0, y: 0 }, shortcuts: new Map() };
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
        loadURL(url) { result.url = url; }
    }
    class Tray extends EventEmitter {
        setContextMenu(menu) { result.menu = menu; }
        setToolTip() {}
    }
    Object.assign(app, { setPath() {}, commandLine: { appendSwitch() {} }, requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(), getFileIcon: () => icon });
    const icon = { resize() {} };
    const electron = {
        app, ipcMain, BrowserWindow, Tray, Menu: { buildFromTemplate: items => items },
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
    const fullscreen = { watchFullscreen: callback => {
        result.foreground = callback;
        return () => { result.foreground = undefined; };
    } };
    const mocks = { electron, 'node:fs': files, './companion-fullscreen.cjs': fullscreen };
    const requireMock = name => mocks[name] ?? localRequire(name);
    const run = new Function('require', 'process', '__dirname', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'fetch', source);
    run(requireMock, { env }, import.meta.dirname, callback => { result.tick = callback; }, () => {}, () => {}, () => {}, async () => ({ ok: false }));
    await new Promise(done => setImmediate(done));
    result.send = (command, value) => ipcMain.emit('shell:command', { sender: result.win.webContents, senderFrame: { url: result.url } }, command, value);
    result.quit = () => { app.emit('before-quit'); app.emit('will-quit'); };
    result.item = label => result.menu.find(item => item.label === label);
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
