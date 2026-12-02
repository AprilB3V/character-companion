// Requirement checks shown on world cards. "hard" failures block entering; "soft" ones only warn.
import { profileCheck } from './dsh-bridge.mjs';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { statusFromText } from '../config-core.mjs';
import { DEFAULT_GAME_STATE_PATHS } from '../game-world.mjs';

const GAME_LIVE_MS = 15_000;
export const READER_URL = 'https://steamcommunity.com/sharedfiles/filedetails/?id=3835039157';

async function modelConfig({ configPath, modelFor, choice }) {
    if (modelFor) {
        try {
            if (await modelFor(choice)) return { ok: true, level: 'hard', label: '模型已配置' };
        } catch { return { ok: false, level: 'hard', label: '模型配置无法读取，请在管理后台核对', fix: 'settings' }; }
        return { ok: false, level: 'hard', label: '请先配置模型', fix: 'settings' };
    }
    let configText;
    try {
        configText = await readFile(configPath, 'utf8');
    } catch {
        return { ok: false, level: 'hard', label: '模型未配置', fix: 'settings' };
    }
    const status = statusFromText(configText);
    return status.ready
        ? { ok: true, level: 'hard', label: status.mode === 'demo' ? '模型：演示模式' : '模型已配置' }
        : { ok: false, level: 'hard', label: '模型配置不完整', fix: 'settings' };
}

async function overlayWindow({ electronExe }) {
    return existsSync(electronExe)
        ? { ok: true, level: 'hard', label: '浮窗组件就绪' }
        : { ok: false, level: 'hard', label: '缺少浮窗组件，请重新运行 install.cmd' };
}

async function gameReader({ gameStatePaths = DEFAULT_GAME_STATE_PATHS, now = Date.now() }) {
    let newest = null;
    for (const path of gameStatePaths) {
        try {
            const info = await stat(path);
            if (!newest || info.mtimeMs > newest) newest = info.mtimeMs;
        } catch { /* not written yet */ }
    }
    if (newest === null) return { ok: false, level: 'soft', label: '未检测到读取模组（可先进入，载入存档后自动连上）', fix: 'reader' };
    if (now - newest <= GAME_LIVE_MS) return { ok: true, level: 'soft', label: '游戏运行中' };
    return { ok: true, level: 'soft', label: '已装读取模组，游戏未运行' };
}

const CHECKS = { 'model-config': modelConfig, 'overlay-window': overlayWindow, 'game-reader': gameReader, 'dsh-profile': profileCheck };

/** Run each requirement of a world; returns { checks, canEnter }. */
export async function checkWorld(world, context) {
    const checks = [];
    for (const id of world.requires) checks.push({ id, ...await CHECKS[id](context) });
    return { checks, canEnter: checks.every(check => check.ok || check.level !== 'hard') };
}
