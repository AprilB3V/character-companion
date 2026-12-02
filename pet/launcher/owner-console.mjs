import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadCharacterCore, loadOwnerConsole } from './character-core.mjs';
import { companionHome, defaultsFile, legacyEnvironment } from '../companion-model.mjs';

const secret = () => randomBytes(32).toString('hex');
const directory = () => join(companionHome(), 'launcher');
const recordPath = role => join(role === 'defaults' ? dirname(defaultsFile()) : directory(), role + '-console.json');
async function record(role, value) {
    const path = recordPath(role);
    await mkdir(dirname(path), { recursive: true });
    const temp = path + '.' + randomUUID() + '.tmp';
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(temp, path);
}
const readRecord = async role => JSON.parse(await readFile(recordPath(role), 'utf8'));

export async function prepareHostConsole(demo) {
    const env = process.env;
    const character = env.CL_COMPANION_CHARACTER_ID || 'jingjing';
    const save = env.CL_COMPANION_SAVE_ID || null;
    const entry = env.CL_COMPANION_ENTRY || (env.CL_COMPANION_PACK ? 'desktop' : 'probably-stolen');
    let token = secret();
    if (!env.CL_COMPANION_PACK && !demo) {
        const path = join(companionHome(), 'data', 'console-token.txt');
        await mkdir(join(companionHome(), 'data'), { recursive: true });
        await writeFile(path, token, { flag: 'wx', mode: 0o600 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
        token = env.CHARACTERLIFE_CONSOLE_TOKEN || (await readFile(path, 'utf8')).trim();
    }
    env.CHARACTERLIFE_CONSOLE_TOKEN = token;
    await record('runtime', { character, save, entry, pid: process.pid, port: Number(env.CHARACTERLIFE_CONSOLE_PORT), token });
}

export async function activeConsole(session, expectedBoot) {
    const { host: active, ports } = await session.status();
    if (!active || !ports) throw new Error('请先进入要管理的人生。');
    const [host, control] = await Promise.all([readRecord('runtime'),
        readFile(join(companionHome(), 'running-processes.json'), 'utf8').then(JSON.parse)]);
    if (host.pid !== control.cl || host.port !== ports.console || host.character !== active.characterId ||
        host.save !== (active.saveId ?? null) || host.entry !== active.worldId ||
        resolve(control.dataRoot) !== resolve(companionHome())) throw new Error('活动宿主已改变，请刷新。');
    const { consoleOwnerLink } = await loadOwnerConsole();
    const link = await consoleOwnerLink(host.port, host.token, host.pid, expectedBoot);
    return { ...link, character: host.character, save: host.save, entry: host.entry };
}

// A second menu can open the same settings owner. Only its in-memory database is assembled.
let settingsOwner;
export async function defaultsConsole() {
    const dir = dirname(defaultsFile());
    await mkdir(dir, { recursive: true });
    const { createConsoleServer, consoleOwnerLink } = await loadOwnerConsole();
    if (!settingsOwner) {
        const lock = new DatabaseSync(join(dir, 'model-defaults-owner.sqlite'));
        let acquired = false;
        try {
            lock.exec('BEGIN IMMEDIATE');
            acquired = true;
        } catch (error) {
            lock.close();
            if (error.errcode !== 5) throw error;
        }
        if (acquired) {
            let runtime;
            try {
                const core = await loadCharacterCore();
                runtime = core.assembleRuntime({ dbPath: ':memory:', modelSettingsPath: defaultsFile(), worldId: 'companion-settings',
                    thinkProvider: null, webSearch: null, social: false });
                const token = secret();
                const server = createConsoleServer({ runtime, token, port: 0, model: { env: await legacyEnvironment() },
                    label: '伴侣默认模型 · 工作室与新启动的宿主' });
                const { url } = await server.listen();
                settingsOwner = { server, runtime, lock };
                await record('defaults', { pid: process.pid, port: Number(new URL(url).port), token });
            } catch (error) {
                if (settingsOwner) await settingsOwner.server.close();
                settingsOwner = null;
                runtime?.close();
                lock.close();
                throw error;
            }
        }
    }
    const owner = await readRecord('defaults');
    return consoleOwnerLink(owner.port, owner.token, owner.pid);
}
