import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import fullscreen from '../shell/companion-fullscreen.cjs';

const monitor = { left: -2560, top: -200, right: 0, bottom: 1240 };
const sample = { className: 'GameWindow', processId: 17, bounds: monitor, monitor };
const read = (overrides = {}) => fullscreen.parseFullscreenSample(JSON.stringify({ ...sample, ...overrides }), 25);

test('compares all four edges against the foreground monitor at its desktop coordinates', () => {
    assert.equal(read(), true);
    assert.equal(read({ bounds: { left: -2600, top: -300, right: 100, bottom: 1300 } }), true);
    for (const [edge, offset] of [['left', 1], ['top', 1], ['right', -1], ['bottom', -48]]) {
        assert.equal(read({ bounds: { ...monitor, [edge]: monitor[edge] + offset } }), false);
    }
    assert.equal(read({ monitor: { left: 0, top: 0, right: 1920, bottom: 1080 } }), false);
});

test('desktop and taskbar windows are never fullscreen and our own focus gives no observation', () => {
    for (const className of ['WorkerW', 'Progman', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']) {
        assert.equal(read({ className }), false);
    }
    assert.equal(read({ processId: 25 }), null);
});

test('malformed or incomplete samples do not end a fullscreen session', () => {
    for (const line of ['', 'oops', '{}', '[]', 'null']) {
        assert.equal(fullscreen.parseFullscreenSample(line, 25), null);
    }
    for (const bad of [{ className: '' }, { processId: '17' }, { bounds: null },
        { monitor: { ...monitor, left: '0' } }, { bounds: { ...monitor, top: monitor.bottom } }]) {
        assert.equal(read(bad), null);
    }
});

test('the watcher deduplicates split JSON lines, recovers on helper exit and stops idempotently', () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    let kills = 0;
    child.kill = () => { kills++; };
    const events = [];
    const stop = fullscreen.watchFullscreen(value => events.push(value), { platform: 'win32', spawnProcess: () => child });
    const line = JSON.stringify({ ...sample, processId: process.pid + 1 });
    child.stdout.write(line.slice(0, 24));
    child.stdout.write(line.slice(24) + '\r\n' + line + '\n');
    child.stdout.write('null\n' + JSON.stringify({ ...sample, processId: process.pid }) + '\n');
    assert.deepEqual(events, [true]);
    child.stdout.write(JSON.stringify({ ...sample, className: 'Progman', processId: process.pid + 1 }) + '\n' + line + '\n');
    assert.deepEqual(events, [true, false, true]);
    child.emit('close', 1);
    assert.deepEqual(events, [true, false, true, false]);
    stop();
    stop();
    assert.equal(kills, 0);
    child.stdout.end(line + '\n');
    assert.deepEqual(events, [true, false, true, false]);

    const running = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() { kills++; } });
    const cancel = fullscreen.watchFullscreen(assert.fail, { platform: 'win32', spawnProcess: () => running });
    cancel();
    cancel();
    assert.equal(kills, 1);
    running.stdout.end(line + '\n');
});

test('unavailable PowerShell and non-Windows systems silently disable the watcher', () => {
    let spawns = 0;
    const unavailable = () => { spawns++; throw new Error('unavailable'); };
    fullscreen.watchFullscreen(assert.fail, { platform: 'linux', spawnProcess: unavailable })();
    assert.equal(spawns, 0);
    fullscreen.watchFullscreen(assert.fail, { platform: 'win32', spawnProcess: unavailable })();
    assert.equal(spawns, 1);
    const changes = [];
    fullscreen.watchFullscreen(value => changes.push(value), { platform: 'win32', spawnProcess: unavailable, initiallyActive: true })();
    assert.deepEqual(changes, [false], 'a missing helper releases a restored automatic mini');
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() {} });
    const stop = fullscreen.watchFullscreen(assert.fail, { platform: 'win32', spawnProcess: () => child });
    child.emit('error', new Error('ENOENT'));
    child.emit('close', -1);
    stop();
});
