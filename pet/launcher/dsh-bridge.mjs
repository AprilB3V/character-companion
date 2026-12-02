import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, open as openFile, readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isPortFree } from './ports.mjs';
import { loadSave } from './instance-saves.mjs';
import { writeState } from './session.mjs';

export const coreDsh = new URL('../../vendor/CharacterLife-VideoCohost/vendor/characterlife/examples/dsh/', import.meta.url);
export const pipeName = run => '\\\\.\\pipe\\companion-dsh-' + run;
const FILE = 'dsh-bridge.json';

export async function profileCheck() {
    let helpers;
    try { helpers = await import(new URL('common.ts', coreDsh)); } catch {
        return { ok: false, level: 'hard', label: '此安装缺少 CL 桥组件，请补全随附依赖。' };
    }
    const { DSH_PROFILE, bundleLinked, profileBundles } = helpers;
    const ok = /^[a-zA-Z0-9_-]+$/.test(DSH_PROFILE) && bundleLinked() && profileBundles()?.includes('characterlife-dsh');
    return { ok: Boolean(ok), level: 'hard', label: ok ? 'CL 专用 DSH 配置就绪' : '需要配置 DSH 聊天桥', fix: 'dsh-setup' };
}

export async function installProfile() {
    const { DSH_PROFILE, profileBundles } = await import(new URL('common.ts', coreDsh));
    const bundles = profileBundles();
    if (['web', 'default', 'jingjing'].includes(DSH_PROFILE) || (bundles && !bundles.includes('characterlife-dsh'))) {
        throw new Error('该 DSH 配置已用于其他工作区。请使用独立的 CL 桥配置名。');
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(DSH_PROFILE)) throw new Error('DSH 专用配置名称无效。');
    const child = spawn(process.execPath, [fileURLToPath(new URL('install.ts', coreDsh))], { windowsHide: true, stdio: 'ignore' });
    const code = await new Promise((done, fail) => { child.once('error', fail); child.once('exit', done); });
    return { ok: code === 0, message: code === 0 ? 'CL 聊天桥已配置。' : '请先安装 DSH，确认专用配置可用，再重试。' };
}

async function contact(run, action) {
    if (!/^[a-f0-9]{48}$/.test(run ?? '')) return null;
    return new Promise((done, fail) => {
        const req = request({ socketPath: pipeName(run), path: '/' + action, method: 'POST', headers: { 'x-bridge-run': run } }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('error', fail);
            res.on('end', () => { try { done(JSON.parse(body)); } catch (error) { fail(error); } });
        });
        req.setTimeout(7000, () => req.destroy(new Error('聊天桥控制进程未响应。')));
        req.on('error', error => ['ENOENT', 'ECONNREFUSED'].includes(error.code) ? done(null) : fail(error));
        req.end();
    });
}

export function createBridge(home) {
    const file = join(home, 'launcher', FILE);
    async function record() {
        try { return JSON.parse(await readFile(file, 'utf8')); }
        catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    }
    async function stop() {
        const { run } = await record();
        // Invalidate even an in-flight worker that has not bound its pipe yet.
        if (!run) return;
        const reply = await contact(run, 'stop');
        await writeState(file, {});
        if (reply?.port) {
            const deadline = Date.now() + 8000;
            while (!await isPortFree(reply.port)) {
                if (Date.now() >= deadline) throw new Error('旧聊天桥端口仍在使用，请稍后重试。');
                await delay(80);
            }
        }
    }
    async function status() {
        const { run } = await record();
        return (await contact(run, 'status'))?.ready ?? false;
    }
    async function open(character, saveId) {
        const { dir: slot } = await loadSave(home, character.id, saveId);
        const { bindActiveLife } = await import(new URL('bound.ts', coreDsh));
        // Recheck the live owner even when an existing browser client is available.
        await bindActiveLife(slot, saveId, character.kernelCharacterId);
        const old = await record();
        if (old.saveId === saveId && old.characterId === character.id) {
            const current = await contact(old.run, 'open');
            if (current?.ready) return { ok: true, url: current.url, alreadyRunning: true };
        }
        await stop();
        const run = randomBytes(24).toString('hex');
        await writeState(file, { run, characterId: character.id, saveId, templateId: character.kernelCharacterId });
        const logs = join(home, 'logs');
        await mkdir(logs, { recursive: true });
        const startupLog = await openFile(join(logs, 'dsh-bridge.log'), 'w', 0o600);
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
            fileURLToPath(new URL('bridge-job.ps1', import.meta.url))], {
            env: { ...process.env, CHARACTER_COMPANION_HOME: home, CL_BRIDGE_RUN: run, CL_BRIDGE_NODE: process.execPath },
            windowsHide: true, stdio: ['ignore', 'ignore', startupLog.fd],
        });
        await startupLog.close();
        let spawnError;
        child.on('error', error => { spawnError = error; });
        child.unref();
        try {
            const deadline = Date.now() + 60000;
            while (Date.now() < deadline) {
                const current = await contact(run, 'open');
                if (current?.ready) return { ok: true, url: current.url };
                if (current?.error) throw new Error(current.error);
                if (spawnError || child.exitCode !== null) throw new Error('DSH 聊天桥已退出（' + (spawnError?.code ?? child.exitCode) + '），请查看日志目录的 dsh-bridge.log。');
                await delay(160);
            }
            throw new Error('DSH 聊天桥启动超时。');
        } catch (error) { await stop(); throw error; }
    }
    async function browserUrl(characterId, saveId) {
        const active = await record();
        if (!saveId || active.saveId !== saveId || active.characterId !== characterId) throw new Error('聊天桥与所选人生不符。');
        const live = await contact(active.run, 'open');
        if (!live?.ready) throw new Error('聊天桥已退出，请回到启动器继续。');
        return live.url;
    }
    return { open, stop, status, browserUrl };
}
