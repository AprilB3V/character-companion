import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const entry = new URL('../shell/main.cjs', import.meta.url);
const localRequire = createRequire(entry);
const source = readFileSync(entry, 'utf8');
const legacyState = { width: 410, height: 521, x: 15, y: 32, compact: true, compactWidth: 275, compactHeight: 311 };

async function shell(env = {}, saved = legacyState) {
    const app = new EventEmitter();
    const ipcMain = new EventEmitter();
    const area = { x: 0, y: 0, width: 1800, height: 1000 };
    const result = { mouse: [], cursor: { x: 0, y: 0 } };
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
    const electron = { app, ipcMain, BrowserWindow, Tray, Menu: { buildFromTemplate: items => items }, nativeImage: { createFromPath: () => icon }, globalShortcut: { register() {}, unregisterAll() {} }, session: { defaultSession: { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} } }, screen: { getPrimaryDisplay: () => ({ workArea: area }), getDisplayMatching: () => ({ workArea: area }), getDisplayNearestPoint: () => ({ workArea: area }), getCursorScreenPoint: () => result.cursor } };
    const files = { readFileSync: () => JSON.stringify(saved), mkdirSync() {}, writeFileSync: (_path, data) => { result.saved = JSON.parse(data); } };
    const requireMock = name => name === 'electron' ? electron : name === 'node:fs' ? files : localRequire(name);
    const run = new Function('require', 'process', '__dirname', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'fetch', source);
    run(requireMock, { env }, import.meta.dirname, callback => { result.tick = callback; }, () => {}, () => {}, () => {}, async () => ({ ok: false }));
    await new Promise(done => setImmediate(done));
    result.send = (command, value) => ipcMain.emit('shell:command', { sender: result.win.webContents, senderFrame: { url: result.url } }, command, value);
    result.quit = () => { app.emit('before-quit'); app.emit('will-quit'); };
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
    }
});
