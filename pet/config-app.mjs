// Compatibility entry for Configure.cmd and older source installations.
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultModel } from './companion-model.mjs';

const args = process.argv.slice(2);
const argument = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const config = argument('--config');
if (config) process.env.CHARACTER_COMPANION_CONFIG = resolve(config);
const ensure = args.includes('--ensure');
if (ensure && (args.some(arg => /^-demo$/i.test(arg)) || await defaultModel().catch(() => null))) process.exit(0);
const port = argument('--port');
const child = spawn(process.execPath, [fileURLToPath(new URL('./launcher-app.mjs', import.meta.url)), '--manage',
    ...(args.includes('--no-open') ? ['--no-window'] : ['--browser']), ...(port ? ['--port', port] : [])],
    { stdio: 'inherit', windowsHide: true });
process.once('exit', () => { if (child.exitCode === null) child.kill(); });
const code = await new Promise((done, fail) => { child.once('error', fail); child.once('exit', done); });
process.exitCode = ensure && code === 0 ? 3 : code ?? 1;
