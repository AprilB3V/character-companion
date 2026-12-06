import assert from 'node:assert/strict';
import { spawn, execFile as execCallback } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { closeHttpServer, listenSafe } from './support/listen-safe.mjs';
import { findBrowser } from '../render-overlay.mjs';

const exec = promisify(execCallback);
const root = process.env.CL_TEST_PACKAGE || fileURLToPath(new URL('../../', import.meta.url));
const target = name => join(root, name);
const json = file => readFile(file, 'utf8').then(JSON.parse);
async function address(child, pattern) {
    const reader = createInterface({ input: child.stdout });
    const timer = setTimeout(() => reader.close(), 55000);
    try { for await (const line of reader) { const match = line.match(pattern); if (match) return match[0]; } }
    finally { clearTimeout(timer); reader.close(); }
    throw new Error('Process did not announce its local address (exit ' + child.exitCode + ').');
}
async function button(page, selector, route) {
    const result = page.waitForResponse(r => new URL(r.url()).pathname === '/api/' + route && r.request().method() === 'POST', { timeout: 190000 });
    await page.locator(selector).click();
    const data = await (await result).json();
    assert.ok(data.ok, data.message + ' ' + (data.output || ''));
    await page.locator('#busy.show').waitFor({ state: 'hidden', timeout: 15000 });
    return data;
}
async function welcome(page) {
    const next = page.getByRole('button', { name: /^(继续|Continue)$/i });
    if (await next.waitFor({ timeout: 4000 }).then(() => true, () => false)) await next.click();
    const later = page.getByRole('button', { name: /稍后配置|set up later/i });
    if (await later.waitFor({ timeout: 1800 }).then(() => true, () => false)) await later.click();
}
async function typeChat(page, text, answer) {
    await welcome(page);
    const input = page.locator('textarea:visible,[contenteditable="true"]:visible').first();
    await input.fill(text); await input.press('Enter');
    await page.getByText(answer, { exact: false }).first().waitFor({ timeout: 45000 });
}
async function listen(server) {
    await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
    return server.address().port;
}
async function waitUntil(check) {
    const limit = Date.now() + 20000;
    do { if (await check()) return; await delay(200); } while (Date.now() < limit);
    throw new Error('Isolated service did not reach the expected state.');
}

test('normal Windows entries preserve selected lives, native browser sessions and managed bridge ownership', {
    skip: process.platform !== 'win32' || !process.env.CL_TEST_DSH_HOME, timeout: 720000,
}, async t => {
    const home = await mkdtemp(join(tmpdir(), 'cl-launcher-four-'));
    const profile = process.env.CHARACTERLIFE_DSH_PROFILE || 'life-bridge';
    const env = { ...process.env, CHARACTER_COMPANION_HOME: home, CHARACTER_COMPANION_CONFIG: join(home, 'config', 'fixture.env'),
        JINGJING_GAME_STATE_PATH: join(home, 'no-game.json'), DSH_HOME: process.env.CL_TEST_DSH_HOME,
        CHARACTERLIFE_DSH_PROFILE: profile, LOCALAPPDATA: join(home, 'local'), CHARACTER_COMPANION_DESKTOP: join(home, 'shortcuts') };
    await Promise.all([dirname(env.CHARACTER_COMPANION_CONFIG), env.LOCALAPPDATA, env.CHARACTER_COMPANION_DESKTOP].map(p => mkdir(p, { recursive: true })));
    console.log('Isolated test home ' + home);
    const steps = [];
    const note = s => { steps.push(s); console.log('PASS ' + s); };
    const requests = [];
    const model = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        const call = JSON.parse(body);
        const native = req.url.startsWith('/native/');
        if (!native) requests.push(call.messages.map(m => m.content).join('\n'));
        const reply = native ? '原生工作区已记下。' : JSON.stringify({ reply: '已收到本次标记。', proposals: [], memoryWrites: [] });
        const envelope = { id: 'isolated-menu', model: 'menu-model', created: 1 };
        if (call.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const frames = [[{ role: 'assistant', content: reply }, null], [{}, 'stop']].map(([delta, finish_reason]) =>
                'data: ' + JSON.stringify({ ...envelope, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] }));
            return res.end(frames.join('\n\n') + '\n\ndata: [DONE]\n\n');
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...envelope, choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] }));
    });
    const modelUrl = 'http://127.0.0.1:' + await listenSafe(model);
    t.after(() => closeHttpServer(model));
    await writeFile(env.CHARACTER_COMPANION_CONFIG, 'CHARACTERLIFE_API_TOKEN=menu-four-fixture\nDEEPSEEK_API_KEY=local-fixture\nDEEPSEEK_MODEL=menu-model\nDEEPSEEK_BASE_URL=' + modelUrl + '/v1\n');
    const ports = [];
    for (let i = 0; i < 3; i++) { const temp = createServer(); ports.push(await listen(temp)); await new Promise(done => temp.close(done)); }
    [env.PORT, env.CHARACTERLIFE_PORT, env.CHARACTERLIFE_CONSOLE_PORT] = ports.map(String);
    const command = (entry, args = []) => spawn('cmd.exe', ['/d', '/c', entry, ...args], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
    const browser = await chromium.launch({ executablePath: findBrowser(), headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext();
    let app, nativeProcess;
    async function menu(entry = 'CharacterCompanion.cmd', args = []) {
        const child = command(entry, args);
        const url = new URL(await address(child, /http:\/\/127\.0\.0\.1:\d+\/\?t=[a-f0-9]+/));
        const page = await context.newPage();
        await page.goto(url.href, { waitUntil: 'domcontentloaded' });
        await page.locator('#startBtn').waitFor();
        const api = async (route, payload) => (await fetch(url.origin + '/api/' + route, {
            method: payload === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-launcher-token': url.searchParams.get('t') },
            body: JSON.stringify(payload),
        })).json();
        return { page, child, api };
    }
    async function quit() {
        const done = once(app.child, 'exit'); await app.api('close', {}); await done; await app.page.close();
    }
    async function pick(id, world, save) {
        await app.page.locator('#home.active').waitFor();
        await app.page.locator('#startBtn').click(); await app.page.locator('[data-pick="' + id + '"]').click();
        await app.page.locator('#toWorldsBtn').click();
        await app.page.locator('[data-world="' + world + '"]').click();
        if (save) await app.page.locator('#lifeSelect').selectOption(save);
    }
    async function bridgePage() {
        const popup = context.waitForEvent('page');
        await app.page.locator('#bridgeLink').click();
        const page = await popup; await page.waitForLoadState(); return page;
    }
    async function lifeItems() {
        const view = (await app.api('catalog')).session;
        const base = 'http://127.0.0.1:' + view.ports.relay;
        const overlay = await (await fetch(base + '/overlay')).text();
        const binding = overlay.match(/data-binding="([^"]+)"/)[1];
        return { base, items: (await (await fetch(base + '/api/life', { headers: { 'x-companion-binding': binding } })).json()).items };
    }
    try {
        app = await menu();
        note('canonical no-argument CMD opens the menu');
        const p = app.page;
        await p.locator('#startBtn').click(); await p.locator('#newCharBtn').click();
        await p.locator('#edStartName').fill('雨铃'); await p.locator('[data-seed="scholar"]').click();
        await button(p, '#edSave', 'characters/save'); await p.locator('#edDesktop').waitFor();
        await p.keyboard.press('Escape');
        const char = (await app.api('catalog')).characters.find(c => c.name === '雨铃');
        const a = char.saves[0].id;
        await p.locator('#toWorldsBtn').click(); await p.locator('[data-world="desktop"]').click();
        assert.ok(await p.locator('[data-world="probably-stolen"]').isDisabled());
        await p.locator('#lifePanel summary').click(); await p.locator('#lifeName').fill('雨铃 B');
        await p.locator('#lifeSeed').selectOption('traveler');
        const b = (await button(p, '#lifeCreate', 'characters/instances')).save.id;
        assert.notEqual(a, b);
        await p.locator('#lifeSelect').selectOption(a); await button(p, '#enterBtn', 'enter');
        const slot = id => join(home, 'data', 'characters', char.id, 'instances', id);
        const ticket = () => json(join(slot(a), 'dsh-binding.json'));
        const original = await ticket();
        const { base } = await lifeItems();
        const overlay = await context.newPage(); await overlay.goto(base + '/overlay');
        await overlay.locator('#shareNext').check(); await overlay.locator('#message').fill('蓝铃已经校准。');
        await buttonChat();
        async function buttonChat() {
            const sent = overlay.waitForResponse(r => r.url().endsWith('/api/chat')); await overlay.locator('#send').click(); assert.equal((await sent).status(), 200);
        }
        await overlay.close();
        note('Studio creates independent A/B seeds; OC pawnshop is incompatible');
        const registered = await json(join(home, 'running-processes.json'));
        await pick(char.id, 'dsh-cl', a);
        if (await app.page.locator('#enterBtn').isDisabled()) {
            const setup = app.page.locator('[data-world="dsh-cl"] .link').filter({ hasText: '配置聊天桥' });
            const res = app.page.waitForResponse(r => r.url().endsWith('/api/dsh/setup'));
            await setup.click(); assert.ok((await (await res).json()).ok);
            await app.page.locator('#busy.show').waitFor({ state: 'hidden' });
        }
        await button(app.page, '#enterBtn', 'enter');
        const again = await app.api('enter', { characterId: char.id, worldId: 'dsh-cl', saveId: a });
        assert.ok(again.ok && again.alreadyRunning);
        assert.equal((await json(join(home, 'running-processes.json'))).cl, registered.cl);
        const bridge = await bridgePage();
        await typeChat(bridge, '带回桌面：回声收进蓝盒。', '已收到本次标记');
        assert.ok(requests.at(-1).includes('蓝铃已经校准'));
        const webOrigin = new URL(bridge.url()).origin;
        await bridge.close();
        const bridgeGeneration = (await json(join(home, 'launcher', 'dsh-bridge.json'))).run;
        await quit(); app = await menu('pet\\start.cmd', ['--no-window']);
        const reused = await app.api('enter', { characterId: char.id, worldId: 'dsh-cl', saveId: a });
        assert.ok(reused.ok && reused.alreadyRunning);
        assert.equal((await json(join(home, 'launcher', 'dsh-bridge.json'))).run, bridgeGeneration);
        await app.page.reload();
        const stopGuardian = [
            "$ErrorActionPreference='Stop'",
            "$listener = Get-NetTCPConnection -State Listen -LocalPort " + Number(new URL(webOrigin).port) + " | Select-Object -First 1",
            "$proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $listener.OwningProcess)",
            "$verified = $false",
            "while ($proc) {",
            "if ($proc.CommandLine -like ('*' + $env:TEST_LIFE_DIRECTORY + '*') -and $proc.CommandLine -match 'chat\.ts') { $verified = $true }",
            "if ($verified -and $proc.CommandLine -like '*bridge-job.ps1*') { Stop-Process -Id $proc.ProcessId -Force; exit 0 }",
            "$proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $proc.ParentProcessId)",
            "}", "exit 2",
        ].join('\n');
        await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', stopGuardian], { windowsHide: true, env: { ...env, TEST_LIFE_DIRECTORY: slot(a) } });
        await waitUntil(async () => !await fetch(webOrigin, { signal: AbortSignal.timeout(600) }).then(() => true, () => false));
        await app.page.reload();
        assert.equal((await app.api('catalog')).session.host.saveId, a);
        await button(app.page, '#continueBtn', 'enter');
        assert.notEqual((await json(join(home, 'launcher', 'dsh-bridge.json'))).run, bridgeGeneration);
        note('closing menus keeps the bridge; hard guardian exit stops its DSH tree and A reconnects');
        note('real DSH Web uses A desktop host and consumes its shared marker; duplicate entry reuses the client');
        await button(app.page, '#leaveBtn', 'leave'); await quit();
        app = await menu('pet\\start.cmd', ['-Installed']);
        await button(app.page, '#continueBtn', 'enter');
        const rebound = await ticket();
        assert.equal(rebound.fileId, original.fileId); assert.equal(rebound.instanceId, original.instanceId); assert.notEqual(rebound.token, original.token);
        const old = await fetch('http://127.0.0.1:' + rebound.port + '/v1/identity/me', { headers: { authorization: 'Bearer ' + original.token } });
        assert.equal(old.status, 401);
        note('legacy installed CMD continues A bridge with a new credential; previous credential returns 401');
        await button(app.page, '#leaveBridgeBtn', 'leave-bridge');
        assert.equal((await app.api('catalog')).session.host.saveId, a);
        await button(app.page, '#continueBtn', 'enter');
        assert.ok((await lifeItems()).items.some(it => it.sourceWorld === 'dsh-cl' && it.text.includes('回声收进蓝盒')));
        await pick(char.id, 'desktop', b); await button(app.page, '#enterBtn', 'enter');
        assert.ok(!(await lifeItems()).items.some(it => it.text.includes('回声收进蓝盒')));
        note('bridge-only exit keeps A, desktop reads its return marker; B has no A marker');
        const running = await json(join(home, 'running-processes.json')); process.kill(running.relay);
        await waitUntil(async () => (await app.api('catalog')).session.needsCleanup);
        await app.page.reload(); await button(app.page, '#leaveBtn', 'leave');
        await button(app.page, '#continueBtn', 'enter');
        assert.equal((await app.api('catalog')).session.active.saveId, b);
        await button(app.page, '#leaveBtn', 'leave');
        const db = join(slot(b), 'characterlife.db');
        await rename(db, db + '.held');
        try {
            const bad = await app.api('enter', { characterId: char.id, worldId: 'desktop', saveId: b });
            assert.equal(bad.ok, false); assert.ok(!(await readdir(slot(b))).includes('characterlife.db'));
            assert.equal((await app.api('catalog')).session.last.saveId, b);
        } finally { await rename(db + '.held', db); }
        note('killed relay, orphan cleanup, exact B recovery, missing DB refusal without creating a store');
        const nativeHome = join(home, 'native'); await mkdir(nativeHome);
        const patch = join(nativeHome, 'native.yml');
        await writeFile(patch, JSON.stringify([{ id: 'desktop-product-telemetry', disabled: true }, { id: 'session-title-llm', disabled: true },
            { id: 'llm-pi-ai', config: { providers: { local: { api: 'openai-completions', apiKeyEnv: 'CL_FIXTURE_KEY', baseURL: modelUrl + '/native/v1',
                displayName: 'Native fixture', models: [{ id: 'native', name: 'native', contextWindow: 32768, input: ['text'] }] } } } },
            { id: 'agent-default-model', config: { provider: 'local', model: 'native' } }]));
        nativeProcess = spawn('cmd.exe', ['/d', '/c', 'dsh', 'web', '--patch', 'native.yml', '--no-open', '--port', '0'], {
            cwd: nativeHome, env: { ...env, DSH_HOME: nativeHome, CL_FIXTURE_KEY: 'local-fixture' }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        const login = await address(nativeProcess, /http:\/\/127\.0\.0\.1:\d+\/\?token=[\w.%~-]+/);
        const origin = new URL(login).origin; assert.equal((await fetch(origin)).status, 401); const originalPage = await context.newPage();
        await originalPage.goto(login); await typeChat(originalPage, '留一枚原生种子。', '原生工作区已记下');
        const manifest = join(nativeHome, 'profiles', 'web', 'package.json');
        const profileBefore = await readFile(manifest, 'utf8');
        const sessions = async () => {
            const response = await context.request.post(origin + '/api/session/list', { headers: { Origin: origin },
                data: { type: 'client-request', rpcId: 'isolated-list', method: 'session/list', payload: { args: { _request: {} } } } });
            return (await response.json()).result.value.items;
        };
        const prior = (await sessions())[0].sessionId;
        await app.page.locator('#nativeBtn').click(); await app.page.locator('#nativeName').fill('本地原生');
        await app.page.locator('#nativeAddress').fill(origin);
        await button(app.page, '#nativeForm button', 'native/register');
        for (let n = 0; n < 2; n++) {
            if (n) { await quit(); app = await menu('pet\\start.cmd', ['--no-window']); await app.page.locator('#nativeBtn').click(); }
            const popup = context.waitForEvent('page'); await app.page.getByRole('link', { name: '打开 · 本地原生' }).click();
            const tab = await popup; await tab.waitForLoadState(); assert.equal(new URL(tab.url()).origin, origin);
            assert.ok((await sessions()).some(it => it.sessionId === prior));
            await tab.close();
        }
        assert.equal(await readFile(manifest, 'utf8'), profileBefore); assert.equal(nativeProcess.exitCode, null);
        assert.equal((await readdir(nativeHome, { recursive: true })).filter(file => file.endsWith('characterlife.db')).length, 0);
        note('existing native DSH server, browser login, profile and session reopened twice across launcher restart');
        if (process.env.CL_UNIFIED_RECEIPT) await writeFile(process.env.CL_UNIFIED_RECEIPT,
            JSON.stringify({ entry: root, steps, character: char.id, a, b, fileId: original.fileId, instanceId: original.instanceId, nativeSession: prior }, null, 4));
    } finally {
        if (nativeProcess?.pid && nativeProcess.exitCode === null) await exec('taskkill', ['/pid', String(nativeProcess.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
        if (app?.child.exitCode === null) { await app.api('leave', {}); await quit(); }
    }
});
