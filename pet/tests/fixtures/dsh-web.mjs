import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';
import { findBrowser } from '../../render-overlay.mjs';

export async function shareFromDesktop(base, marker) {
    const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
    try {
        const page = await browser.newPage();
        await page.goto(base + '/overlay');
        await page.locator('#shareNext').check();
        await page.locator('#message').fill(marker);
        const sent = page.waitForResponse(r => r.url().endsWith('/api/chat'));
        await page.locator('#send').click();
        assert.equal((await sent).status(), 200);
    } finally { await browser.close(); }
}

export async function sendFromDshWeb({ coreRoot, slot, saveId, templateId, port, text, reply }) {
    const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
    const proc = spawn(process.execPath, ['--run', 'dsh:bound', '--', slot, saveId, templateId, '--no-open', '--port', String(port)], {
        env: { ...process.env, DSH_HOME: process.env.CL_TEST_DSH_HOME, CHARACTERLIFE_DSH_PROFILE: 'life-bridge' },
        cwd: coreRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    proc.stderr.on('data', part => { stderr += part; });
    try {
        const lines = createInterface({ input: proc.stdout });
        const timer = setTimeout(() => proc.kill(), 45000);
        let address;
        try {
            for await (const line of lines) {
                address = line.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[\w.%~-]+/)?.[0];
                if (address) break;
            }
        } finally { clearTimeout(timer); lines.close(); }
        assert.ok(address, 'DSH did not start: ' + stderr.replace(/token=[^ ]+/g, '[redacted]').slice(-1500));
        const page = await browser.newPage();
        await page.goto(address);
        const welcome = page.getByRole('button', { name: /^(继续|Continue)$/i });
        if (await welcome.waitFor({ timeout: 6000 }).then(() => true, () => false)) await welcome.click();
        const later = page.getByRole('button', { name: /稍后配置|set up later/i });
        if (await later.waitFor({ timeout: 2500 }).then(() => true, () => false)) await later.click();
        const input = page.locator('textarea:visible,[contenteditable="true"]:visible').first();
        try {
            await input.fill(text, { timeout: 20000 });
            await input.press('Enter');
            await page.getByText(reply, { exact: false }).first().waitFor({ timeout: 60000 });
        } catch (error) {
            throw new Error(error.message + ' DSH screen: ' + (await page.locator('body').innerText()).slice(-1400));
        }
    } finally {
        if (proc.pid && proc.exitCode === null) spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        await browser.close();
    }
}

