import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { cp, mkdtemp, mkdir, readFile, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, parse } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog, validateCharacter, validateWorld, expandEnv, worldAllows, settingValues, settingsEnv, worldEnvKeys } from '../launcher/catalog.mjs';
import { checkWorld } from '../launcher/checks.mjs';
import { createSession, readState } from '../launcher/session.mjs';
import { qqServices } from '../launcher/qq-services.mjs';
import { pickPorts, isPortFree, portEnv, DEFAULT_PORTS } from '../launcher/ports.mjs';
import { createServer } from 'node:net';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const APP = join(HERE, '..', 'launcher-app.mjs');

const world = overrides => ({ schema: 1, id: 'desk', name: '桌面', kind: 'desktop', characters: ['*'], requires: [], env: {}, ...overrides });

test('repository manifests load without problems', async () => {
    const catalog = await loadCatalog(ROOT, join(ROOT, 'pet/tests/fixtures/empty-home'));
    assert.deepEqual(catalog.problems, []);
    assert.deepEqual(catalog.characters.map(c => c.id), ['jingjing']);
    assert.equal(catalog.characters[0].available, true);
    assert.deepEqual(catalog.worlds.map(w => w.id).sort(), ['desktop', 'dsh-cl', 'probably-stolen']);
    for (const w of catalog.worlds.filter(w => w.kind !== 'dsh-bridge')) assert.ok(worldAllows(w, 'jingjing'));
});

test('release allowlist covers the exact official trees', async () => {
    const { bundledAllow } = await import('../../tools/plugins-allow.mjs');
    await bundledAllow(ROOT);
});

test('catalog authenticates release content independently of user and implicit packs', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'launcher-plugins-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const home = join(dir, 'home');
    await cp(join(ROOT, 'plugins'), join(dir, 'plugins'), { recursive: true });
    await cp(join(ROOT, 'worlds'), join(dir, 'worlds'), { recursive: true });
    const official = join(dir, 'plugins', 'bundled', 'cl.jingjing');
    const manifest = JSON.parse(await readFile(join(official, 'characters', 'jingjing', 'character.json'), 'utf8'));
    await mkdir(join(home, 'characters', 'fog'), { recursive: true });
    await writeFile(join(home, 'characters', 'fog', 'character.json'), JSON.stringify({ ...manifest, id: 'fog', templateId: 'char_fog' }));
    await cp(official, join(home, 'plugins', 'cl.jingjing'), { recursive: true });
    let catalog = await loadCatalog(dir, home);
    assert.deepEqual(catalog.characters.map(item => [item.id, item.pluginId, item.source]), [
        ['jingjing', 'cl.jingjing', 'bundled'], ['fog', 'local.fog', 'legacy'],
    ]);
    assert.equal(catalog.worlds.find(item => item.id === 'desktop').pluginId, 'cl.desktop-chat');
    assert.equal(catalog.worlds.find(item => item.id === 'probably-stolen').source, 'legacy');
    const desktop = catalog.worlds.find(item => item.id === 'desktop');
    assert.equal(desktop.source, 'bundled');
    assert.equal(expandEnv(desktop.env, { installDir: 'C:/home' }).JINGJING_GAME_STATE_PATH, 'C:/home/worlds/desktop/no-game.json');
    assert.match(catalog.problems[0].errors[0], /conflicts with bundled/i);
    await writeFile(join(official, 'README.md'), 'changed');
    catalog = await loadCatalog(dir, home);
    assert.deepEqual(catalog.characters.map(item => item.id), ['fog']);
    assert.ok(catalog.problems.some(issue => /digest mismatch/i.test(issue.errors[0])));
    assert.ok(catalog.problems.some(issue => /reserved/i.test(issue.errors[0])));
});

test('world manifests cannot set arbitrary environment variables', () => {
    assert.equal(validateWorld(world()).ok, true);
    assert.deepEqual(validateWorld(world({ env: { PATH: 'x' } })).errors, ['env']);
    assert.deepEqual(validateWorld(world({ env: { NODE_OPTIONS: '--require x' } })).errors, ['env']);
    assert.deepEqual(validateWorld(world({ env: { JINGJING_WORLD_TOKEN: 'x' } })).errors, ['env']);
    assert.deepEqual(validateWorld(world({ requires: ['unknown'] })).errors, ['requires']);
    assert.deepEqual(validateWorld(world({ id: '../x' })).errors, ['id']);
    assert.throws(() => expandEnv({ JINGJING_X: '${home}/a' }, { installDir: 'C:/i' }));
    assert.deepEqual(expandEnv({ JINGJING_X: '${installDir}/a' }, { installDir: 'C:/i' }), { JINGJING_X: 'C:/i/a' });
});

test('character portraits must stay inside the root', () => {
    const base = { schema: 1, id: 'a', name: 'A', kernelCharacterId: 'a' };
    assert.deepEqual(validateCharacter({ ...base, portrait: '../../secret.png' }, ROOT).errors, ['portrait']);
    assert.deepEqual(validateCharacter({ ...base, portrait: 'pet/start.ps1' }, ROOT).errors, ['portrait']);
    const other = validateCharacter({ ...base, portrait: 'pet/a.png' }, ROOT);
    assert.equal(other.ok, true);
    assert.equal(other.value.available, false, 'the kernel only binds jingjing for now');
});

test('folder name must match the manifest id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'launcher-catalog-'));
    try {
        await mkdir(join(root, 'worlds', 'other'), { recursive: true });
        await writeFile(join(root, 'worlds', 'other', 'world.manifest.json'), JSON.stringify(world()));
        await mkdir(join(root, 'worlds', 'broken'), { recursive: true });
        await writeFile(join(root, 'worlds', 'broken', 'world.manifest.json'), '{');
        const catalog = await loadCatalog(root, join(root, 'home'));
        assert.equal(catalog.worlds.length, 0);
        assert.deepEqual(catalog.problems.map(p => p.errors[0]).sort(), ['id-folder-mismatch', 'json']);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('requirement checks: hard failures block, soft ones only warn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'launcher-checks-'));
    try {
        const context = { configPath: join(dir, 'missing.env'), electronExe: join(dir, 'electron.exe'), gameStatePaths: [join(dir, 'state.json')], now: Date.now() };
        const w = { requires: ['model-config', 'overlay-window', 'game-reader'] };
        let result = await checkWorld(w, context);
        assert.equal(result.canEnter, false);
        assert.deepEqual(result.checks.map(c => [c.id, c.ok, c.level]), [['model-config', false, 'hard'], ['overlay-window', false, 'hard'], ['game-reader', false, 'soft']]);
        await writeFile(context.electronExe, '');
        result = await checkWorld({ requires: ['overlay-window', 'game-reader'] }, context);
        assert.equal(result.canEnter, true, 'a missing game reader does not block entering');
        await writeFile(context.gameStatePaths[0], '{}');
        assert.equal((await checkWorld({ requires: ['game-reader'] }, context)).checks[0].label, '游戏运行中');
        const old = new Date(Date.now() - 60_000);
        await utimes(context.gameStatePaths[0], old, old);
        result = await checkWorld({ requires: ['game-reader'] }, context);
        assert.equal(result.canEnter, true, 'a stale game snapshot does not block entering');
        assert.deepEqual(result.checks[0], { id: 'game-reader', ok: false, level: 'soft', label: '游戏还没开（打开后自动连上）' });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

const FREE_PORTS = { relay: 8800, cl: 8801, console: 8802 };

test('named Jingjing keeps the same pack and life while changing the running entry', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'launcher-named-entry-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const installed = await loadCatalog(ROOT, join(ROOT, 'pet/tests/fixtures/empty-home'));
    const character = { ...installed.characters[0], saves: [{ id: 'a' }, { id: 'b' }] };
    const worlds = installed.worlds.map(item => ({ ...item, requires: [] }));
    const pack = { packDir: 'builtin', kernelCharacterId: 'char_jingjing', version: 2 };
    let running = false;
    const stops = [];
    const starts = [];
    const session = createSession({
        catalog: async () => ({ characters: [character], worlds }),
        statePath: join(dir, 'state.json'), installDir: dir, checkContext: {},
        desktopJingjing: async () => pack, pickPorts: async () => FREE_PORTS, running: async () => running,
        stop: async ({ includeKernel }) => { stops.push(includeKernel); running = false; return { ok: true }; },
        start: async (env, _ports, selected, saveId, entry) => {
            starts.push({ env, selected, saveId, entry });
            running = { cl: true, binding: { characterId: selected.id, templateId: selected.kernelCharacterId, version: selected.version, saveId, entry } };
            return { ok: true };
        },
    });
    await session.setSetting('probably-stolen', 'game-actions', true);
    assert.equal((await session.enter('jingjing', 'probably-stolen', 'missing')).ok, false);
    assert.equal((await session.enter('jingjing', 'probably-stolen', 'a')).ok, true);
    assert.equal(starts[0].env.JINGJING_GAME_ACTIONS, undefined);
    assert.equal((await session.status()).active.saveId, 'a');
    running.binding.entry = 'desktop';
    assert.equal((await session.status()).active, null);
    running.binding.entry = 'probably-stolen';
    assert.equal((await session.enter('jingjing', 'desktop', 'a')).ok, true);
    assert.equal((await session.enter('jingjing', 'probably-stolen', 'b')).ok, true);
    assert.deepEqual(stops, [true, true]);
    assert.deepEqual(starts.map(s => [s.entry, s.saveId, s.selected.kernelCharacterId]), [
        ['probably-stolen', 'a', pack.kernelCharacterId], ['desktop', 'a', pack.kernelCharacterId], ['probably-stolen', 'b', pack.kernelCharacterId],
    ]);
    assert.deepEqual((await session.status()).last, { characterId: 'jingjing', worldId: 'probably-stolen', saveId: 'b' });
    assert.equal((await session.enter('jingjing', 'probably-stolen')).ok, true);
    assert.equal(starts.at(-1).selected.packDir, undefined);
    assert.equal(starts.at(-1).env.JINGJING_GAME_ACTIONS, '1');
});

function fakeSession(dir, { running = false, startOk = true, worlds, freePorts = FREE_PORTS } = {}) {
    const calls = [];
    const probes = [];
    let isRunning = running;
    const catalog = {
        characters: [{ id: 'jingjing', name: '鲸鲸', available: true }, { id: 'other', name: '别人', available: false }],
        worlds: worlds ?? [
            { id: 'game', name: '游戏', characters: ['jingjing'], requires: [], env: {} },
            { id: 'desk', name: '桌面', characters: ['*'], requires: [], env: { JINGJING_GAME_STATE_PATH: '${installDir}/none.json' } },
        ],
    };
    const session = createSession({
        catalog: async () => catalog,
        checkContext: {},
        statePath: join(dir, 'launcher', 'state.json'),
        installDir: 'C:/install',
        running: async ports => { probes.push(ports.relay); return isRunning; },
        pickPorts: async () => freePorts,
        start: async (env, ports) => { calls.push(['start', env, ports]); if (startOk) isRunning = true; return { ok: startOk, output: 'boom' }; },
        stop: async ({ includeKernel }) => { calls.push(['stop', includeKernel]); isRunning = false; return { ok: true }; },
        now: () => 'T',
    });
    return { session, calls, probes, statePath: join(dir, 'launcher', 'state.json') };
}

test('entering, re-entering and switching worlds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'launcher-session-'));
    try {
        const { session, calls, probes, statePath } = fakeSession(dir);
        let result = await session.enter('jingjing', 'desk');
        assert.equal(result.ok, true);
        assert.equal(probes[0], 8790, 'before any launcher start the default relay port is probed');
        assert.deepEqual(calls, [['start', { JINGJING_GAME_STATE_PATH: 'C:/install/none.json' }, FREE_PORTS]]);
        assert.deepEqual(await readState(statePath), { last: { characterId: 'jingjing', worldId: 'desk' }, active: { characterId: 'jingjing', worldId: 'desk', since: 'T', settings: {} }, ports: FREE_PORTS, settings: {} });
        assert.deepEqual((await session.status()).ports, FREE_PORTS);
        assert.equal(probes.at(-1), 8800, 'later checks use the recorded ports');

        result = await session.enter('jingjing', 'desk');
        assert.equal(result.alreadyRunning, true);
        assert.equal(calls.length, 1, 'same world does not restart');

        result = await session.enter('jingjing', 'game');
        assert.equal(result.ok, true);
        assert.deepEqual(calls.slice(1), [['stop', false], ['start', {}, FREE_PORTS]], 'switching keeps the kernel and its ports');

        assert.equal((await session.status()).active.worldId, 'game');
        result = await session.leave();
        assert.equal(result.ok, true);
        assert.deepEqual(calls.at(-1), ['stop', true], 'leaving also stops the kernel');
        const after = await session.status();
        assert.equal(after.active, null);
        assert.deepEqual(after.last, { characterId: 'jingjing', worldId: 'game' }, 'continue keeps the last pair');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a companion started outside the launcher is restarted into the chosen world', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'launcher-session-'));
    try {
        const { session, calls } = fakeSession(dir, { running: true });
        assert.equal((await session.status()).active, null);
        await session.enter('jingjing', 'game');
        assert.deepEqual(calls, [['stop', false], ['start', {}, DEFAULT_PORTS]]);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('rejected pairs and failed starts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'launcher-session-'));
    try {
        const { session, calls, statePath } = fakeSession(dir, { startOk: false });
        assert.equal((await session.enter('other', 'desk')).ok, false);
        assert.equal((await session.enter('jingjing', 'nowhere')).ok, false);
        assert.equal(calls.length, 0);
        const failed = await session.enter('jingjing', 'game');
        assert.equal(failed.ok, false);
        assert.equal(failed.output, 'boom');
        assert.deepEqual(await readState(statePath), { last: { characterId: 'jingjing', worldId: 'game' }, active: null, ports: FREE_PORTS, settings: {} });
        assert.equal((await session.status()).needsCleanup, true);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('hard requirement failures block entering', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'launcher-session-'));
    try {
        const starts = [];
        const worlds = [{ id: 'game', name: '游戏', characters: ['*'], requires: ['overlay-window'], env: {} }];
        const result = await createSession({
            catalog: async () => ({ characters: [{ id: 'jingjing', name: '鲸鲸', available: true }], worlds }),
            checkContext: { electronExe: join(dir, 'missing.exe') },
            statePath: join(dir, 'state.json'), installDir: dir,
            running: async () => false, start: async () => { starts.push(1); return { ok: true }; }, stop: async () => ({ ok: true }),
        }).enter('jingjing', 'game');
        assert.equal(result.ok, false);
        assert.equal(result.checks[0].ok, false);
        assert.equal(starts.length, 0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('no free ports is reported before any script runs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'launcher-session-'));
    try {
        const { session, calls } = fakeSession(dir, { freePorts: null });
        const result = await session.enter('jingjing', 'desk');
        assert.equal(result.ok, false);
        assert.match(result.message, /空闲端口/);
        assert.equal(calls.length, 0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('port picking skips a block with any taken port', async () => {
    const taken = new Set([8790, 8801]);
    const ports = await pickPorts({ bases: [8800, 8810], isFree: async port => !taken.has(port) });
    assert.deepEqual(ports, { relay: 8810, cl: 8811, console: 8812 });
    assert.deepEqual(await pickPorts({ isFree: async () => true }), DEFAULT_PORTS);
    assert.equal(await pickPorts({ bases: [], isFree: async port => port !== 8787 }), null);
    assert.deepEqual(portEnv({ relay: 1, cl: 2, console: 3 }), { PORT: '1', CHARACTERLIFE_PORT: '2', CHARACTERLIFE_CONSOLE_PORT: '3' });
});

test('port picking skips reserved ports before probing an otherwise free block', async () => {
    const reserved = new Set([8788, 8790]);
    const configuredPorts = Object.freeze({ relay: 8792, cl: 8793, console: 8788 });
    for (const defaults of [DEFAULT_PORTS, configuredPorts]) {
        const probed = [];
        const ports = await pickPorts({
            defaults,
            reserved,
            isFree: async port => {
                probed.push(port);
                return true;
            },
        });
        assert.deepEqual(ports, { relay: 8800, cl: 8801, console: 8802 });
        assert.deepEqual(probed, [8800, 8801, 8802]);
    }
});

test('isPortFree sees a real listener', async () => {
    const server = createServer();
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const { port } = server.address();
    try {
        assert.equal(await isPortFree(port), false);
    } finally {
        await new Promise(done => server.close(done));
    }
    assert.equal(await isPortFree(port), true);
});

function startApp(env) {
    return new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, [APP, '--no-window'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        const timer = setTimeout(() => reject(new Error(`launcher did not start: ${out}`)), 10_000);
        child.stdout.on('data', chunk => {
            out += chunk;
            const match = /http:\/\/127\.0\.0\.1:(\d+)\/\?t=([0-9a-f]+)/.exec(out);
            if (match) { clearTimeout(timer); resolvePromise({ child, port: Number(match[1]), session: match[2] }); }
        });
        child.stderr.on('data', chunk => { out += chunk; });
        child.on('exit', code => { clearTimeout(timer); reject(new Error(`launcher exited ${code}: ${out}`)); });
    });
}

test('launcher server guards its page and API with the session token', async () => {
    const home = await mkdtemp(join(tmpdir(), 'launcher-app-'));
    const { child, port, session: token } = await startApp({ CHARACTER_COMPANION_HOME: home, CHARACTER_COMPANION_CONFIG: join(home, 'none.env') });
    try {
        const base = `http://127.0.0.1:${port}`;
        assert.equal((await fetch(`${base}/`)).status, 403);
        const page = await fetch(`${base}/?t=${token}`);
        assert.equal(page.status, 200);
        assert.ok((await page.text()).includes(token));
        assert.equal((await fetch(`${base}/api/catalog`)).status, 403);
        const catalog = await (await fetch(`${base}/api/catalog`, { headers: { 'X-Launcher-Token': token } })).json();
        assert.deepEqual(catalog.characters.map(c => c.id), ['jingjing']);
        assert.ok(!('portraitPath' in catalog.characters[0]), 'local paths are not exposed');
        const desktop = catalog.worlds.find(w => w.id === 'desktop');
        assert.equal(desktop.canEnter, false, 'no model configuration in the temp home');
        assert.equal(desktop.checks.find(c => c.id === 'model-config').fix, 'settings');
        const portrait = await fetch(`${base}/portrait/jingjing?t=${token}`);
        assert.equal(portrait.headers.get('content-type'), 'image/png');
        assert.equal((await fetch(`${base}/portrait/jingjing`)).status, 403);
        const enter = await (await fetch(`${base}/api/enter`, {
            method: 'POST', headers: { 'X-Launcher-Token': token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ characterId: 'jingjing', worldId: 'desktop' }),
        })).json();
        assert.equal(enter.ok, false, 'hard check blocks before any script runs');
        const rebinding = await new Promise((resolveStatus, reject) => {
            request({ host: '127.0.0.1', port, path: '/api/catalog', headers: { 'X-Launcher-Token': token, Host: 'evil.example' } },
                res => { res.resume(); resolveStatus(res.statusCode); }).on('error', reject).end();
        });
        assert.equal(rebinding, 421);
    } finally {
        child.kill();
        await rm(home, { recursive: true, force: true });
    }
});

test('world settings: validation, defaults and environment', () => {
    const toggle = { id: 'game-actions', type: 'toggle', label: '直接买卖', env: 'JINGJING_GAME_ACTIONS', experimental: true };
    const ok = validateWorld(world({ settings: [toggle] }));
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.value.settings, [{ ...toggle, description: '', default: false }]);
    assert.deepEqual(validateWorld(world()).value.settings, [], 'settings are optional');
    for (const bad of [{ ...toggle, env: 'PATH' }, { ...toggle, env: 'JINGJING_WORLD_TOKEN' }, { ...toggle, type: 'text' }, { ...toggle, id: '../x' }, { ...toggle, default: 'yes' }]) {
        assert.deepEqual(validateWorld(world({ settings: [bad] })).errors, ['settings'], JSON.stringify(bad));
    }
    assert.deepEqual(validateWorld(world({ settings: [toggle, toggle] })).errors, ['settings'], 'ids are unique');
    assert.deepEqual(validateWorld(world({ env: { JINGJING_GAME_ACTIONS: '0' }, settings: [toggle] })).errors, ['settings'], 'a setting cannot shadow env');
    const w = ok.value;
    assert.deepEqual(settingValues(w), { 'game-actions': false });
    assert.deepEqual(settingValues(w, { 'game-actions': true, stale: true }), { 'game-actions': true });
    assert.deepEqual(settingsEnv(w, { 'game-actions': true }), { JINGJING_GAME_ACTIONS: '1' });
    assert.deepEqual(settingsEnv(w, { 'game-actions': false }), {}, 'off leaves the variable unset');
    assert.deepEqual(worldEnvKeys(w), ['JINGJING_GAME_ACTIONS']);
});

test('the Probably Stolen world ships the experimental trading switch off', async () => {
    const catalog = await loadCatalog(ROOT, join(ROOT, 'pet/tests/fixtures/empty-home'));
    const setting = catalog.worlds.find(w => w.id === 'probably-stolen').settings.find(s => s.id === 'game-actions');
    assert.equal(setting.experimental, true);
    assert.equal(setting.default, false);
    assert.equal(setting.env, 'JINGJING_GAME_ACTIONS');
});

test('a changed setting applies on the next entry, restarting the running world', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'launcher-session-'));
    try {
        const toggle = { id: 'game-actions', type: 'toggle', label: '直接买卖', env: 'JINGJING_GAME_ACTIONS', default: false };
        const { session, calls, statePath } = fakeSession(dir, { worlds: [{ id: 'game', name: '游戏', characters: ['jingjing'], requires: [], env: {}, settings: [toggle] }] });
        await session.enter('jingjing', 'game');
        assert.deepEqual(calls[0][1], {}, 'off by default');
        assert.equal((await session.setSetting('game', 'nope', true)).ok, false);
        assert.equal((await session.setSetting('game', 'game-actions', 'yes')).ok, false);
        const saved = await session.setSetting('game', 'game-actions', true);
        assert.equal(saved.ok, true);
        assert.match(saved.message, /正在运行/);
        assert.deepEqual((await readState(statePath)).settings, { game: { 'game-actions': true } });
        assert.equal((await readState(statePath)).active.settings['game-actions'], false, 'the running world keeps its values');
        await session.enter('jingjing', 'game');
        assert.deepEqual(calls.slice(1), [['stop', false], ['start', { JINGJING_GAME_ACTIONS: '1' }, FREE_PORTS]], 'changed settings restart the window and relay');
        assert.equal((await session.enter('jingjing', 'game')).alreadyRunning, true, 'unchanged settings do not restart');
        await session.leave();
        assert.deepEqual((await readState(statePath)).settings, { game: { 'game-actions': true } }, 'leaving keeps the saved settings');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

const BRIDGE_PREFIX = 'JINGJING_MEMORY_BRIDGE_';
const BRIDGE_OFF = { enabled: false, profile: null, qq: null, manual: false };
const BRIDGE_ON = { enabled: true, profile: 'qq-a', qq: '123456', manual: false };

async function fakeQq(t, { failingProfile } = {}) {
    const home = await mkdtemp(join(tmpdir(), 'launcher-qq-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const core = join(home, 'fake Core');
    const configPath = join(home, 'custom', '.env.video.local');
    const tokenFile = join(core, 'console token.txt');
    const profiles = ['qq-a', 'qq-b', 'no-token'];
    const describe = profile => ({
        consolePort: profile === 'qq-b' ? 8888 : 8788,
        consoleTokenFile: profile === 'no-token' ? null : tokenFile,
        reportPort: { 'qq-a': 8790, 'qq-b': 8889, 'no-token': 8794 }[profile],
    });
    await mkdir(join(core, 'scripts'), { recursive: true });
    await writeFile(tokenFile, 'test-secret-from-file');
    const control = async (command, profile) => {
        if (command === 'profiles') return profiles;
        if (command === 'description' && profiles.includes(profile)) {
            if (profile === failingProfile) throw new Error('Profile description failed');
            return describe(profile);
        }
        if (command === 'status' && profiles.includes(profile)) return { profile, status: 'stopped' };
        throw new Error('Unexpected fake QQ command');
    };
    const service = qqServices(ROOT, home, { configPath, coreDir: core, control });
    return { home, core, configPath, tokenFile, service, profiles, describe };
}

test('QQ reserved ports include console and report ports from registered profiles', async t => {
    const { service } = await fakeQq(t);
    assert.deepEqual(await service.reservedPorts(), new Set());
    await service.register('qq-a');
    await service.register('qq-b');
    assert.deepEqual(await service.reservedPorts(), new Set([8788, 8790, 8888, 8889]));
});

test('QQ reserved ports keep results when a registered profile description fails', async t => {
    const { service } = await fakeQq(t, { failingProfile: 'qq-a' });
    await service.register('qq-a');
    await service.register('qq-b');
    assert.deepEqual(await service.reservedPorts(), new Set([8888, 8889]));
});

test('QQ reserved ports are empty without a Core directory', async t => {
    const { home } = await fakeQq(t);
    const service = qqServices(parse(home).root, home, { coreDir: '' });
    assert.deepEqual(await service.reservedPorts(), new Set());
});

test('QQ bridge writes an unquoted token file path and preserves unrelated CRLF config', async t => {
    const { configPath, tokenFile, service } = await fakeQq(t);
    await service.register('qq-a');
    await mkdir(dirname(configPath), { recursive: true });
    const kept = '\ufeff# 用户的配置\r\nOTHER_MODE=local\r\n\r\n' +
        'MULTILINE="keep\r\nJINGJING_MEMORY_BRIDGE_TOKEN=part of another value\r\n"\r\n' +
        '# More settings\r\nJINGJING_MEMORY_BRIDGE_INTERVAL_MIN=3\r\n';
    await writeFile(configPath, kept + BRIDGE_PREFIX + 'TOKEN=old-token\r\n');
    assert.deepEqual(await service.enableBridge('qq-a', '123456'), BRIDGE_ON);
    const saved = await readFile(configPath, 'utf8');
    assert.equal(saved, kept + [
        BRIDGE_PREFIX + 'URL=http://127.0.0.1:8788',
        BRIDGE_PREFIX + 'TOKEN_FILE=' + tokenFile,
        BRIDGE_PREFIX + 'QQ=123456',
        '',
    ].join('\r\n'));
    const result = spawnSync(process.execPath, ['--env-file=' + configPath, '-p', 'process.env.JINGJING_MEMORY_BRIDGE_TOKEN_FILE'],
        { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), tokenFile);
    assert.deepEqual(await service.bridge(), BRIDGE_ON);
});

test('QQ bridge validates registration, owner number and console token file', async t => {
    const { configPath, service } = await fakeQq(t);
    await assert.rejects(() => service.enableBridge('qq-a', '123456'), /先登记/);
    await service.register('qq-a');
    await service.register('no-token');
    for (const invalid of ['1234', '1234567890123', '12345a', '12345\n', 123456]) {
        await assert.rejects(() => service.enableBridge('qq-a', invalid), /5–12 位纯数字/);
    }
    await assert.rejects(() => service.enableBridge('no-token', '123456'), /这个 QQ 配置档的后台没有用令牌文件（CTL_CONSOLE_TOKEN_FILE），暂时不能同步/);
    await assert.rejects(() => readFile(configPath), { code: 'ENOENT' });
});

test('QQ bridge switches sources and forgetting the current source disables it', async t => {
    const { home, configPath, service } = await fakeQq(t);
    await service.register('qq-a');
    await service.register('qq-b');
    await service.enableBridge('qq-a', '123456');
    await service.enableBridge('qq-b', '987654');
    const switched = { enabled: true, profile: 'qq-b', qq: '987654', manual: false };
    assert.deepEqual(await service.bridge(), switched);
    assert.doesNotMatch(await readFile(configPath, 'utf8'), /8788|123456/);
    await service.forget('qq-a');
    assert.deepEqual(await service.bridge(), switched);
    await service.forget('qq-b');
    assert.deepEqual(await service.bridge(), BRIDGE_OFF);
    assert.equal(await readFile(configPath, 'utf8'), '');
    await assert.rejects(() => readFile(join(home, 'launcher', 'qq-bridge.json')), { code: 'ENOENT' });
});

test('QQ bridge detects manual overrides and disabling removes all five assignments', async t => {
    const { configPath, service } = await fakeQq(t);
    await service.register('qq-a');
    await service.enableBridge('qq-a', '123456');
    const managed = await readFile(configPath, 'utf8');
    const kept = '# comment\r\nKEEP=unchanged';
    await writeFile(configPath, kept + '\r\n' + managed +
        'export ' + BRIDGE_PREFIX + 'TOKEN=manual-token # local edit\r\n' +
        BRIDGE_PREFIX + 'INTERVAL_MIN=10');
    assert.deepEqual(await service.bridge(), { enabled: true, profile: null, qq: '123456', manual: true });
    await service.forget('qq-a');
    assert.equal((await service.bridge()).manual, true);
    assert.deepEqual(await service.disableBridge(), BRIDGE_OFF);
    assert.equal(await readFile(configPath, 'utf8'), kept + '\r\n');
});

test('launcher QQ bridge route round-trips public status without a token or token file path', async t => {
    const { home, core, configPath, tokenFile, profiles, describe } = await fakeQq(t);
    await writeFile(join(core, 'scripts', 'cl.ts'), [
        'const [command, profile] = process.argv.slice(2);',
        'const responses = ' + JSON.stringify({
            'manage-profiles': profiles,
            'manage-description': describe('qq-a'),
            'manage-status': { profile: 'qq-a', status: 'stopped' },
        }) + ';',
        'if (!(command in responses) || (command !== "manage-profiles" && profile !== "qq-a")) process.exit(1);',
        'console.log(JSON.stringify(responses[command]));',
    ].join('\n'));
    const { child, port, session } = await startApp({
        CHARACTER_COMPANION_HOME: home, CHARACTER_COMPANION_CONFIG: configPath, CL_QQ_CORE_DIR: core,
    });
    try {
        async function api(path, body) {
            const response = await fetch('http://127.0.0.1:' + port + path, {
                method: body ? 'POST' : 'GET',
                headers: { 'X-Launcher-Token': session, 'Content-Type': 'application/json' },
                body: body ? JSON.stringify(body) : undefined,
            });
            const data = await response.json();
            assert.equal(response.status, 200, JSON.stringify(data));
            const serialized = JSON.stringify(data);
            assert.ok(!serialized.includes(JSON.stringify(tokenFile).slice(1, -1)));
            assert.doesNotMatch(serialized, /test-secret-from-file|consoleTokenFile|TOKEN_FILE/);
            return data;
        }
        assert.equal((await api('/api/qq/register', { profile: 'qq-a' })).ok, true);
        assert.deepEqual((await api('/api/management')).bridge, BRIDGE_OFF);
        const enabled = await api('/api/qq/bridge', { profile: 'qq-a', qq: '123456', enabled: true });
        assert.deepEqual(enabled, { ok: true, bridge: BRIDGE_ON });
        assert.deepEqual((await api('/api/management')).bridge, BRIDGE_ON);
        const disabled = await api('/api/qq/bridge', { profile: 'qq-a', enabled: false });
        assert.deepEqual(disabled, { ok: true, bridge: BRIDGE_OFF });
        assert.deepEqual((await api('/api/management')).bridge, BRIDGE_OFF);
    } finally {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
    }
});
