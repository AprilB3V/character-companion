// Launcher (main menu): pick a character, pick a world, enter. One click "continue" re-enters the last pair.
// Usage: node launcher-app.mjs [--no-window] [--browser] [--port N]
//   --no-window  serve only and print the URL (tests, headless checks)
//   --no-overlay  start the selected world without opening a desktop window
//   --browser    open the system browser instead of the Electron launcher window
// Local-only server with a per-run token, like config-app.mjs.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { defaultModel, lifeConnection } from './companion-model.mjs';
import { activeConsole, defaultsConsole } from './launcher/owner-console.mjs';
import { qqServices } from './launcher/qq-services.mjs';
import { loadCharacterCore } from './launcher/character-core.mjs';
import { createSave, listSaves } from './launcher/instance-saves.mjs';
import { createCharacterLibrary } from './launcher/character-library.mjs';
import { createModStore, MAX_PACKAGE_BYTES } from './launcher/mod-store.mjs';
import { loadCatalog, settingValues, worldEntryIssue, worldEnvKeys as envKeysOf } from './launcher/catalog.mjs';
import { checkWorld, READER_URL } from './launcher/checks.mjs';
import { createBridge, installProfile } from './launcher/dsh-bridge.mjs';
import { nativeWorkspaces, registerWorkspace, forgetWorkspace, browserChoices, openWorkspace } from './launcher/native-workspaces.mjs';
import { createSession } from './launcher/session.mjs';
import { runPowerShell } from './launcher/run-script.mjs';
import { DEFAULT_PORTS, pickPorts, portEnv, validPorts } from './launcher/ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const INSTALL_DIR = process.env.CHARACTER_COMPANION_HOME
    ?? join(process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '.', 'AppData', 'Local'), 'CharacterCompanion');
const CONFIG_PATH = process.env.CHARACTER_COMPANION_CONFIG ?? join(INSTALL_DIR, 'config', '.env.video.local');
const LOG_DIR = join(INSTALL_DIR, 'logs');
const qq = qqServices(ROOT, INSTALL_DIR, { configPath: CONFIG_PATH });
const WORKSPACES = join(INSTALL_DIR, 'launcher', 'native-workspaces.json');
const STATE_PATH = join(INSTALL_DIR, 'launcher', 'state.json');
const ELECTRON_EXE = join(HERE, 'node_modules', 'electron', 'dist', 'electron.exe');
const IDLE_EXIT_MS = 180_000;
const FIRST_LOAD_MS = 10 * 60_000;
const MAX_BODY = 16 * 1024;
const MAX_DRAFT_BODY = 12 * 1024 * 1024; // An 8 MiB SillyTavern card, base64-encoded inside JSON.
const MAX_SAVE_BODY = 512 * 1024;
const MAX_MOD_BODY = Math.ceil(MAX_PACKAGE_BYTES * 4 / 3) + 4 * 1024 * 1024; // base64 plus JSON paths.
const EDITOR_ASSETS = new Map([
    ['editor.mjs', 'text/javascript; charset=utf-8'],
    ['personality-points.mjs', 'text/javascript; charset=utf-8'],
    ['editor.css', 'text/css; charset=utf-8'],
    ['mods.mjs', 'text/javascript; charset=utf-8'],
    ['mods.css', 'text/css; charset=utf-8'],
]);
const PORTRAIT_TYPES = new Map([['.png', 'image/png'], ['.webp', 'image/webp'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg']]);

const args = process.argv.slice(2);
const noWindow = args.includes('--no-window');
const worldArgs = args.includes('--no-overlay') ? ['-Installed', '-NoWindow'] : ['-Installed'];
const useBrowser = args.includes('--browser') || !existsSync(ELECTRON_EXE);
const portArg = args.indexOf('--port');
const fixedPort = portArg >= 0 ? Number(args[portArg + 1]) : 0;
const configuredPorts = {
    relay: Number(process.env.PORT), cl: Number(process.env.CHARACTERLIFE_PORT), console: Number(process.env.CHARACTERLIFE_CONSOLE_PORT),
};
const defaultPorts = validPorts(configuredPorts) && new Set(Object.values(configuredPorts)).size === 3 ? configuredPorts : DEFAULT_PORTS;

const sessionToken = randomBytes(24).toString('hex');
let lastSeen = Date.now();
let pageLoaded = false;
let busy = false;

const checkContext = { configPath: CONFIG_PATH, electronExe: ELECTRON_EXE,
    modelFor: async choice => await lifeConnection(choice, null, true) || await defaultModel(CONFIG_PATH, true),
    ...(process.env.JINGJING_GAME_STATE_PATH && { gameStatePaths: [process.env.JINGJING_GAME_STATE_PATH] }) };

async function draftModelConfig() {
    return defaultModel(CONFIG_PATH);
}

const library = createCharacterLibrary({
    directory: join(INSTALL_DIR, 'characters'),
    resolveEditable: async id => {
        const catalog = await loadCatalog(ROOT, INSTALL_DIR);
        const character = catalog.characters.find(item => item.id === id && item.editable);
        if (!character) throw Object.assign(new Error('找不到可编辑的角色。'), { status: 404 });
        return character.packDir;
    },
    getProvider: async () => {
        const config = await draftModelConfig();
        if (!config) return null;
        const { DeepSeekProvider, reasoningBody, resolveReasoningMode } = await loadCharacterCore();
        return new DeepSeekProvider({ ...config, extraBody: reasoningBody(resolveReasoningMode(config.model, config.reasoning)) });
    },
});

async function combinedCatalog() {
    const builtIn = await loadCatalog(ROOT, INSTALL_DIR);
    const { characters } = builtIn;
    const slots = await Promise.all(characters.map(character => listSaves(INSTALL_DIR, character.id)));
    return {
        characters: characters.map((character, index) => ({ ...character, saves: slots[index].saves })),
        worlds: builtIn.worlds,
        problems: [...builtIn.problems, ...slots.flatMap(slot => slot.problems)],
    };
}

// A dsh window or a companion from a different installation may use the preferred port.
async function companionRunning(ports) {
    try {
        const record = JSON.parse(await readFile(join(INSTALL_DIR, 'running-processes.json'), 'utf8'));
        if (!record.installed || !Number.isSafeInteger(record.relay) || record.relay <= 0) return false;
        if (record.relayPort && record.relayPort !== ports.relay) return false;
        const response = await fetch(`http://127.0.0.1:${ports.relay}/api/status`, { signal: AbortSignal.timeout(1500) });
        if (!response.ok) return false;
        const data = await response.json();
        if (data?.mode === 'dsh' || typeof data?.cl?.connected !== 'boolean') return false;
        if (data.relayPid !== undefined) {
            if (data.relayPid !== record.relay) return false;
        } else {
            // Releases before the character library only had Jingjing and did not report their PID.
            if (data.binding || data.cl.character?.id && data.cl.character.id !== 'jingjing') return false;
            process.kill(record.relay, 0);
        }
        return { cl: data.cl.connected, binding: data.binding ?? null, templateId: data.cl.character?.id };
    } catch {
        return false;
    }
}

// Variables any world may set; cleared before each start so one world's settings never leak into another.
async function worldEnvKeys() {
    const { worlds } = await loadCatalog(ROOT, INSTALL_DIR);
    return new Set(worlds.flatMap(envKeysOf));
}

const bridge = createBridge(INSTALL_DIR);
const session = createSession({
    bridge,
    catalog: combinedCatalog,
    checkContext,
    statePath: STATE_PATH,
    installDir: INSTALL_DIR,
    running: companionRunning,
    defaultPorts,
    pickPorts: async () => {
        const reserved = await qq.reservedPorts().catch(() => new Set());
        return pickPorts({ defaults: defaultPorts, reserved });
    },
    desktopJingjing: async character => {
        const core = await loadCharacterCore();
        const pack = core.loadCharacterPack(character.packDir);
        return { packDir: pack.dir, version: pack.template.version, kernelCharacterId: pack.template.id };
    },
    start: async (worldEnv, ports, character, saveId, entry, bridge) => {
        const env = { ...process.env };
        for (const key of await worldEnvKeys()) delete env[key];
        Object.assign(env, worldEnv, portEnv(ports));
        env.CL_TRADE_SETTINGS_PATH = STATE_PATH;
        env.CL_COMPANION_FROM_MENU = '1';
        if (entry === 'probably-stolen' && process.env.JINGJING_GAME_STATE_PATH) {
            env.JINGJING_GAME_STATE_PATH = process.env.JINGJING_GAME_STATE_PATH;
        }
        for (const key of ['CL_COMPANION_PACK', 'CL_COMPANION_CHARACTER_ID', 'CL_COMPANION_TEMPLATE_ID', 'CL_COMPANION_SAVE_ID', 'CL_COMPANION_ENTRY']) delete env[key];
        if (character.packDir) {
            if (saveId) env.CL_COMPANION_SAVE_ID = saveId;
            if (entry) env.CL_COMPANION_ENTRY = entry;
            env.CL_COMPANION_PACK = character.packDir;
            env.CL_COMPANION_CHARACTER_ID = character.id;
            env.CL_COMPANION_TEMPLATE_ID = character.kernelCharacterId;
        }
        return runPowerShell(join(HERE, 'start.ps1'), bridge ? ['-Installed', '-NoWindow'] : worldArgs, { cwd: ROOT, env, timeoutMs: 180_000 });
    },
    stop: ({ includeKernel }) => runPowerShell(join(HERE, 'stop.ps1'), ['-Installed', ...(includeKernel ? ['-IncludeCl'] : [])], { cwd: ROOT, timeoutMs: 60_000 }),
});

const mods = createModStore({ root: ROOT, home: INSTALL_DIR, activeSession: async () => (await session.status()).active });

function originalShopUrl(view) {
    const { active, ports } = view;
    return active?.worldId === 'probably-stolen' && active.characterId === 'jingjing' && !active.saveId && ports
        ? 'http://127.0.0.1:' + ports.relay : null;
}

async function catalogView() {
    const { characters, worlds, problems } = await combinedCatalog();
    const { settings: savedSettings, ...sessionView } = await session.status();
    const shop = originalShopUrl(sessionView);
    const bindingOffer = shop ? await fetch(shop + '/api/game/trades', { signal: AbortSignal.timeout(2500) })
        .then(async response => response.ok ? (await response.json()).bindingOffer ?? null : null).catch(() => null) : null;
    const worldViews = [];
    const overrides = {};
    const unique = new Map();
    async function hasOverride(choice) {
        const key = [choice.characterId, choice.saveId || (choice.worldId === 'probably-stolen' ? 'shop' : 'desktop')].join('/');
        if (!unique.has(key)) unique.set(key, lifeConnection(choice, null, true).then(Boolean).catch(() => false));
        return unique.get(key);
    }
    for (const world of worlds) {
        const { checks, canEnter } = await checkWorld(world, checkContext);
        if (checks.some(check => check.id === 'model-config' && !check.ok)) {
            for (const character of characters.filter(item => !worldEntryIssue(world, item))) {
                const choices = [null, ...character.saves.map(save => save.id)];
                for (const saveId of choices) {
                    if (await hasOverride({ worldId: world.id, characterId: character.id, saveId })) {
                        overrides[[world.id, character.id, saveId || ''].join('/')] = true;
                    }
                }
            }
        }
        const values = settingValues(world, savedSettings[world.id]);
        // The running world keeps the values it was entered with until it is entered again.
        const active = sessionView.active;
        const namedShop = active?.worldId === 'probably-stolen' && active.saveId;
        const runningValues = active?.worldId === world.id && !namedShop ? active.settings ?? settingValues(world) : null;
        const settings = world.settings.map(({ env, ...setting }) => ({ ...setting, value: values[setting.id],
            pending: runningValues ? runningValues[setting.id] !== values[setting.id] : false }));
        const entryIssues = Object.fromEntries(characters.map(character => [character.id, worldEntryIssue(world, character)]));
        worldViews.push({ id: world.id, name: world.name, kind: world.kind, pluginId: world.pluginId, source: world.source, summary: world.summary, characters: world.characters, entryIssues, checks, canEnter, settings });
    }
    return {
        characters: characters.map(({ id, name, tagline, kernelCharacterId, memoryScope, available, editable, portraitPath, saves, pluginId, source }) =>
            ({ id, name, tagline, kernelCharacterId, memoryScope, available, editable: Boolean(editable), hasPortrait: Boolean(portraitPath), saves, pluginId, source })),
        draftModel: (await defaultModel(CONFIG_PATH, true).catch(() => null))?.model ?? null,
        modelOverrides: overrides,
        worlds: worldViews,
        bindingOffer,
        namedTradeSettings: Object.fromEntries((characters.find(c => c.id === 'jingjing')?.saves ?? []).map(save =>
            [save.id, savedSettings['probably-stolen/' + save.id]?.['game-actions'] === true])),
        problems: problems.length,
        session: sessionView,
    };
}

function detached(command, commandArgs) {
    const child = spawn(command, commandArgs, { cwd: HERE, detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', error => console.error(`Cannot run ${command}:`, error.message));
    child.unref();
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
    const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    });
    res.end(payload);
}

async function readJson(req, limit) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw Object.assign(new Error('文件过大。'), { status: 413 });
        chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
        throw Object.assign(new Error('Invalid JSON'), { status: 400 });
    }
    throw Object.assign(new Error('请求内容应为 JSON 对象。'), { status: 400 });
}

function tokenOk(given) {
    const a = Buffer.from(String(given ?? ''));
    const b = Buffer.from(sessionToken);
    return a.length === b.length && timingSafeEqual(a, b);
}

const LONG_ROUTES = new Set(['/api/enter', '/api/leave', '/api/world-setting', '/api/characters/save', '/api/leave-bridge', '/api/dsh/setup', '/api/native/register', '/api/native/forget', '/api/qq/register', '/api/qq/forget', '/api/qq/start', '/api/qq/bridge', '/api/mods/install', '/api/mods/uninstall', '/api/mods/enable']);

async function withLauncherWrite(operation) {
    // Browser launchers can run in separate processes for the same player. Hold one OS-backed lock from read to final state write.
    const directory = dirname(STATE_PATH);
    await mkdir(directory, { recursive: true });
    const lock = new DatabaseSync(join(directory, 'operations.sqlite'));
    const deadline = Date.now() + 245_000; // One full stop (60s) and start (180s).
    try {
        for (;;) {
            try {
                lock.exec('BEGIN IMMEDIATE');
                break;
            } catch (error) {
                if (error.errcode !== 5) throw error;
                if (Date.now() >= deadline) throw Object.assign(new Error('另一个启动器正在切换角色，请稍后重试。'), { status: 409 });
                await delay(150);
            }
        }
        return await operation();
    } finally {
        lock.close();
    }
}

const routes = {
    'GET /api/management': async () => {
        const active = await activeConsole(session).catch(() => null);
        const services = await qq.list().catch(error => ({ choices: [], items: [], message: error.message }));
        const bridge = await qq.bridge().catch(() => {
            services.message ??= '无法读取 QQ 记忆同步设置。';
            return null;
        });
        return { active: active && { character: active.character, save: active.save, entry: active.entry, boot: active.boot }, qq: services, bridge };
    },
    'POST /api/qq/register': ({ profile }) => qq.register(profile),
    'POST /api/qq/forget': ({ profile }) => qq.forget(profile),
    'POST /api/qq/start': ({ profile }) => qq.start(profile),
    'POST /api/qq/bridge': async ({ profile, qq: ownerQq, enabled }) => {
        if (typeof enabled !== 'boolean') throw Object.assign(new Error('同步开关的值无效。'), { status: 400 });
        const bridge = enabled ? await qq.enableBridge(profile, ownerQq) : await qq.disableBridge();
        return { ok: true, bridge };
    },
    'GET /api/native/browsers': browserChoices,
    'POST /api/native/open': body => openWorkspace(WORKSPACES, body.id),
    'GET /api/native': async () => nativeWorkspaces(WORKSPACES),
    'GET /api/catalog': async () => catalogView(),
    'POST /api/characters/draft': body => library.draft(body),
    'POST /api/characters/open': body => library.open(body),
    'POST /api/characters/save': body => library.save(body),
    'POST /api/characters/instances': async body => {
        const { characters } = await combinedCatalog();
        if (!characters.some(item => item.id === body.characterId && item.available)) {
            throw Object.assign(new Error('找不到这个角色。'), { status: 404 });
        }
        return { ok: true, save: await createSave(INSTALL_DIR, body.characterId, body.name, body.seed) };
    },
    'POST /api/enter': async body => session.enter(String(body.characterId ?? ''), String(body.worldId ?? ''), body.saveId),
    'POST /api/leave-bridge': () => session.leaveBridge(),
    'POST /api/dsh/setup': installProfile,
    'POST /api/native/register': body => registerWorkspace(WORKSPACES, body),
    'POST /api/native/forget': body => forgetWorkspace(WORKSPACES, body.id),
    'POST /api/leave': async () => session.leave(),
    'POST /api/bind-original-game': async ({ runId, token }) => {
        const shop = originalShopUrl(await session.status());
        if (!shop) return { ok: false, message: '请先进入原始当铺。' };
        const response = await fetch(shop + '/api/game/bind', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ runId, token }), signal: AbortSignal.timeout(6000) });
        return { ok: response.ok, message: response.ok ? '已关联游戏局 ' + runId : '游戏局或交易授权已改变，请刷新后再确认。' };
    },
    'POST /api/world-setting': async body => session.setSetting(String(body.worldId ?? ''), String(body.settingId ?? ''), body.value, body.saveId ?? null),
    'POST /api/open-settings': async () => ({ ok: true, view: 'management' }),
    'POST /api/open-reader': async () => { detached('rundll32.exe', ['url.dll,FileProtocolHandler', READER_URL]); return { ok: true }; },
    'POST /api/open-logs': async () => { await mkdir(LOG_DIR, { recursive: true }); detached('explorer.exe', [LOG_DIR]); return { ok: true }; },
    'GET /api/mods': () => mods.list(),
    'POST /api/mods/stage': body => mods.stage(body),
    'POST /api/mods/cancel': body => mods.cancel(String(body.stageId ?? '')),
    'POST /api/mods/install': body => mods.install(String(body.stageId ?? '')),
    'POST /api/mods/enable': body => mods.setEnabled(body.id, body.enabled === true),
    'POST /api/mods/uninstall': body => mods.uninstall(body.id),
    'POST /api/mods/open-folder': async () => { detached('explorer.exe', [await mods.folder()]); return { ok: true }; },
    'POST /api/heartbeat': async () => ({ ok: true }),
    'POST /api/close': async () => { setTimeout(shutdown, 200); return { ok: true }; },
};

if (args.includes('--resume')) {
    const result = await withLauncherWrite(async () => {
        const selected = (await session.status()).last;
        return selected ? session.enter(selected.characterId, selected.worldId, selected.saveId) : null;
    });
    if (result) {
        if (!result.ok) { console.error(result.message, result.output ?? ''); process.exit(1); }
        if (result.url) detached('rundll32.exe', ['url.dll,FileProtocolHandler', result.url]);
        console.log(result.message);
        process.exit(0);
    }
}
if (args.includes('--stop-services')) {
    const result = await withLauncherWrite(() => session.leave());
    console.log(result.message);
    process.exit(result.ok ? 0 : 1);
}

const pageHtml = await readFile(join(HERE, 'launcher.html'), 'utf8');
let expectedHost = '';
let allowedHosts = new Set();

const server = createServer(async (req, res) => {
    res.on('finish', () => { if (!req.readableEnded) req.resume(); });
    // Reject DNS-rebinding and cross-site requests: only our own loopback host is accepted.
    if (!allowedHosts.has(req.headers.host)) return send(res, 421, { error: 'Bad host' });
    const url = new URL(req.url, `http://${expectedHost}`);
    if (req.method === 'GET' && url.pathname === '/management/open') {
        if (!tokenOk(url.searchParams.get('t'))) return send(res, 403, '请从启动器打开后台。', 'text/plain; charset=utf-8');
        const target = url.searchParams.get('target');
        const boot = url.searchParams.get('boot');
        try {
            const location = await withLauncherWrite(async () => {
                if (target === 'defaults') return (await defaultsConsole()).url;
                if (target === 'active' && boot) return (await activeConsole(session, boot)).url;
                if (target === 'qq') return qq.open(url.searchParams.get('profile'), boot);
                throw new Error('请选择运行中的宿主。');
            });
            res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
            return res.end();
        } catch (error) { return send(res, 409, error.message, 'text/plain; charset=utf-8'); }
    }
    if (req.method === 'GET' && url.pathname === '/bridge/open') {
        if (!tokenOk(url.searchParams.get('t'))) return send(res, 403, '请从启动器打开聊天桥。', 'text/plain; charset=utf-8');
        try {
            const location = await bridge.browserUrl(url.searchParams.get('character'), url.searchParams.get('life'));
            res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
            return res.end();
        } catch (error) { return send(res, 409, error.message, 'text/plain; charset=utf-8'); }
    }
    if (req.method === 'GET' && url.pathname === '/') {
        if (!tokenOk(url.searchParams.get('t'))) return send(res, 403, '请重新打开角色伴侣启动器。', 'text/plain; charset=utf-8');
        pageLoaded = true;
        lastSeen = Date.now();
        return send(res, 200, pageHtml.replace('__SESSION_TOKEN__', sessionToken), 'text/html; charset=utf-8');
    }
    const asset = req.method === 'GET' && url.pathname.startsWith('/launcher/') ? url.pathname.slice('/launcher/'.length) : '';
    if (EDITOR_ASSETS.has(asset)) {
        try {
            return send(res, 200, await readFile(join(HERE, 'launcher', asset)), EDITOR_ASSETS.get(asset));
        } catch {
            return send(res, 404, { error: 'Not found' });
        }
    }
    const portrait = req.method === 'GET' && /^\/portrait\/([a-z0-9-]{1,48})$/.exec(url.pathname);
    if (portrait) {
        if (!tokenOk(url.searchParams.get('t'))) return send(res, 403, { error: 'Forbidden' });
        try {
            const { characters } = await combinedCatalog();
            const file = characters.find(item => item.id === portrait[1])?.portraitPath;
            const type = file && PORTRAIT_TYPES.get(extname(file).toLowerCase());
            if (!type) return send(res, 404, { error: 'Not found' });
            return send(res, 200, await readFile(file), type);
        } catch {
            return send(res, 404, { error: 'Not found' });
        }
    }
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) return send(res, 404, { error: 'Not found' });
    if (!tokenOk(req.headers['x-launcher-token'])) return send(res, 403, { error: 'Forbidden' });
    if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        return send(res, 415, { error: 'JSON required' });
    }
    lastSeen = Date.now();
    const long = LONG_ROUTES.has(url.pathname);
    if (long && busy) return send(res, 409, { ok: false, message: '上一个操作还在进行中。' });
    try {
        if (long) busy = true;
        const limit = url.pathname === '/api/characters/draft' ? MAX_DRAFT_BODY
            : url.pathname === '/api/characters/save' ? MAX_SAVE_BODY
                : url.pathname === '/api/mods/stage' ? MAX_MOD_BODY : MAX_BODY;
        const body = req.method === 'POST' ? await readJson(req, limit) : {};
        const result = long ? await withLauncherWrite(() => handler(body)) : await handler(body);
        send(res, 200, result);
    } catch (error) {
        send(res, error.status ?? 500, { ok: false, message: `出错了：${error.message}` });
    } finally {
        if (long) busy = false;
        lastSeen = Date.now();
    }
});

let finished = false;
let launcherWindow;
function shutdown() {
    if (finished) return;
    if (busy) { setTimeout(shutdown, 250).unref(); return; }
    finished = true;
    server.close();
    if (launcherWindow && launcherWindow.exitCode === null) launcherWindow.kill();
    process.exit(0);
}

function openWindow(pageUrl) {
    if (useBrowser) {
        detached('rundll32.exe', ['url.dll,FileProtocolHandler', pageUrl]);
        return;
    }
    const child = spawn(ELECTRON_EXE, [join(HERE, 'shell', 'launcher.cjs')], {
        cwd: HERE, stdio: 'ignore', windowsHide: false,
        env: { ...process.env, CL_LAUNCHER_URL: pageUrl, CL_LAUNCHER_DATA: join(INSTALL_DIR, 'electron-launcher') },
    });
    launcherWindow = child;
    child.on('error', error => {
        console.error('Cannot open launcher window, falling back to browser:', error.message);
        detached('rundll32.exe', ['url.dll,FileProtocolHandler', pageUrl]);
    });
    // Closing the launcher window ends the launcher; the companion keeps running.
    child.on('exit', shutdown);
}

server.listen(fixedPort, '127.0.0.1', () => {
    const { port } = server.address();
    expectedHost = `127.0.0.1:${port}`;
    allowedHosts = new Set([expectedHost, `localhost:${port}`]);
    const pageUrl = `http://${expectedHost}/?t=${sessionToken}` + (args.includes('--manage') ? '#management' : '');
    console.log('角色伴侣启动器已打开。也可以复制下面的地址到浏览器。');
    console.log(pageUrl);
    if (!noWindow) openWindow(pageUrl);
    setInterval(() => {
        const limit = pageLoaded ? IDLE_EXIT_MS : FIRST_LOAD_MS;
        if (!busy && Date.now() - lastSeen > limit) shutdown();
    }, 5000).unref();
});
