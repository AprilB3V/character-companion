import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOwnerConsole } from './launcher/character-core.mjs';
import { parseEnv } from './config-core.mjs';
import { getModelStatus } from './model-status.mjs';

export const companionHome = () => process.env.CHARACTER_COMPANION_HOME
    ?? join(process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '.', 'AppData', 'Local'), 'CharacterCompanion');
export const configFile = () => process.env.CHARACTER_COMPANION_CONFIG ?? join(companionHome(), 'config', '.env.video.local');
export const defaultsFile = () => join(companionHome(), 'config', 'companion-model-settings.json');
const COHOST_DIR = fileURLToPath(new URL('../vendor/CharacterLife-VideoCohost/', import.meta.url));

export async function legacyEnvironment(file = configFile()) {
    const text = await readFile(file, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
    });
    const { active } = parseEnv(text);
    const env = { ...process.env, ...active, JINGJING_ALLOW_MOCK: '0' };
    env.CHARACTERLIFE_MODEL_SETTINGS = active.CHARACTERLIFE_MODEL_SETTINGS?.trim() || '';
    // Installed hosts take their fallback from this installation, including on machines running a separate QQ profile.
    for (const [neutral, legacy] of [['API_KEY', 'API_KEY'], ['BASE_URL', 'BASE_URL'], ['NAME', 'MODEL']]) {
        env['CHARACTERLIFE_MODEL_' + neutral] = env['DEEPSEEK_' + legacy] = active['DEEPSEEK_' + legacy] || '';
    }
    env.CHARACTERLIFE_MODEL_MODEL = env.DEEPSEEK_MODEL;
    return env;
}

export async function defaultModel(file = configFile(), metadataOnly = false) {
    const env = await legacyEnvironment(file);
    const path = defaultsFile();
    if (existsSync(path)) {
        const { activeConsoleConnection, activeConsoleModel } = await loadOwnerConsole();
        const active = metadataOnly ? activeConsoleModel(path, env) : await activeConsoleConnection(path, env);
        if (active) return active;
    }
    const status = getModelStatus(env);
    return status.mode === 'model' ? { model: status.model, baseUrl: env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com',
        apiKey: env.DEEPSEEK_API_KEY } : null;
}

export async function lifeConnection(choice, env, metadataOnly = false) {
    if (!choice?.characterId) return null;
    const source = env ?? await legacyEnvironment();
    let dir = join(companionHome(), 'data');
    if (choice.worldId !== 'probably-stolen' || choice.saveId) {
        if (!/^[a-z0-9-]{1,48}$/.test(choice.characterId)) throw new Error('角色编号无效。');
        dir = join(dir, 'characters', choice.characterId);
        if (choice.saveId) {
            const { loadSave } = await import('./launcher/instance-saves.mjs');
            dir = (await loadSave(companionHome(), choice.characterId, choice.saveId)).dir;
        }
    }
    const original = choice.worldId === 'probably-stolen' && !choice.saveId;
    const path = original && source.CHARACTERLIFE_MODEL_SETTINGS ? resolve(COHOST_DIR, source.CHARACTERLIFE_MODEL_SETTINGS) : join(dir, 'model-settings.json');
    if (resolve(path).toLowerCase() === resolve(defaultsFile()).toLowerCase()) throw new Error('原始当铺的模型文件须与伴侣默认连接分开。');
    if (!existsSync(path)) return null;
    const { activeConsoleConnection, activeConsoleModel } = await loadOwnerConsole();
    return metadataOnly ? activeConsoleModel(path, source) : activeConsoleConnection(path, source);
}

export function currentChoice() {
    return { characterId: process.env.CL_COMPANION_CHARACTER_ID || 'jingjing',
        worldId: process.env.CL_COMPANION_ENTRY || (process.env.CL_COMPANION_PACK ? 'desktop' : 'probably-stolen'),
        saveId: process.env.CL_COMPANION_SAVE_ID || null };
}

export async function prepareInstalledModel(forRelay = false) {
    if (process.env.CL_COMPANION_INSTALLED !== '1' || process.env.JINGJING_ALLOW_MOCK === '1') return;
    const env = await legacyEnvironment();
    process.env.CHARACTERLIFE_MODEL_SETTINGS = env.CHARACTERLIFE_MODEL_SETTINGS ? resolve(COHOST_DIR, env.CHARACTERLIFE_MODEL_SETTINGS) : '';
    const life = await lifeConnection(currentChoice(), env);
    const config = (forRelay && life) || await defaultModel();
    process.env.CHARACTERLIFE_MODEL_API_KEY = process.env.DEEPSEEK_API_KEY = config?.apiKey ?? '';
    process.env.CHARACTERLIFE_MODEL_BASE_URL = process.env.DEEPSEEK_BASE_URL = config?.baseUrl ?? '';
    process.env.CHARACTERLIFE_MODEL_MODEL = process.env.CHARACTERLIFE_MODEL_NAME = process.env.DEEPSEEK_MODEL = config?.model ?? '';
    if (config?.reasoning) process.env.CHARACTERLIFE_REASONING = config.reasoning;
    return life ? { mode: 'model', ready: true, model: life.model } : null;
}
