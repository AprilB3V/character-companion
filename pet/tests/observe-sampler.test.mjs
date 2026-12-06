import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import fullscreen from '../shell/companion-fullscreen.cjs';
import ocr from '../observe/ocr.cjs';
import samplerEnv from '../observe/sampler-env.cjs';

const monitor = { left: -2560, top: 0, right: 0, bottom: 1440 };
const windowSample = {
    processId: process.pid + 1, className: 'Example', bounds: monitor, monitor, windowId: '4',
    processName: 'Game.exe', parentNames: ['Steam.exe'], title: 'Example', isPassword: null,
};

function watch(onSample, sampleTimeoutMs) {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() {} });
    const events = [];
    let args;
    const stop = fullscreen.watchFullscreen(active => events.push(active), {
        platform: 'win32', onSample, sampleTimeoutMs,
        spawnProcess: (_command, commandArgs) => { args = commandArgs; return child; },
    });
    return { args, child, events, stop };
}

test('only an observation subscriber enables foreground metadata on the shared sampler', () => {
    const base = watch();
    assert.ok(!base.args.includes('-Observe'));
    base.stop();
    const samples = [];
    const { args, child, events, stop } = watch(sample => samples.push(sample));
    assert.ok(args.includes('-Observe'));
    for (const sample of [windowSample, { ...windowSample, isPassword: true }, { ...windowSample, processId: process.pid }]) {
        child.stdout.write(JSON.stringify(sample) + '\r\n');
    }
    assert.deepEqual(samples[0], { ...windowSample, fullscreen: true });
    assert.equal(samples[1].isPassword, true);
    assert.equal(samples[2].processId, process.pid);
    assert.deepEqual(events, [true]);
    stop();
});

test('unusable foreground samples and disconnects invalidate the last observation', () => {
    const samples = [];
    const { child } = watch(sample => samples.push(sample));
    for (const sample of [null, { ...windowSample, isPassword: undefined }, { ...windowSample, parentNames: 'bad' },
        { ...windowSample, bounds: { ...monitor, left: 5000 } }]) {
        child.stdout.write(JSON.stringify(sample) + '\n');
    }
    child.emit('close', 1);
    assert.deepEqual(samples, Array(5).fill(null));
});

test('a stalled sampler revokes an authorized window without waiting for a helper exit', async () => {
    const samples = [];
    const { child, stop } = watch(sample => samples.push(sample), 10);
    child.stdout.write(JSON.stringify(windowSample) + '\n');
    await new Promise(done => setTimeout(done, 25));
    assert.equal(samples.length, 2);
    assert.equal(samples[1], null);
    stop();
});

test('PowerShell worker environments omit the relay token with Windows variable-name casing', () => {
    assert.deepEqual(samplerEnv.workerEnvironment({ Jingjing_Observe_Token: 'dummy', PATH: 'local' }), { PATH: 'local' });
});

test('local OCR pipes image bytes on stdin and handles unavailable language packs or invalid output', async () => {
    const png = Buffer.from([137, 80, 78, 71]);
    for (const [output, expected] of [['{"text":"sample"}', 'sample'], ['null', null], ['?', null]]) {
        const result = await ocr.recognizeText(png, {
            platform: 'win32',
            run(command, args, options, done) {
                assert.equal(command, 'powershell.exe');
                assert.equal(args.at(-1).split(/[\\/]/).at(-1), 'ocr.ps1');
                assert.equal(options.windowsHide, true);
                const stdin = new PassThrough();
                stdin.once('data', chunk => assert.deepEqual(chunk, png));
                stdin.once('finish', () => done(null, output));
                return { stdin };
            },
        });
        assert.equal(result, expected);
    }
});

test('cancellation or unsupported platforms skip OCR', async () => {
    for (const options of [{ platform: 'linux' }, { platform: 'win32', signal: AbortSignal.abort() }]) {
        assert.equal(await ocr.recognizeText(Buffer.of(1), { ...options, run: assert.fail }), null);
    }
});
