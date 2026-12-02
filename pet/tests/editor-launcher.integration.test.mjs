import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, _electron as electron } from 'playwright-core';
import { findBrowser } from '../render-overlay.mjs';

const PET = fileURLToPath(new URL('..', import.meta.url));
const ELECTRON_EXE = join(PET, 'node_modules', 'electron', 'dist', 'electron.exe');

async function launcherUrl(child) {
    const output = createInterface({ input: child.stdout });
    const timer = setTimeout(() => child.kill(), 15000);
    try {
        for await (const line of output) {
            const match = line.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[a-f0-9]+/);
            if (match) return match[0];
        }
        throw new Error('Test launcher did not open its temporary local endpoint.');
    } finally {
        clearTimeout(timer);
        output.close();
    }
}

async function saveInPage(page) {
    const result = page.waitForResponse(response => response.url().endsWith('/api/characters/save'));
    await page.locator('#edSave').click();
    const data = await (await result).json();
    assert.equal(data.ok, true, data.message);
    await page.locator('#edDesktop').waitFor({ state: 'visible' });
    return data;
}

test('the live launcher creates and reopens a Studio pack and downloads public PNGs in Chrome and Electron', {
    skip: process.platform !== 'win32' || !existsSync(ELECTRON_EXE), timeout: 90000,
}, async () => {
    const home = await mkdtemp(join(tmpdir(), 'cl-editor-live-'));
    const listeners = Array.from({ length: 3 }, () => createServer((req, res) => { res.writeHead(404); res.end(); }));
    let child, browser, shell;
    try {
        const ports = await Promise.all(listeners.map(async server => {
            server.listen(0, '127.0.0.1');
            await once(server, 'listening');
            return String(server.address().port);
        }));
        const env = { ...process.env, CHARACTER_COMPANION_HOME: home, CHARACTER_COMPANION_CONFIG: join(home, 'missing.env'),
            PORT: ports[0], CHARACTERLIFE_PORT: ports[1], CHARACTERLIFE_CONSOLE_PORT: ports[2] };
        child = spawn(process.execPath, [join(PET, 'launcher-app.mjs'), '--no-window', '--no-overlay'], {
            env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        });
        const url = await launcherUrl(child);
        browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
        const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
        page.setDefaultTimeout(12000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(url);
        await page.locator('#startBtn').click();
        await page.locator('#newCharBtn').click();
        const captures = process.env.CL_EDITOR_TEST_CAPTURE;
        if (captures) await page.screenshot({ path: join(captures, 'character-start.png') });
        await page.locator('#edStartName').fill('林屿');
        const drafted = page.waitForResponse(response => response.url().endsWith('/api/characters/draft'));
        await page.getByRole('button', { name: /逍遥旅者/ }).click();
        const draft = await (await drafted).json();
        assert.equal(draft.ok, true, draft.message);
        await page.getByRole('textbox', { name: '名字', exact: true }).fill('林屿');
        if (captures) {
            await page.locator('#edTitle').focus();
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.screenshot({ path: join(captures, 'character-editor.png') });
        }
        const first = await saveInPage(page);
        await page.keyboard.press('Escape');
        await page.locator('#characters.active').waitFor();
        assert.equal(await page.locator('#charGrid .selected').getAttribute('data-pick'), first.id);
        await page.locator('#editCharBtn').click();
        await page.getByRole('textbox', { name: '说话方式' }).fill('用短句，说话前先看一眼地图。');
        const edited = await saveInPage(page);
        assert.equal(edited.manifest.version, first.manifest.version + 1);
        const disk = JSON.parse(await readFile(join(home, 'characters', first.id, 'character.json'), 'utf8'));
        assert.equal(disk.profile.speechStyle, '用短句，说话前先看一眼地图。');
        const chromeDownload = page.waitForEvent('download');
        await page.locator('#edExport').click();
        const download = await chromeDownload;
        assert.equal(download.suggestedFilename(), '林屿-公开名片.png');
        const chromePng = await readFile(await download.path());
        assert.equal(chromePng.readUInt32BE(16), 640);
        if (captures) await download.saveAs(join(captures, 'public-card.png'));
        await page.locator('#edDesktop').click();
        await page.locator('#worlds.active').waitFor();
        assert.equal(await page.locator('#enterBtn').isDisabled(), true);

        // Use the shipping BrowserWindow and verify Electron's native download item without a save dialog.
        const electronEnv = { ...env, CL_LAUNCHER_URL: url, CL_LAUNCHER_DATA: join(home, 'electron-profile') };
        delete electronEnv.ELECTRON_RUN_AS_NODE;
        shell = await electron.launch({ executablePath: ELECTRON_EXE, args: ['--headless', '--disable-gpu', join(PET, 'shell', 'launcher.cjs')],
            env: electronEnv, timeout: 18000 });
        const window = await shell.firstWindow();
        window.setDefaultTimeout(12000);
        await window.locator('#startBtn').click();
        await window.locator(`#charGrid [data-pick="${first.id}"]`).click();
        await window.locator('#editCharBtn').click();
        assert.equal(await window.getByRole('textbox', { name: '说话方式' }).inputValue(), disk.profile.speechStyle);
        const output = join(home, 'native-download.png');
        await shell.evaluate(({ session }, destination) => {
            globalThis.cardDownload = new Promise((resolveDownload, reject) => {
                const deadline = setTimeout(() => reject(new Error('Electron download timed out.')), 10000);
                session.defaultSession.once('will-download', (_event, item) => {
                    item.setSavePath(destination);
                    item.once('done', (_doneEvent, state) => {
                        clearTimeout(deadline);
                        resolveDownload({ state, filename: item.getFilename(), type: item.getMimeType() });
                    });
                });
            });
        }, output);
        await window.locator('#edExport').click();
        assert.deepEqual(await shell.evaluate(() => globalThis.cardDownload),
            { state: 'completed', filename: '林屿-公开名片.png', type: 'image/png' });
        assert.equal((await readFile(output)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

        await page.locator('#worlds [data-back]').click();
        await page.locator('#newCharBtn').click();
        await page.locator('#edStartName').fill('无形');
        await page.locator('[data-seed="blank"]').click();
        await page.locator('#edSave').waitFor({ state: 'visible' });
        assert.deepEqual(await page.locator('#edPoints input').evaluateAll(inputs => inputs.map(input => input.valueAsNumber)), [0, 0, 0, 0]);
        const blank = await saveInPage(page);
        assert.equal(blank.manifest.profile.age, null);
        assert.equal(blank.manifest.profile.occupation, '');
        assert.equal(blank.manifest.profile.speechStyle, '');
        assert.deepEqual(blank.manifest.profile.goals, []);
        assert.equal(blank.tuning, undefined);
        assert.equal(existsSync(join(home, 'data', 'characters', blank.id, 'instances')), false);
        assert.deepEqual(errors, []);
    } finally {
        if (shell) await shell.close();
        if (browser) await browser.close();
        if (child && child.exitCode == null && child.signalCode == null) {
            const exited = once(child, 'exit');
            child.kill();
            await exited;
        }
        await Promise.all(listeners.filter(server => server.listening).map(server => new Promise(done => server.close(done))));
        if (dirname(resolve(home)) === resolve(tmpdir()) && basename(home).startsWith('cl-editor-live-')) {
            await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        }
    }
});
