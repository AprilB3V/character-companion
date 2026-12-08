import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { writeState } from './session.mjs';

const run = promisify(execFile);
export function qqServices(root, home) {
    const file = join(home, 'launcher', 'qq-services.json');
    let core = process.env.CL_QQ_CORE_DIR;
    if (!core) {
        for (let dir = root; dirname(dir) !== dir; dir = dirname(dir)) {
            const candidate = join(dir, 'core', 'CharacterLife');
            if (existsSync(join(candidate, 'scripts', 'cl.ts'))) { core = candidate; break; }
        }
    }
    async function deployment() {
        if (!core) throw new Error('请先设置 QQ 机器人的 Core 目录。');
        const source = await realpath(core);
        const profiles = resolve(process.env.CL_ONEBOT_PROFILES_DIR || join(source, 'data', 'profiles'));
        return { source, id: createHash('sha256').update(JSON.stringify([source, profiles])).digest('hex') };
    }
    async function control(command, ...args) {
        const { source } = await deployment();
        try {
            const { stdout } = await run(process.execPath, [join(source, 'scripts', 'cl.ts'), 'manage-' + command, ...args], {
                cwd: source, timeout: 45000, windowsHide: true, maxBuffer: 128 * 1024,
            });
            return JSON.parse(stdout);
        } catch { throw new Error('QQ 配置档或管理命令不可用。请在 QQ 的 Core 目录核对配置与本地服务日志。'); }
    }
    async function entries() {
        const { id } = await deployment();
        const saved = await readFile(file, 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
        return { id, saved, profiles: saved.filter(row => row.deployment === id).map(row => row.profile) };
    }
    async function registered(profile) {
        const state = await entries();
        if (!state.profiles.includes(profile)) throw new Error('请先登记此 QQ 配置档。');
        return state;
    }
    return {
        async list() {
            if (!core) return { needsSetup: true, choices: [], items: [] };
            const { profiles } = await entries();
            const choices = await control('profiles');
            const items = await Promise.all(profiles.map(async profile => {
                try { return await control('status', profile); } catch { return { profile, status: 'missing' }; }
            }));
            return { choices, items };
        },
        async register(profile) {
            const { id, profiles, saved } = await entries();
            if (!(await control('profiles')).includes(profile)) throw new Error('请选择已安装的 QQ 配置档。');
            if (!profiles.includes(profile)) await writeState(file, [...saved, { profile, deployment: id }]);
            return { ok: true };
        },
        async forget(profile) {
            const { id, saved } = await registered(profile);
            await writeState(file, saved.filter(row => row.deployment !== id || row.profile !== profile));
            return { ok: true };
        },
        async start(profile) {
            await registered(profile);
            const result = await control('start', profile);
            if (result.status !== 'running') throw new Error('QQ 后台尚未就绪或端口归属不符。请检查原服务。');
            return { ok: true };
        },
        async open(profile, boot) {
            await registered(profile);
            if (!boot) throw new Error('请刷新 QQ 运行状态。');
            const result = await control('open', profile, boot);
            if (result.status !== 'running' || result.boot !== boot || !result.url) throw new Error('QQ 服务已改变，请刷新。');
            return result.url;
        },
    };
}
