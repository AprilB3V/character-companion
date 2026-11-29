// Launcher (main menu): pick a character, pick a world, enter. One click "continue" re-enters the last pair.
// Usage: node launcher-app.mjs [--no-window] [--browser] [--port N]
//   --no-window  serve only and print the URL (tests, headless checks)
//   --browser    open the system browser instead of the Electron launcher window
// Local-only server with a per-run token, like config-app.mjs.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog, settingValues, worldEnvKeys as envKeysOf } from './launcher/catalog.mjs';
import { checkWorld, READER_URL } from './launcher/checks.mjs';
import { createSession } from './launcher/session.mjs';
import { runPowerShell } from './launcher/run-script.mjs';
import { pickPorts, portEnv } from './launcher/ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const INSTALL_DIR = process.env.CHARACTER_COMPANION_HOME
    ?? join(process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '.', 'AppData', 'Local'), 'CharacterCompanion');
const CONFIG_PATH = process.env.CHARACTER_COMPANION_CONFIG ?? join(INSTALL_DIR, 'config', '.env.video.local');
const LOG_DIR = join(INSTALL_DIR, 'logs');
const STATE_PATH = join(INSTALL_DIR, 'launcher', 'state.json');
const ELECTRON_EXE = join(HERE, 'node_modules', 'electron', 'dist', 'electron.exe');
const IDLE_EXIT_MS = 180_000;
const FIRST_LOAD_MS = 10 * 60_000;
const MAX_BODY = 16 * 1024;

const args = process.argv.slice(2);
const noWindow = args.includes('--no-window');
const useBrowser = args.includes('--browser') || !existsSync(ELECTRON_EXE);
const portArg = args.indexOf('--port');
const fixedPort = portArg >= 0 ? Number(args[portArg + 1]) : 0;

const sessionToken = randomBytes(24).toString('hex');
let lastSeen = Date.now();
let pageLoaded = false;
let busy = false;

const checkContext = { configPath: CONFIG_PATH, electronExe: ELECTRON_EXE };

// Only our relay answers /api/status with a CL block; other local services on the port do not count.
async function companionRunning(ports) {
    try {
        const response = await fetch(`http://127.0.0.1:${ports.relay}/api/status`, { signal: AbortSignal.timeout(1500) });
        if (!response.ok) return false;
        const data = await response.json();
        return typeof data?.cl?.connected === 'boolean' ? { cl: data.cl.connected } : false;
    } catch {
        return false;
    }
}

// Variables any world may set; cleared before each start so one world's settings never leak into another.
async function worldEnvKeys() {
    const { worlds } = await loadCatalog(ROOT);
    return new Set(worlds.flatMap(envKeysOf));
}

const session = createSession({
    catalog: () => loadCatalog(ROOT),
    checkContext,
    statePath: STATE_PATH,
    installDir: INSTALL_DIR,
    running: companionRunning,
    pickPorts: () => pickPorts(),
    start: async (worldEnv, ports) => {
        const env = { ...process.env };
        for (const key of await worldEnvKeys()) delete env[key];
        Object.assign(env, worldEnv, portEnv(ports));
        return runPowerShell(join(HERE, 'start.ps1'), ['-Installed'], { cwd: ROOT, env, timeoutMs: 180_000 });
    },
    stop: ({ includeKernel }) => runPowerShell(join(HERE, 'stop.ps1'), ['-Installed', ...(includeKernel ? ['-IncludeCl'] : [])], { cwd: ROOT, timeoutMs: 60_000 }),
});

async function catalogView() {
    const { characters, worlds, problems } = await loadCatalog(ROOT);
    const { settings: savedSettings, ...sessionView } = await session.status();
    const worldViews = [];
    for (const world of worlds) {
        const { checks, canEnter } = await checkWorld(world, checkContext);
        const values = settingValues(world, savedSettings[world.id]);
        // The running world keeps the values it was entered with until it is entered again.
        const runningValues = sessionView.active?.worldId === world.id ? sessionView.active.settings ?? settingValues(world) : null;
        const settings = world.settings.map(({ env, ...setting }) => ({ ...setting, value: values[setting.id],
            pending: runningValues ? runningValues[setting.id] !== values[setting.id] : false }));
        worldViews.push({ id: world.id, name: world.name, kind: world.kind, summary: world.summary, characters: world.characters, checks, canEnter, settings });
    }
    return {
        characters: characters.map(({ portraitPath, ...rest }) => rest),
        worlds: worldViews,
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
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    });
    res.end(payload);
}

async function readJson(req) {
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) throw Object.assign(new Error('Request too large'), { status: 413 });
        chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw Object.assign(new Error('Invalid JSON'), { status: 400 });
    }
}

function tokenOk(given) {
    const a = Buffer.from(String(given ?? ''));
    const b = Buffer.from(sessionToken);
    return a.length === b.length && timingSafeEqual(a, b);
}

const LONG_ROUTES = new Set(['/api/enter', '/api/leave']);
const routes = {
    'GET /api/catalog': async () => catalogView(),
    'POST /api/enter': async body => session.enter(String(body.characterId ?? ''), String(body.worldId ?? '')),
    'POST /api/leave': async () => session.leave(),
    'POST /api/world-setting': async body => session.setSetting(String(body.worldId ?? ''), String(body.settingId ?? ''), body.value),
    'POST /api/open-settings': async () => { detached(process.execPath, [join(HERE, 'config-app.mjs')]); return { ok: true }; },
    'POST /api/open-reader': async () => { detached('rundll32.exe', ['url.dll,FileProtocolHandler', READER_URL]); return { ok: true }; },
    'POST /api/open-logs': async () => { await mkdir(LOG_DIR, { recursive: true }); detached('explorer.exe', [LOG_DIR]); return { ok: true }; },
    'POST /api/heartbeat': async () => ({ ok: true }),
    'POST /api/close': async () => { setTimeout(shutdown, 200); return { ok: true }; },
};

const pageHtml = await readFile(join(HERE, 'launcher.html'), 'utf8');
let expectedHost = '';
let allowedHosts = new Set();

const server = createServer(async (req, res) => {
    res.on('finish', () => { if (!req.readableEnded) req.resume(); });
    // Reject DNS-rebinding and cross-site requests: only our own loopback host is accepted.
    if (!allowedHosts.has(req.headers.host)) return send(res, 421, { error: 'Bad host' });
    const url = new URL(req.url, `http://${expectedHost}`);
    if (req.method === 'GET' && url.pathname === '/') {
        if (!tokenOk(url.searchParams.get('t'))) return send(res, 403, '请重新打开鲸鲸启动器。', 'text/plain; charset=utf-8');
        pageLoaded = true;
        lastSeen = Date.now();
        return send(res, 200, pageHtml.replace('__SESSION_TOKEN__', sessionToken), 'text/html; charset=utf-8');
    }
    const portrait = req.method === 'GET' && /^\/portrait\/([a-z0-9-]{1,40})$/.exec(url.pathname);
    if (portrait) {
        if (!tokenOk(url.searchParams.get('t'))) return send(res, 403, { error: 'Forbidden' });
        const { characters } = await loadCatalog(ROOT);
        const character = characters.find(item => item.id === portrait[1]);
        if (!character) return send(res, 404, { error: 'Not found' });
        try {
            return send(res, 200, await readFile(character.portraitPath), 'image/png');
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
        const body = req.method === 'POST' ? await readJson(req) : {};
        send(res, 200, await handler(body));
    } catch (error) {
        send(res, error.status ?? 500, { ok: false, message: `出错了：${error.message}` });
    } finally {
        if (long) busy = false;
        lastSeen = Date.now();
    }
});

let finished = false;
function shutdown() {
    if (finished) return;
    finished = true;
    server.close();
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
    child.on('error', error => {
        console.error('Cannot open launcher window, falling back to browser:', error.message);
        detached('rundll32.exe', ['url.dll,FileProtocolHandler', pageUrl]);
    });
    // Closing the launcher window ends the launcher; the companion keeps running.
    child.on('exit', () => { if (!busy) shutdown(); else setInterval(() => { if (!busy) shutdown(); }, 1000); });
}

server.listen(fixedPort, '127.0.0.1', () => {
    const { port } = server.address();
    expectedHost = `127.0.0.1:${port}`;
    allowedHosts = new Set([expectedHost, `localhost:${port}`]);
    const pageUrl = `http://${expectedHost}/?t=${sessionToken}`;
    console.log('鲸鲸启动器已打开。如果窗口没有出现，请复制下面的地址到浏览器：');
    console.log(pageUrl);
    if (!noWindow) openWindow(pageUrl);
    setInterval(() => {
        const limit = pageLoaded ? IDLE_EXIT_MS : FIRST_LOAD_MS;
        if (!busy && Date.now() - lastSeen > limit) shutdown();
    }, 5000).unref();
});
