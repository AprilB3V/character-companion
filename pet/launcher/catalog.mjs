// Character and world manifests for the launcher (main menu → character → world → enter).
import { companionHome } from '../companion-model.mjs';
import { loadPluginCore } from './character-core.mjs';
import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const SCHEMA_VERSION = 1;
const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
// Manifests may only tune the companion's own variables, never PATH, NODE_OPTIONS or credentials.
const ENV_KEY = /^JINGJING_[A-Z0-9_]{1,40}$/;
const ENV_DENY = new Set(['JINGJING_WORLD_TOKEN']);
export const KNOWN_REQUIREMENTS = ['model-config', 'overlay-window', 'game-reader', 'dsh-profile'];
export const WORLD_KINDS = ['game-companion', 'desktop', 'dsh-bridge'];
export const SETTING_TYPES = ['toggle'];
const MAX_SETTINGS = 8;
// start.ps1 binds the kernel to this character; other characters wait for the multi-character kernel.
export const SUPPORTED_KERNEL_CHARACTERS = new Set(['jingjing']);

function text(value, max) {
    return typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;
}

function insideRoot(root, relativePath) {
    if (typeof relativePath !== 'string' || !relativePath) return null;
    const full = resolve(root, relativePath);
    return full.startsWith(resolve(root) + sep) ? full : null;
}

export function validateCharacter(raw, root) {
    const errors = [];
    if (raw?.schema !== SCHEMA_VERSION) errors.push('schema');
    if (!SAFE_ID.test(raw?.id ?? '')) errors.push('id');
    const name = text(raw?.name, 24);
    if (!name) errors.push('name');
    const portrait = insideRoot(root, raw?.portrait);
    if (!portrait || !/\.png$/i.test(portrait)) errors.push('portrait');
    if (!SAFE_ID.test(raw?.kernelCharacterId ?? '')) errors.push('kernelCharacterId');
    if (errors.length) return { ok: false, errors };
    return {
        ok: true,
        value: {
            id: raw.id, name, tagline: text(raw.tagline, 80) ?? '',
            portraitPath: portrait, kernelCharacterId: raw.kernelCharacterId,
            memoryScope: ['instance', 'world'].includes(raw.memoryScope) ? raw.memoryScope : 'character',
            available: SUPPORTED_KERNEL_CHARACTERS.has(raw.kernelCharacterId),
        },
    };
}

export function validateWorld(raw) {
    const errors = [];
    if (raw?.schema !== SCHEMA_VERSION) errors.push('schema');
    if (!SAFE_ID.test(raw?.id ?? '')) errors.push('id');
    const name = text(raw?.name, 24);
    if (!name) errors.push('name');
    if (!WORLD_KINDS.includes(raw?.kind)) errors.push('kind');
    const characters = Array.isArray(raw?.characters) ? raw.characters : null;
    if (!characters?.length || !characters.every(id => id === '*' || SAFE_ID.test(id))) errors.push('characters');
    const requires = Array.isArray(raw?.requires) ? raw.requires : null;
    if (!requires || !requires.every(item => KNOWN_REQUIREMENTS.includes(item))) errors.push('requires');
    const env = raw?.env ?? {};
    if (typeof env !== 'object' || Array.isArray(env)
        || !Object.entries(env).every(([key, value]) => ENV_KEY.test(key) && !ENV_DENY.has(key) && typeof value === 'string' && value.length <= 260)) {
        errors.push('env');
    }
    const settings = validateSettings(raw?.settings ?? [], env);
    if (!settings) errors.push('settings');
    if (errors.length) return { ok: false, errors };
    return {
        ok: true,
        value: { id: raw.id, name, kind: raw.kind, summary: text(raw.summary, 120) ?? '', characters, requires, env, settings },
    };
}

/**
 * Per-world options the player can change in the launcher. A toggle sets its variable to "1" when on and
 * leaves it unset when off; the same JINGJING_* rules as `env` apply, and a setting may not shadow `env`.
 */
function validateSettings(raw, env) {
    if (!Array.isArray(raw) || raw.length > MAX_SETTINGS) return null;
    const ids = new Set();
    const keys = new Set(Object.keys(env));
    const settings = [];
    for (const item of raw) {
        const label = text(item?.label, 24);
        if (!SAFE_ID.test(item?.id ?? '') || ids.has(item.id) || !label || !SETTING_TYPES.includes(item?.type)
            || !ENV_KEY.test(item?.env ?? '') || ENV_DENY.has(item.env) || keys.has(item.env)
            || (item.default !== undefined && typeof item.default !== 'boolean')
            || (item.description !== undefined && !text(item.description, 160))) return null;
        ids.add(item.id);
        keys.add(item.env);
        settings.push({ id: item.id, type: item.type, label, description: text(item.description, 160) ?? '',
            experimental: item.experimental === true, env: item.env, default: item.default === true });
    }
    return settings;
}

/** Effective values: saved choices over manifest defaults; unknown saved keys are ignored. */
export function settingValues(world, saved = {}) {
    const values = {};
    for (const setting of world.settings ?? []) values[setting.id] = typeof saved?.[setting.id] === 'boolean' ? saved[setting.id] : setting.default;
    return values;
}

export function settingsEnv(world, values) {
    const result = {};
    for (const setting of world.settings ?? []) if (values[setting.id]) result[setting.env] = '1';
    return result;
}

/** Every variable a world may set, through env or settings; cleared before each start. */
export function worldEnvKeys(world) {
    return [...Object.keys(world.env), ...(world.settings ?? []).map(setting => setting.env)];
}

export function worldAllows(world, characterId) {
    return world.characters.includes('*') || world.characters.includes(characterId);
}

export function worldEntryIssue(world, character) {
    if (world.kind === 'dsh-bridge') return character.editable ? null : '不兼容：此角色没有 DSH CL 聊天桥授权。';
    if ((character.editable || character.source === 'user') && world.kind !== 'desktop') return '不兼容：自建角色支持桌面闲聊和 DSH CL 聊天桥；当铺只适配鲸鲸。';
    if (!worldAllows(world, character.id)) return `${character.name} 不能进入「${world.name}」。请从菜单选择支持该角色的世界。`;
    return null;
}

/** Expand ${installDir} in manifest env values; other placeholders are rejected. */
export function expandEnv(env, { installDir }) {
    const result = {};
    for (const [key, value] of Object.entries(env)) {
        const expanded = value.replaceAll('${installDir}', installDir);
        if (expanded.includes('${')) throw new Error(`Unknown placeholder in ${key}`);
        result[key] = expanded;
    }
    return result;
}

async function readManifests(dir, fileName, validate) {
    const items = [];
    const problems = [];
    if (!existsSync(dir)) return { items, problems };
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const file = join(dir, entry.name, fileName);
        if (!existsSync(file)) continue;
        let raw;
        try {
            raw = JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, ''));
        } catch {
            problems.push({ file, errors: ['json'] });
            continue;
        }
        const result = validate(raw);
        if (!result.ok) problems.push({ file, errors: result.errors });
        else if (result.value.id !== entry.name) problems.push({ file, errors: ['id-folder-mismatch'] });
        else items.push(result.value);
    }
    items.sort((a, b) => a.id.localeCompare(b.id));
    return { items, problems };
}

/** Bundled and user plugin roots with the release allowlist; shared by the catalog and the mod manager. */
export async function pluginRoots(root, home = companionHome()) {
    const directory = join(root, 'plugins', 'bundled');
    const problems = [];
    let allow = {};
    try {
        allow = JSON.parse(await readFile(join(root, 'plugins', 'bundled.allow.json'), 'utf8'));
        if (!allow || Array.isArray(allow) || typeof allow !== 'object') throw new Error('Invalid bundled allowlist');
    } catch (error) {
        allow = {};
        if (error.code !== 'ENOENT' || existsSync(directory)) problems.push({ file: directory, errors: [error.message] });
    }
    return { directory, allow, userRoot: join(home, 'plugins'), legacyRoot: join(home, 'characters'), problems };
}

/** Plugin IDs the player switched off in the mod manager. Official bundled plugins cannot be disabled. */
export async function disabledPlugins(home = companionHome()) {
    try {
        const raw = JSON.parse(await readFile(join(home, 'launcher', 'mods.json'), 'utf8'));
        return new Set(Array.isArray(raw?.disabled) ? raw.disabled.filter(id => typeof id === 'string' && !id.startsWith('cl.')) : []);
    } catch {
        return new Set();
    }
}

export async function loadCatalog(root, home = companionHome(), { includeDisabled = false } = {}) {
    const { directory, allow, userRoot, legacyRoot, problems } = await pluginRoots(root, home);
    const { scanPlugins } = await loadPluginCore();
    const scanned = await scanPlugins(userRoot, legacyRoot, { bundled: { root: directory, allow } });
    const disabled = includeDisabled ? new Set() : await disabledPlugins(home);
    const catalog = { ...scanned, characters: scanned.characters.filter(item => !disabled.has(item.pluginId)),
        worlds: scanned.worlds.filter(item => !disabled.has(item.pluginId)) };
    const inside = (base, dir) => {
        const path = relative(base, dir);
        return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
    };
    const origin = dir => inside(directory, dir) ? 'bundled' : inside(legacyRoot, dir) ? 'legacy' : 'user';
    const characters = [];
    for (const { pluginId, pack } of catalog.characters) {
        const { id, name, summary, version } = pack.manifest;
        const source = origin(pack.dir);
        if ((id === 'jingjing' && pluginId !== 'cl.jingjing') || (id !== 'jingjing' && ['char_jingjing', 'jingjing'].includes(pack.template.id))) {
            problems.push({ file: pack.dir, errors: ['Reserved Jingjing identity'] });
            continue;
        }
        const official = pluginId === 'cl.jingjing';
        const display = official ? validateCharacter(JSON.parse(await readFile(new URL('./jingjing-display.json', import.meta.url), 'utf8')), root).value : null;
        characters.push({ id, name, tagline: summary, portraitPath: pack.files.portrait ?? null, available: true,
            editable: source === 'legacy', memoryScope: 'instance', version, kernelCharacterId: pack.template.id,
            ...display, packDir: pack.dir, pluginId, source });
    }
    // Only legacy worlds shipped with the distribution use the environment-capable parser.
    const legacy = await readManifests(join(root, 'worlds'), 'world.manifest.json', validateWorld);
    const worlds = legacy.items.map(world => ({ ...world, source: 'legacy', pluginId: null }));
    for (const { pluginId, dir, manifest } of catalog.worlds) {
        if (worlds.some(world => world.id === manifest.id)) {
            problems.push({ file: dir, errors: ['Duplicate world ID: ' + manifest.id] });
            continue;
        }
        worlds.push({ ...manifest, characters: manifest.characters ?? ['*'], settings: [],
            requires: [...new Set(['model-config', ...(manifest.requires ?? [])])],
            env: { JINGJING_GAME_STATE_PATH: '${installDir}/worlds/desktop/no-game.json' }, pluginId, source: origin(dir) });
    }
    const seen = new Set();
    const ambiguous = new Set();
    for (const { id } of characters) {
        if (seen.has(id)) ambiguous.add(id);
        seen.add(id);
    }
    for (const id of ambiguous) problems.push({ file: id, errors: ['Multiple character sources require selection'] });
    return { characters: characters.filter(item => !ambiguous.has(item.id)), worlds, problems: [...problems, ...legacy.problems, ...catalog.issues.map(issue => ({ file: issue.path, errors: [issue.message] }))] };
}
