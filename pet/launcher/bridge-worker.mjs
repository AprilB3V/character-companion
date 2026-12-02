import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { coreDsh, pipeName } from './dsh-bridge.mjs';
import { loadSave } from './instance-saves.mjs';

const home = process.env.CHARACTER_COMPANION_HOME;
const run = process.env.CL_BRIDGE_RUN;
const file = join(home, 'launcher', 'dsh-bridge.json');
const record = () => readFile(file, 'utf8').then(JSON.parse);
const selected = await record();
if (selected.run !== run || !/^[a-f0-9]{48}$/.test(run)) { console.error('Bridge request superseded before startup.'); process.exit(1); }
const { dir } = await loadSave(home, selected.characterId, selected.saveId);
const args = [dir, selected.saveId, selected.templateId];
const { bindActiveLife } = await import(new URL('bound.ts', coreDsh));
const binding = await bindActiveLife(...args);
console.error('Selected life authenticated.');
let address;
let port;
async function verify() {
    if ((await record()).run !== run) throw new Error('桥接已结束。');
    const current = await bindActiveLife(...args);
    if (current.token !== binding.token || current.port !== binding.port) throw new Error('宿主已重启，请重新绑定。');
}
const control = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.headers['x-bridge-run'] !== run) { res.writeHead(403).end(); return; }
    if (req.url === '/stop') { res.end(JSON.stringify({ port }), () => process.exit(0)); return; }
    try {
        if (req.url === '/open') await verify();
        res.end(JSON.stringify({ ready: Boolean(address), ...(req.url === '/open' && { url: address }) }));
    } catch { res.end(JSON.stringify({ error: '人生的活动凭据已失效，请重新进入。' }), () => process.exit(1)); }
});
await new Promise((done, fail) => control.once('error', fail).listen(pipeName(run), done));
const probe = createSocket();
await new Promise((done, fail) => probe.once('error', fail).listen(0, '127.0.0.1', done));
port = probe.address().port;
await new Promise(done => probe.close(done));
const chat = spawn(process.execPath, [fileURLToPath(new URL('chat.ts', coreDsh)), '--bound', ...args, '--no-open', '--port', String(port)], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
});
let cause = 'DSH process exited before the chat was closed.';
chat.stderr.on('data', data => {
    const message = data.toString();
    if (message.includes('not found on PATH')) cause = 'DSH executable not found on PATH.';
    else if (message.includes('is not set up')) cause = 'The dedicated CL profile or linked bundle is missing.';
    else if (message.includes('EADDRINUSE')) cause = 'The DSH Web port was taken.';
    else if (message.includes('unauthenticated') || message.includes('binding') || message.includes('active owner')) cause = 'DSH could not verify the selected active life.';
    else if (/MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/.test(message)) cause = 'The DSH runtime dependency is missing.';
});
chat.once('error', error => { console.error('Cannot spawn bound DSH:', error.code); process.exit(1); });
chat.once('exit', code => { console.error(cause, 'exit', code); process.exit(code ?? 1); });
const deadline = setTimeout(() => process.exit(1), 55000);
const prefix = 'http://127.0.0.1:' + port + '/?token=';
createInterface({ input: chat.stdout }).on('line', line => {
    const start = line.indexOf(prefix);
    if (start < 0) return;
    const link = line.slice(start).split(/[\s\u001b]/, 1)[0];
    if (/^[\w.%~-]+$/.test(link.slice(prefix.length))) {
        address = link;
        clearTimeout(deadline);
        console.error('DSH Web ready.');
    }
});
async function monitor() {
    try { await verify(); setTimeout(monitor, 2500).unref(); } catch { console.error('Active life or bridge registration changed.'); process.exit(1); }
}
setTimeout(monitor, 2500).unref();
