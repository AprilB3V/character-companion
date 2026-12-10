import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseEnv, promisify } from 'node:util';
import { writeAtomic, writeState } from './session.mjs';

const run = promisify(execFile);
const BRIDGE_URL = 'JINGJING_MEMORY_BRIDGE_URL';
const BRIDGE_CREDENTIAL = 'JINGJING_MEMORY_BRIDGE_TOKEN';
const BRIDGE_TOKEN_FILE = 'JINGJING_MEMORY_BRIDGE_TOKEN_FILE';
const BRIDGE_QQ = 'JINGJING_MEMORY_BRIDGE_QQ';
const BRIDGE_INTERVAL = 'JINGJING_MEMORY_BRIDGE_INTERVAL_MIN';
const BRIDGE_KEYS = [BRIDGE_URL, BRIDGE_CREDENTIAL, BRIDGE_TOKEN_FILE, BRIDGE_QQ, BRIDGE_INTERVAL];
const BRIDGE_OFF = { enabled: false, profile: null, qq: null, manual: false };

async function readOptional(path) {
    try { return await readFile(path, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
}

function rewriteBridgeEnv(text, keys, assignments = []) {
    const bom = text.startsWith('\ufeff') ? '\ufeff' : '';
    // Consume quoted values across lines so that their contents stay untouched.
    const records = /^[\t ]*(?:export[\t ]+)?([A-Za-z_]\w*)[\t ]*=[\t ]*(?:"[^"]*"|'[^']*'|\x60[^\x60]*\x60)?[^\r\n]*(?:\r?\n|$)/gm;
    const kept = text.slice(bom.length).replace(records, (line, key) => keys.includes(key) ? '' : line);
    if (!assignments.length) return bom + kept;
    const newline = text.match(/\r?\n/)?.[0] ?? '\n';
    const separator = kept && !kept.endsWith('\n') ? newline : '';
    const end = !text || text.endsWith('\n') || !kept ? newline : '';
    return bom + kept + separator + assignments.join(newline) + end;
}

function consoleSettings({ consolePort, consoleTokenFile }) {
    if (!consoleTokenFile) throw new Error('这个 QQ 配置档的后台没有用令牌文件（CTL_CONSOLE_TOKEN_FILE），暂时不能同步');
    if (!Number.isInteger(consolePort) || consolePort < 1 || consolePort > 65535) throw new Error('这个 QQ 配置档的后台端口无效。');
    if (typeof consoleTokenFile !== 'string' || !isAbsolute(consoleTokenFile) || /[#\r\n\0]/u.test(consoleTokenFile)
        || consoleTokenFile !== consoleTokenFile.trim()) throw new Error('这个 QQ 配置档的后台令牌文件路径无法写入配置。');
    return { url: 'http://127.0.0.1:' + consolePort, tokenFile: consoleTokenFile };
}

export function qqServices(root, home, {
    configPath = join(home, 'config', '.env.video.local'), coreDir = process.env.CL_QQ_CORE_DIR, control: injectedControl,
} = {}) {
    const file = join(home, 'launcher', 'qq-services.json');
    const bridgeFile = join(home, 'launcher', 'qq-bridge.json');
    let core = coreDir;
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
    const control = injectedControl ?? runControl;
    async function runControl(command, ...args) {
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
    async function readBridgeRecord() {
        const text = await readOptional(bridgeFile);
        try { return JSON.parse(text); }
        catch { return null; }
    }
    async function bridge() {
        const values = parseEnv((await readOptional(configPath)).replace(/^\ufeff/u, ''));
        const qq = values[BRIDGE_QQ];
        if (!qq || !(values[BRIDGE_CREDENTIAL]?.trim() || values[BRIDGE_TOKEN_FILE]?.trim())) return BRIDGE_OFF;
        const manual = { enabled: true, profile: null, qq, manual: true };
        const record = await readBridgeRecord();
        if (!record?.profile || values[BRIDGE_CREDENTIAL]?.trim() || !values[BRIDGE_TOKEN_FILE]) return manual;
        try {
            const { id, profiles } = await entries();
            if (record.deployment !== id || !profiles.includes(record.profile)) return manual;
            const { url, tokenFile } = consoleSettings(await control('description', record.profile));
            if (values[BRIDGE_URL] === url && values[BRIDGE_TOKEN_FILE] === tokenFile) {
                return { enabled: true, profile: record.profile, qq, manual: false };
            }
        } catch {
            // The configuration stays active even if the recorded Core cannot identify its source.
        }
        return manual;
    }
    async function enableBridge(profile, qq) {
        const { id } = await registered(profile);
        if (typeof qq !== 'string' || !/^\d{5,12}$/u.test(qq)) throw new Error('主人 QQ 号必须是 5–12 位纯数字。');
        const { url, tokenFile } = consoleSettings(await control('description', profile));
        const text = await readOptional(configPath);
        const next = rewriteBridgeEnv(text, [BRIDGE_URL, BRIDGE_CREDENTIAL, BRIDGE_TOKEN_FILE, BRIDGE_QQ], [
            BRIDGE_URL + '=' + url,
            BRIDGE_TOKEN_FILE + '=' + tokenFile,
            BRIDGE_QQ + '=' + qq,
        ]);
        const previousRecord = await readBridgeRecord();
        await writeState(bridgeFile, { profile, deployment: id });
        try {
            await writeAtomic(configPath, next);
        } catch (error) {
            if (previousRecord) await writeState(bridgeFile, previousRecord);
            else await rm(bridgeFile, { force: true });
            throw error;
        }
        return { enabled: true, profile, qq, manual: false };
    }
    async function disableBridge() {
        const text = await readOptional(configPath);
        const next = rewriteBridgeEnv(text, BRIDGE_KEYS);
        if (next !== text) await writeAtomic(configPath, next);
        await rm(bridgeFile, { force: true });
        return BRIDGE_OFF;
    }
    return {
        bridge, enableBridge, disableBridge,
        async reservedPorts() {
            const { profiles } = await entries().catch(() => ({ profiles: [] }));
            const blocks = await Promise.all(profiles.map(async profile => {
                try {
                    const { consolePort, reportPort } = await control('description', profile);
                    return [consolePort, reportPort];
                } catch {
                    return [];
                }
            }));
            return new Set(blocks.flat().filter(port => Number.isInteger(port) && port > 0 && port <= 65535));
        },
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
            if ((await bridge()).profile === profile) await disableBridge();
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
