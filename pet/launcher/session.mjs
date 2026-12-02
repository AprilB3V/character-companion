// Launcher session: remembers the last character/world pair and enters or leaves a world.
// Worlds share the relay and overlay ports. A kernel belongs to one version of a character.
import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { expandEnv, settingsEnv, settingValues, worldAllows } from './catalog.mjs';
import { checkWorld } from './checks.mjs';
import { DEFAULT_PORTS, validPorts } from './ports.mjs';

export async function readState(statePath) {
    try {
        const data = JSON.parse(await readFile(statePath, 'utf8'));
        const settings = data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings) ? data.settings : {};
        return { last: data.last ?? null, active: data.active ?? null, ports: validPorts(data.ports) ? data.ports : null, settings };
    } catch {
        return { last: null, active: null, ports: null, settings: {} };
    }
}

export async function writeState(statePath, state) {
    await mkdir(dirname(statePath), { recursive: true });
    const temp = `${statePath}.${randomBytes(6).toString('hex')}.tmp`;
    try {
        await writeFile(temp, `${JSON.stringify(state, null, 4)}\n`, 'utf8');
        await rename(temp, statePath);
    } finally {
        await rm(temp, { force: true });
    }
}

function namedJingjingEntry(characterId, worldId, saveId) {
    if (characterId === 'jingjing' && saveId && (worldId === 'desktop' || worldId === 'probably-stolen')) return worldId;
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
        if (character.editable && world.kind !== 'desktop') return { error: '自建角色目前可以进入桌面闲聊。' };
        if (!worldAllows(world, character.id)) return { error: `${character.name} 不能进入「${world.name}」。` };
        const entry = namedJingjingEntry(characterId, worldId, saveId);
        if (saveId != null && ((world.kind !== 'desktop' && !entry) || !character.saves?.some(save => save.id === saveId))) {
            return { error: '找不到这个角色在所选世界的指定人生存档。' };
        }
        if (character.id === 'jingjing' && (world.kind === 'desktop' || entry)) {
            character = { ...character, ...await deps.desktopJingjing() };
        }
        return { character, world, entry };
    }

    function matchesBinding(running, characterId, version, saveId, worldId) {
        if (!running || running.cl === false) return false;
        if (running.binding) return running.binding.characterId === characterId && running.binding.version === version
            && (running.binding.saveId ?? null) === (saveId ?? null)
            && (running.binding.entry ?? null) === (namedJingjingEntry(characterId, worldId, saveId) ?? null);
        // Relays from before the character library always ran Jingjing.
        return characterId === 'jingjing' && version === undefined && saveId == null && (!running.templateId || running.templateId === 'jingjing');
    }

    async function status() {
        const state = await readState(deps.statePath);
        const running = await deps.running(currentPorts(state));
        // A companion started outside the launcher has no known world.
        const active = state.active && matchesBinding(running, state.active.characterId, state.active.characterVersion, state.active.saveId, state.active.worldId) ? state.active : null;
        return { last: state.last, active, running: Boolean(running), ports: running ? currentPorts(state) : null, settings: state.settings };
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
        const pair = await resolvePair(characterId, worldId, saveId);
        if (pair.error) return { ok: false, message: pair.error };
        const { checks, canEnter } = await checkWorld(pair.world, deps.checkContext);
        if (!canEnter) return { ok: false, message: '还有必需项没准备好。', checks };
        const state = await readState(deps.statePath);
        const running = await deps.running(currentPorts(state));
        const values = settingValues(pair.world, state.settings[pair.entry === 'probably-stolen' ? worldId + '/' + saveId : worldId]);
        const version = pair.character.packDir ? pair.character.version : undefined;
        const sameKernel = matchesBinding(running, characterId, version, saveId, worldId)
            && (!running.binding || running.binding.templateId === pair.character.kernelCharacterId);
        const sameWorld = sameKernel && state.active?.characterId === characterId && state.active?.worldId === worldId
            && state.active.characterVersion === version && (state.active.saveId ?? null) === (saveId ?? null);
        // Re-entering the running world with changed settings restarts the window and relay to apply them.
        const sameSettings = JSON.stringify(state.active?.settings ?? settingValues(pair.world)) === JSON.stringify(values);
        if (sameWorld && sameSettings) return { ok: true, message: `已经在「${pair.world.name}」里了。`, alreadyRunning: true };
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
        const started = await deps.start(env, ports, pair.character, saveId, pair.entry);
        const pairRef = { characterId, worldId, ...(saveId && { saveId }) };
        // Remember the choice even on failure, so "continue" retries the same pair.
        await writeState(deps.statePath, { ...state, last: pairRef, active: started.ok ? { ...pairRef, ...(version === undefined ? {} : { characterVersion: version }), since: now(), settings: values } : null,
            ports: started.ok ? ports : state.ports });
        return started.ok
            ? { ok: true, message: `${pair.character.name} 已进入「${pair.world.name}」。` }
            : { ok: false, message: '进入失败，请查看输出和日志目录。', output: started.output };
    }

    async function leave() {
        const state = await readState(deps.statePath);
        const result = await deps.stop({ includeKernel: true });
        if (result.ok) await writeState(deps.statePath, { ...state, active: null, ports: null });
        return { ok: result.ok, message: result.ok ? '已离开世界。' : '停止时出现问题。', output: result.output };
    }

    return { status, enter, leave, resolvePair, setSetting };
}
