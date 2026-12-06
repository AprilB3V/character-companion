import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { randomBytes, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';
import { createTestCleanup } from './support/cleanup.mjs';
import { closeHttpServer, listenSafe } from './support/listen-safe.mjs';
import { findBrowser } from '../render-overlay.mjs';

const root = process.env.CL_TEST_PACKAGE || resolve(import.meta.dirname, '../..');
const core = process.env.CL_TEST_QQ_CORE || resolve(root, 'vendor/CharacterLife-VideoCohost/vendor/characterlife');
const run = promisify(execFile);
async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return server.address().port;
}
async function freePort() {
    const server = createServer();
    const port = await listen(server);
    await new Promise(done => server.close(done));
    return port;
}
async function json(origin, path, body, headers = {}) {
    const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const data = await response.json();
    assert.ok(response.ok && data.ok !== false, [path, response.status, data.message, data.error?.message, data.output].filter(Boolean).join(' '));
    return data;
}
async function until(fn) {
    for (let i = 0; i < 100; i++) { if (await fn()) return; await delay(100); }
    throw new Error('Isolated service did not reach the expected state');
}

test('normal menu binds QQ and companion consoles, restores scoped connections and rejects stale sessions', {
    skip: process.platform !== 'win32', timeout: 420000,
}, async t => {
    const defer = createTestCleanup(t);
    const home = await mkdtemp(join(tmpdir(), 'cl-owner-fixture-'));
    const profiles = join(home, 'qq');
    await mkdir(profiles);
    const seen = [];
    const sent = [];
    const vendor = createServer(async (req, res) => {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || '{}');
        seen.push({ model: body.model, input: JSON.stringify(body.messages) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: body.model, choices: [{ finish_reason: 'stop', message: {
            role: 'assistant', content: JSON.stringify({ reply: '已记下。', proposals: [], memoryWrites: [] }) } }],
            usage: { prompt_tokens: 10, completion_tokens: 4 } }));
    });
    const gateway = createServer(async (req, res) => {
        for await (const _ of req) { /* Drain the synthetic gateway event. */ }
        sent.push(req.url);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 42, nickname: '测试成员' } }));
    });
    const baseUrl = 'http://127.0.0.1:' + await listenSafe(vendor) + '/v1';
    defer(() => closeHttpServer(vendor));
    const gw = await listenSafe(gateway);
    defer(() => closeHttpServer(gateway));
    const report = await freePort();
    const admin = await freePort();
    const reportB = await freePort();
    const adminB = await freePort();
    const signature = randomBytes(24).toString('hex');
    for (const [name, port, consolePort] of [['fixtureA', report, admin], ['fixtureB', reportB, adminB]]) {
        const db = join(home, name + '.db');
        new DatabaseSync(db).close();
        await writeFile(join(profiles, name + '.env'), Object.entries({
            CTL_LOG: join(home, name + '.log'), CTL_CONSOLE_TOKEN_FILE: join(home, 'shared-owner.token'),
            CTL_API_KEY_FROM: 'CL_FIXTURE_ABSENT_KEY', ONEBOT_API_BASE: 'http://127.0.0.1:' + gw, ONEBOT_HOST: '127.0.0.1',
            ONEBOT_PORT: port, CHARACTERLIFE_CONSOLE_PORT: consolePort, ONEBOT_SECRET: signature,
            CHARACTERLIFE_DB: db, CHARACTERLIFE_WORLD: 'qq-' + name, ONEBOT_GROUP_LISTEN: 'true', ONEBOT_SELF_ID: '10001',
            ONEBOT_REPLY_WAIT: 'false', ONEBOT_GROUP_MENTION_ONLY: 'true', ONEBOT_ALLOW_GROUP_COMMANDS: 'false',
        }).map(([k, v]) => k + '=' + v).join('\n'));
    }
    const old = JSON.stringify({ version: 1, active: 'old', profiles: [{ id: 'old', model: 'qq-original', preset: 'custom',
        label: '测试旧连接', baseUrl, updatedAt: new Date().toISOString() }] });
    await writeFile(join(home, 'model-settings.json'), old);
    const env = { ...process.env, LOCALAPPDATA: home, CHARACTER_COMPANION_HOME: home, CHARACTER_COMPANION_CONFIG: join(home, 'config', 'fixture.env'),
        CL_QQ_CORE_DIR: core, CL_ONEBOT_PROFILES_DIR: profiles, JINGJING_GAME_STATE_PATH: join(home, 'missing-game.json'),
        CHARACTERLIFE_MODEL_MODEL: 'foreign-model-must-not-run', DEEPSEEK_API_KEY: '', CHARACTERLIFE_MODEL_API_KEY: '',
        PORT: String(await freePort()), CHARACTERLIFE_PORT: String(await freePort()), CHARACTERLIFE_CONSOLE_PORT: String(await freePort()) };
    const ctl = (verb, profile) => run(process.execPath, [join(core, 'scripts/cl.ts'), verb, profile], { cwd: core, env, windowsHide: true, timeout: 45000 });
    const child = spawn('cmd.exe', ['/d', '/c', 'CharacterCompanion.cmd', '--no-window', '--no-overlay'], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let browser, menu;
    const started = new Set();
    defer(async () => {
        await browser?.close();
        if (menu) { await menu('leave', {}).catch(() => {}); await menu('close', {}).catch(() => {}); }
        if (!menu) child.kill();
        for (const name of started) await ctl('stop', name).catch(() => {});
    });
    const lines = createInterface({ input: child.stdout });
    let launch;
    for await (const line of lines) {
        if (line.startsWith('http://127.0.0.1:')) { launch = new URL(line); break; }
    }
    assert.ok(launch, 'Normal command must start a menu');
    menu = (route, body) => json(launch.origin, '/api/' + route, body, { 'X-Launcher-Token': launch.searchParams.get('t') });
    const management = () => menu('management');
    const target = params => launch.origin + '/management/open?' + new URLSearchParams({ t: launch.searchParams.get('t'), ...params });
    async function entry(params) {
        const result = await fetch(target(params), { redirect: 'manual' });
        assert.equal(result.status, 303);
        const url = new URL(result.headers.get('location'));
        const ticket = url.hash.slice('#owner='.length);
        const { session } = await json(url.origin, '/api/owner-login', { ticket });
        const replay = await fetch(url.origin + '/api/owner-login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket }) });
        assert.equal(replay.status, 401);
        return { origin: url.origin, session, api: (route, body) => json(url.origin, '/api/' + route, body, { authorization: 'Bearer ' + session }) };
    }
    const activate = (owner, model) => owner.api('model/profiles', { label: model, preset: 'custom', model, baseUrl, keyMode: 'none', activate: true });
    const modelName = async owner => (await owner.api('model')).current.model;
    assert.equal((await menu('catalog')).session.active, null);
    const defaults = await entry({ target: 'defaults' });
    assert.equal((await defaults.api('instances')).length, 0);
    assert.equal((await defaults.api('model')).current.mock, true);
    await activate(defaults, 'companion-default');
    assert.equal((await menu('catalog')).draftModel, 'companion-default');
    assert.ok(!(await readFile(env.CHARACTER_COMPANION_CONFIG, 'utf8')).includes('companion-default'));
    browser = await chromium.launch({ executablePath: await findBrowser(), headless: true });
    const page = await browser.newPage();
    await page.goto(launch.href);
    await page.locator('#settingsBtn').click();
    await page.locator('#qqProfile').selectOption('fixtureA');
    await page.getByRole('button', { name: '登记 QQ 服务' }).click();
    await page.getByRole('button', { name: '启动已有 Bot' }).waitFor();
    const occupied = createServer((req, res) => res.end('fixture'));
    occupied.listen(admin, '127.0.0.1');
    await once(occupied, 'listening');
    try {
        assert.equal(JSON.parse((await ctl('manage-status', 'fixtureA')).stdout).status, 'conflict');
        assert.notEqual(JSON.parse((await ctl('manage-start', 'fixtureA')).stdout).status, 'running');
    } finally {
        await new Promise(done => occupied.close(done));
    }
    started.add('fixtureA');
    await page.getByRole('button', { name: '启动已有 Bot' }).click();
    const qqAnchor = page.getByRole('link', { name: '打开 QQ 后台' });
    await qqAnchor.waitFor({ timeout: 55000 });
    const popup = page.context().waitForEvent('page');
    await qqAnchor.click();
    const consolePage = await popup;
    await consolePage.getByText('QQ · fixtureA', { exact: true }).waitFor();
    assert.ok(!consolePage.url().includes('owner='));
    await consolePage.close();
    const qqTarget = async profile => ({ target: 'qq', profile, boot: (await management()).qq.items.find(item => item.profile === profile).boot });
    const initialTarget = await qqTarget('fixtureA');
    await menu('qq/start', { profile: 'fixtureA' });
    assert.equal((await qqTarget('fixtureA')).boot, initialTarget.boot);
    const qqA = await entry(initialTarget);
    assert.equal(await modelName(qqA), 'qq-original');
    await activate(qqA, 'qq-A');
    const event = async (port, marker, type = 'private') => {
        const data = { time: Math.floor(Date.now() / 1000), self_id: 10001, post_type: 'message', message_type: type,
            sub_type: type === 'group' ? 'normal' : 'friend', message_id: Math.floor(Math.random() * 1e9), user_id: 20002,
            ...(type === 'group' && { group_id: 30003 }), sender: { user_id: 20002, nickname: '夹具成员' },
            message: [...(type === 'group' ? [{ type: 'at', data: { qq: '10001' } }] : []), { type: 'text', data: { text: marker } }], raw_message: marker };
        const raw = JSON.stringify(data);
        const response = await fetch('http://127.0.0.1:' + port + '/onebot/event', { method: 'POST', body: raw, headers: {
            'content-type': 'application/json', 'x-signature': 'sha1=' + createHmac('sha1', signature).update(raw).digest('hex') } });
        assert.ok(response.ok);
    };
    await event(report, 'QQ-A-测试群回合', 'group');
    await until(() => seen.some(row => row.model === 'qq-A' && row.input.includes('QQ-A-测试群回合')) && sent.some(path => path.includes('send_group_msg')));
    const instance = (await qqA.api('instances'))[0];
    assert.equal((await qqA.api('instances/' + instance.id + '/plugins/onebot')).id, 'onebot');
    await menu('qq/register', { profile: 'fixtureB' });
    started.add('fixtureB');
    await menu('qq/start', { profile: 'fixtureB' });
    const qqB = await entry(await qqTarget('fixtureB'));
    assert.equal(await modelName(qqB), 'qq-original');
    assert.equal((await qqB.api('instances')).length, 0);
    assert.equal((await fetch(qqB.origin + '/api/config', { headers: { authorization: 'Bearer ' + qqA.session } })).status, 401);
    assert.equal(await readFile(join(home, 'model-settings.json'), 'utf8'), old);
    await ctl('stop', 'fixtureA');
    await menu('qq/start', { profile: 'fixtureA' });
    assert.equal((await fetch(target(initialTarget), { redirect: 'manual' })).status, 409);
    const resumedQQ = await entry(await qqTarget('fixtureA'));
    assert.equal(await modelName(resumedQQ), 'qq-A');
    assert.equal((await resumedQQ.api('instances'))[0].id, instance.id);
    await event(report, 'QQ-A-重启');
    await until(() => seen.some(row => row.model === 'qq-A' && row.input.includes('QQ-A-重启')));
    t.diagnostic('QQ UI registration, idempotent attach, group reply, plugin, restart and two profiles sharing a historical credential verified');

    const slot = async name => (await menu('characters/instances', { characterId: 'jingjing', name, seed: { preset: 'scholar', points: [2, 7, 2, 1] } })).save.id;
    const a = await slot('实验人生 A'), b = await slot('实验人生 B');
    async function enter(saveId) {
        await menu('enter', { characterId: 'jingjing', worldId: 'desktop', saveId });
        const state = await management();
        assert.equal(state.active.save, saveId);
        return { target: 'active', boot: state.active.boot };
    }
    async function chat(marker, model) {
        const { session } = await menu('catalog');
        const origin = 'http://127.0.0.1:' + session.ports.relay;
        const html = await (await fetch(origin + '/overlay')).text();
        await json(origin, '/api/chat', { text: marker }, { 'X-Companion-Binding': html.match(/data-binding="([^"]+)"/)[1] });
        assert.ok(seen.some(row => row.model === model && row.input.includes(marker)), 'The actual provider must receive the selected model');
    }
    const aTarget = await enter(a);
    const ownerA = await entry(aTarget);
    assert.equal(await modelName(ownerA), 'companion-default');
    await activate(ownerA, 'desktop-A');
    await chat('桌面 A 独立试验', 'desktop-A');
    const ownerB = await entry(await enter(b));
    assert.equal(await modelName(ownerB), 'companion-default');
    await chat('桌面 B 对照', 'companion-default');
    assert.equal((await fetch(target(aTarget), { redirect: 'manual' })).status, 409);
    const bMemories = await ownerB.api('instances/' + (await ownerB.api('instances'))[0].id + '/memories');
    assert.ok(!JSON.stringify(bMemories).includes('桌面 A 独立试验'));
    await defaults.api('model/use-env', {});
    const restoredA = await entry(await enter(a));
    assert.equal(await modelName(restoredA), 'desktop-A');
    await chat('桌面 A 无默认连接重启', 'desktop-A');
    assert.equal(await modelName(resumedQQ), 'qq-A');
    t.diagnostic('Cold defaults Console, live desktop provider swap, A/B switching, stale link and instance-only cold start verified');
});
