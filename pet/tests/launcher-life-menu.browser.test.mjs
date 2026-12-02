import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { findBrowser } from '../render-overlay.mjs';
import { writeState } from '../launcher/session.mjs';

test('the normal menu keeps the selected life on enter, double-click and continue; only explicit original uses the legacy shop', { timeout: 60000 }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'cl-menu-life-'));
    const config = join(home, 'fixture.env');
    await writeFile(config, 'DEEPSEEK_API_KEY=local-unused\nDEEPSEEK_MODEL=local-fixture\nDEEPSEEK_BASE_URL=http://127.0.0.1:1\n');
    const app = fileURLToPath(new URL('../launcher-app.mjs', import.meta.url));
    const child = spawn(process.execPath, [app, '--no-window', '--no-overlay'], {
        env: { ...process.env, CHARACTER_COMPANION_HOME: home, CHARACTER_COMPANION_CONFIG: config, JINGJING_GAME_STATE_PATH: join(home, 'reader.json') },
        windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = once(child, 'exit');
    let browser;
    t.after(async () => {
        try { await browser?.close(); }
        finally {
            if (child.exitCode === null) child.kill();
            await exited;
            await rm(home, { recursive: true, force: true });
        }
    });
    let location;
    for await (const line of createInterface({ input: child.stdout })) {
        location = line.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[a-f0-9]+/)?.[0];
        if (location) break;
    }
    assert.ok(location);
    browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const submitted = [];
    // Exercise the real menu and save API; prevent any game or model startup.
    await page.route('**/api/enter', async route => {
        submitted.push(route.request().postDataJSON());
        await route.fulfill({ json: { ok: false, message: '请求已记录' } });
    });
    await page.goto(location);
    await page.locator('#startBtn').click();
    await page.locator('[data-pick="jingjing"]').click();
    await page.locator('#toWorldsBtn').click();
    const shop = page.locator('[data-world="probably-stolen"]');
    await page.locator('[data-world="desktop"]').click();
    await page.getByText('新建独立存档', { exact: true }).click();
    await page.locator('#lifeName').fill('A');
    await page.locator('#lifeCreate').click();
    await page.getByText('已选中「A」。', { exact: true }).waitFor();
    const saveId = await page.locator('#lifeSelect').inputValue();
    assert.ok(saveId);
    const pair = { characterId: 'jingjing', worldId: 'probably-stolen' };
    const named = { ...pair, saveId };
    await shop.click();
    assert.equal(await page.locator('#lifeSelect').inputValue(), saveId);
    const permission = page.locator('#set-probably-stolen-game-actions');
    assert.equal(await permission.isChecked(), false);
    const saved = page.waitForResponse(response => response.url().endsWith('/api/world-setting'));
    await permission.check();
    assert.equal((await (await saved).json()).ok, true);
    async function expectEnter(click, expected) {
        const result = page.waitForResponse(response => new URL(response.url()).pathname === '/api/enter');
        await click();
        await result;
        await page.locator('#busy.show').waitFor({ state: 'hidden' });
        assert.deepEqual(submitted.at(-1), expected);
    }
    await expectEnter(() => page.locator('#enterBtn').click(), named);
    await expectEnter(() => shop.dblclick(), named);
    await page.locator('#lifeSelect').selectOption('');
    assert.equal(await permission.isChecked(), false, 'a named grant never enables the original life');
    await expectEnter(() => page.locator('#enterBtn').click(), pair);
    await writeState(join(home, 'launcher', 'state.json'), { last: named, active: null });
    await page.reload();
    await expectEnter(() => page.locator('#continueBtn').click(), named);
    assert.equal(submitted.length, 4);
});
