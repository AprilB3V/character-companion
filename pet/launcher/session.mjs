// Launcher session: remembers the last character/world pair and enters or leaves a world.
// Worlds share the relay and overlay ports. A kernel belongs to one version of a character.
import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname } from 'node:path';
import { expandEnv, settingsEnv, settingValues, worldEntryIssue } from './catalog.mjs';
import { checkWorld } from './checks.mjs';
import { DEFAULT_PORTS, validPorts } from './ports.mjs';

export async function readState(statePath) {
    try {
        const data = JSON.parse(await readFile(statePath, 'utf8'));
        const settings = data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings) ? data.settings : {};
        return { last: data.last ?? null, active: data.active ?? null, ports: validPorts(data.ports) ? data.ports : null, settings };
    } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('启动记录无法读取，请恢复 launcher/state.json。');
        return { last: null, active: null, ports: null, settings: {} };
    }
}

export async function writeState(statePath, state) {
    await writeAtomic(statePath, JSON.stringify(state, null, 4) + '\n');
}

export async function writeAtomic(statePath, contents) {
    await mkdir(dirname(statePath), { recursive: true });
    const temp = `${statePath}.${randomBytes(6).toString('hex')}.tmp`;
    try {
        await writeFile(temp, contents, 'utf8');
        // Windows readers may briefly deny delete sharing while opening the previous state.
        for (let attempt = 0; ; attempt++) {
            try { await rename(temp, statePath); break; }
            catch (error) {
                if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 8) throw error;
                await delay(25 * (attempt + 1));
            }
        }
    } finally {
        await rm(temp, { force: true });
    }
}

function namedEntry(characterId, worldId, saveId) {
    if (saveId && (worldId === 'desktop' || (worldId === 'probably-stolen' && characterId === 'jingjing'))) return worldId;
}

/**
 * @param {object} deps
 * @param {() => Promise<{characters: object[], worlds: object[]}>} deps.catalog
 * @param {object} deps.checkContext       passed to checkWorld
 * @param {string} deps.statePath
 * @param {string} deps.installDir
 * @param {(ports: object) => Promise<boolean|object>} deps.running   companion status at these ports, false when stopped
 * @param {() => Promise<object|null>} deps.pickPorts   free relay/cl/console ports for a fresh start
 * @param {(env: object, ports: object, character: object) => Promise<{ok: boolean, output?: string}>} deps.start
 * @param {(options: {includeKernel: boolean}) => Promise<{ok: boolean, output?: string}>} deps.stop
 */
export function createSession(deps) {
    const now = deps.now ?? (() => new Date().toISOString());
    // The ports of the last launcher start; before any, the defaults (a companion started by the old direct path).
    const currentPorts = state => state.ports ?? deps.defaultPorts ?? DEFAULT_PORTS;

    async function resolvePair(characterId, worldId, saveId) {
        const { characters, worlds } = await deps.catalog();
        let character = characters.find(item => item.id === characterId);
        const world = worlds.find(item => item.id === worldId);
        if (!character) return { error: '找不到这个角色。' };
        if (!world) return { error: '找不到这个世界。' };
        if (!character.available) return { error: `${character.name} 的角色包还不能运行。` };
        const issue = worldEntryIssue(world, character);
        if (issue) return { error: issue };
        if (world.kind === 'dsh-bridge' && !saveId) return { error: '请选择要桥接的命名人生。' };
        const bridgeIssue = world.kind === 'dsh-bridge' && character.saves?.find(s => s.id === saveId)?.bridgeIssue;
        if (bridgeIssue) return { error: bridgeIssue };
        const entry = namedEntry(characterId, worldId, saveId);
        if (saveId != null && ((world.kind !== 'desktop' && world.kind !== 'dsh-bridge' && !entry) || !character.saves?.some(save => save.id === saveId))) {
            return { error: '找不到这个角色在所选世界的指定人生存档。' };
        }
        if (character.id === 'jingjing' && (world.kind === 'desktop' || entry)) {
            character = { ...character, ...await deps.desktopJingjing(character) };
        }
        if (character.id === 'jingjing' && world.kind === 'game-companion' && !entry) character = { ...character, packDir: undefined };
        return { character, world, entry };
    }

    function matchesBinding(running, characterId, version, saveId, worldId) {
        if (!running || running.cl === false) return false;
        if (running.binding) return running.binding.characterId === characterId && running.binding.version === version
            && (running.binding.saveId ?? null) === (saveId ?? null)
            && (running.binding.entry ?? null) === (namedEntry(characterId, worldId, saveId) ?? null);
        // Relays from before the character library always ran Jingjing.
        return characterId === 'jingjing' && version === undefined && saveId == null && (!running.templateId || running.templateId === 'jingjing');
    }

    async function status() {
        const state = await readState(deps.statePath);
        const running = await deps.running(currentPorts(state));
        // A companion started outside the launcher has no known world.
        const active = state.active && matchesBinding(running, state.active.characterId, state.active.characterVersion, state.active.saveId, state.active.worldId) ? state.active : null;
        const wantsBridge = state.last?.worldId === 'dsh-cl';
        const sameLife = active && active.worldId === 'desktop' && active.characterId === state.last?.characterId && active.saveId === state.last?.saveId;
        const bridged = wantsBridge && sameLife && await deps.bridge.status();
        return { last: state.last, active: wantsBridge ? (bridged ? { ...active, worldId: 'dsh-cl' } : null) : active,
            host: active, needsCleanup: Boolean(state.ports && !active), running: Boolean(running), ports: running ? currentPorts(state) : null, settings: state.settings };
    }

    /** Save one world setting; it applies the next time that world is entered. */
    async function setSetting(worldId, settingId, value, saveId = null) {
        const { worlds, characters } = await deps.catalog();
        const world = worlds.find(item => item.id === worldId);
        const setting = world?.settings?.find(item => item.id === settingId);
        if (!setting) return { ok: false, message: '找不到这个设置。' };
        if (typeof value !== 'boolean') return { ok: false, message: '设置值无效。' };
        const state = await readState(deps.statePath);
        const liveTrade = worldId === 'probably-stolen' && settingId === 'game-actions';
        if (saveId && (!liveTrade || !characters.find(c => c.id === 'jingjing')?.saves?.some(s => s.id === saveId))) {
            return { ok: false, message: '找不到可授权的人生。' };
        }
        const key = saveId ? worldId + '/' + saveId : worldId;
        const values = { ...settingValues(world, state.settings[key]), [settingId]: value };
        const active = liveTrade && state.active?.worldId === worldId && (state.active.saveId ?? null) === saveId
            ? { ...state.active, settings: values } : state.active;
        await writeState(deps.statePath, { ...state, active, settings: { ...state.settings, [key]: values } });
        if (liveTrade) return { ok: true, message: value ? '已允许该存档自动交易。' : '该存档的自动交易已关闭。' };
        const running = state.active?.worldId === worldId && await deps.running(currentPorts(state));
        return { ok: true, message: running ? `已保存。「${world.name}」正在运行，点「回到」或「进入世界」会重启浮窗让设置生效。` : '已保存，下次进入这个世界时生效。' };
    }

    async function enter(characterId, worldId, saveId) {
        const requested = { characterId, worldId, ...(saveId != null && { saveId }) };
        const selected = await resolvePair(characterId, worldId, saveId);
        if (selected.error) return { ok: false, message: selected.error };
        const bridge = selected.world.kind === 'dsh-bridge';
        if (bridge) {
            const { checks, canEnter } = await checkWorld(selected.world, { ...deps.checkContext, choice: requested });
            if (!canEnter) return { ok: false, message: '请先完成聊天桥的必需项。', checks };
        }
        const hostPair = bridge ? await resolvePair(characterId, 'desktop', saveId) : selected;
        if (hostPair.error) return { ok: false, message: hostPair.error };
        const host = await enterHost(hostPair, requested, bridge);
        if (!host.ok || !bridge) return host;
        try {
            return { ...await deps.bridge.open(selected.character, saveId), message: '已绑定所选人生，点击「打开 DSH 聊天」进入。' };
        } catch (error) {
            return { ok: false, message: '聊天桥未连接。所选桌面宿主仍可单独停止。' + error.message };
        }
    }

    async function enterHost(pair, requested, bridge) {
        const { characterId, saveId } = requested;
        const worldId = pair.world.id;
        const hostWorld = bridge ? { ...pair.world, requires: pair.world.requires.filter(id => id !== 'overlay-window') } : pair.world;
        const { checks, canEnter } = await checkWorld(hostWorld, { ...deps.checkContext, choice: requested });
        if (!canEnter) return { ok: false, message: '还有必需项没准备好。', checks };
        const state = await readState(deps.statePath);
        if (!bridge || state.last?.saveId !== saveId || state.last?.characterId !== characterId) await deps.bridge?.stop();
        const running = await deps.running(currentPorts(state));
        const values = settingValues(pair.world, state.settings[pair.entry === 'probably-stolen' ? worldId + '/' + saveId : worldId]);
        const version = pair.character.packDir ? pair.character.version : undefined;
        const sameKernel = matchesBinding(running, characterId, version, saveId, worldId)
            && (!running.binding || running.binding.templateId === pair.character.kernelCharacterId);
        const sameWorld = sameKernel && state.active?.characterId === characterId && state.active?.worldId === worldId
            && state.active.characterVersion === version && (state.active.saveId ?? null) === (saveId ?? null);
        // Re-entering the running world with changed settings restarts the window and relay to apply them.
        const sameSettings = JSON.stringify(state.active?.settings ?? settingValues(pair.world)) === JSON.stringify(values);
        if (sameWorld && sameSettings && (bridge || !state.active.bridgeOnly)) {
            await writeState(deps.statePath, { ...state, last: requested });
            return { ok: true, message: `已经在「${pair.world.name}」里了。`, alreadyRunning: true };
        }
        await writeState(deps.statePath, { ...state, last: requested });
        // Stop an orphaned kernel after a relay crash before selecting another port block.
        let ports = currentPorts(state);
        if (running || state.ports) {
            const stopped = await deps.stop({ includeKernel: !sameKernel });
            if (!stopped.ok) return { ok: false, message: '没能停下当前角色，请查看启动日志。', output: stopped.output };
        }
        if (!running) {
            ports = await deps.pickPorts();
            if (!ports) return { ok: false, message: '找不到空闲端口（8787–8890 都被占用），请先关掉一些本机服务。' };
        }
        const env = expandEnv(pair.world.env, { installDir: deps.installDir });
        if (pair.entry !== 'probably-stolen') Object.assign(env, settingsEnv(pair.world, values));
        await writeState(deps.statePath, { ...state, last: requested, active: null, ports });
        const started = await deps.start(env, ports, pair.character, saveId, pair.entry, bridge);
        const pairRef = { characterId, worldId, ...(saveId && { saveId }) };
        // Remember the choice even on failure, so "continue" retries the same pair.
        await writeState(deps.statePath, { ...state, last: requested, active: started.ok ? { ...pairRef, ...(version === undefined ? {} : { characterVersion: version }), since: now(), settings: values, ...(bridge && { bridgeOnly: true }) } : null,
            ports });
        return started.ok
            ? { ok: true, message: `${pair.character.name} 已进入「${pair.world.name}」。` }
            : { ok: false, message: '进入失败，请查看输出和日志目录。', output: started.output };
    }

    async function leaveBridge() {
        await deps.bridge.stop();
        const state = await readState(deps.statePath);
        if (state.last?.worldId === 'dsh-cl' && state.active?.worldId === 'desktop') {
            await writeState(deps.statePath, { ...state, last: { ...state.last, worldId: 'desktop' } });
        }
        return { ok: true, message: '聊天桥已退出，桌面宿主仍在运行。' };
    }

    async function leave() {
        await deps.bridge?.stop();
        const state = await readState(deps.statePath);
        const result = await deps.stop({ includeKernel: true });
        if (result.ok) await writeState(deps.statePath, { ...state, active: null, ports: null });
        return { ok: result.ok, message: result.ok ? '已离开世界。' : '停止时出现问题。', output: result.output };
    }

    return { status, enter, leave, leaveBridge, resolvePair, setSetting };
}
