// Mod manager backend: list content plugins, stage a dropped folder or .zip, install, switch on/off and uninstall.
// Trust decisions (digest, lock file, reserved IDs, dependencies) stay in Core `characterlife/plugins`;
// this module only adapts them to the launcher and keeps the player-facing on/off list.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadPluginCore } from './character-core.mjs';
import { disabledPlugins, loadCatalog, pluginRoots } from './catalog.mjs';
import { listSaves } from './instance-saves.mjs';

const MAX_FILES = 2000;
export const MAX_PACKAGE_BYTES = 40 * 1024 * 1024;
const STAGE_TTL_MS = 30 * 60_000;
const STAGE_ID = /^[a-f0-9]{24}$/;

const fail = (message, status = 422) => Object.assign(new Error(message), { status });

// Core reports issues in English for authors; the player sees a short Chinese reason and can expand the original.
const REASONS = [
    [/Digest differs|Invalid tree or bundled digest/, '文件在安装后被改动过'],
    [/no confirmed lock entry/, '直接放进了模组文件夹，没有经过安装确认'],
    [/Locked package directory unavailable/, '模组文件夹不见了'],
    [/Reserved official plugin ID|Conflicts with bundled plugin/, '使用了官方保留的编号'],
    [/Duplicate source ID|already claims this source ID/, '和另一个模组编号重复'],
    [/Manifest identity or version differs/, '版本或编号和安装记录不一致'],
    [/requires installed and verified version|dependenc/i, '缺少它依赖的模组'],
    [/downgrade/, '不能用旧版本覆盖新版本'],
    [/Links and junctions are forbidden|link/i, '包里有快捷方式或链接文件'],
    [/Multiple character sources/, '有两个模组提供了同名角色'],
    [/Reserved Jingjing identity/, '冒用了鲸鲸的身份'],
    [/README\.md/, '缺少说明文件 README.md'],
    [/LICENSE|license/, '许可证信息不完整'],
    [/cl-plugin\.json|pluginFormat|pluginApi/, 'cl-plugin.json 写得不对'],
];

export function reasonOf(message) {
    return REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? '包内容不符合模组格式';
}

function inside(base, path) {
    const offset = relative(resolve(base), resolve(path));
    return offset === '' || (!isAbsolute(offset) && offset !== '..' && !offset.startsWith('..' + sep));
}

function authorsOf(manifest) {
    return (manifest.authors ?? []).map(author => typeof author === 'string' ? author : author?.name).filter(Boolean);
}

export function createModStore({ root, home, activeSession }) {
    const stagingRoot = join(home, 'launcher', 'mod-staging');
    const sourcesRoot = join(home, 'launcher', 'mod-sources');
    const backupRoot = join(home, 'archive', 'mods');
    const statePath = join(home, 'launcher', 'mods.json');
    const staged = new Map();

    async function scan() {
        const roots = await pluginRoots(root, home);
        const core = await loadPluginCore();
        const catalog = await core.scanPlugins(roots.userRoot, roots.legacyRoot, { bundled: { root: roots.directory, allow: roots.allow } });
        const lock = await core.readPluginLock(roots.userRoot).catch(() => ({ plugins: [] }));
        return { roots, core, catalog, lock };
    }

    async function list() {
        const { roots, catalog, lock } = await scan();
        const disabled = await disabledPlugins(home);
        const { characters, worlds } = await loadCatalog(root, home, { includeDisabled: true });
        const active = await activeSession().catch(() => null);
        const mods = [];
        for (const manifest of catalog.plugins) {
            if (manifest.id.startsWith('local.')) continue; // Studio characters are listed as one group below.
            const official = Object.hasOwn(roots.allow, manifest.id);
            const entry = lock.plugins.find(item => item.id === manifest.id);
            const ownCharacters = characters.filter(item => item.pluginId === manifest.id);
            const ownWorlds = worlds.filter(item => item.pluginId === manifest.id);
            mods.push({
                id: manifest.id, name: manifest.name, version: manifest.version, summary: manifest.summary,
                authors: authorsOf(manifest), license: manifest.license ?? null, contentWarnings: manifest.contentWarnings ?? [],
                dependencies: Object.keys(manifest.dependencies ?? {}),
                origin: official ? 'official' : 'user', enabled: official || !disabled.has(manifest.id), locked: official,
                characters: await Promise.all(ownCharacters.map(async item => ({ id: item.id, name: item.name,
                    saves: (await listSaves(home, item.id).catch(() => ({ saves: [] }))).saves.length }))),
                worlds: ownWorlds.map(item => ({ id: item.id, name: item.name })),
                inUse: Boolean(active && (ownCharacters.some(item => item.id === active.characterId) || ownWorlds.some(item => item.id === active.worldId))),
                folder: official ? join(roots.directory, manifest.id) : join(roots.userRoot, manifest.id),
                installedFrom: entry?.source ?? null,
            });
        }
        mods.sort((a, b) => Number(b.locked) - Number(a.locked) || a.name.localeCompare(b.name, 'zh-CN'));
        const studio = characters.filter(item => item.source === 'legacy').map(item => ({ id: item.id, name: item.name }));
        // Group Core issues by the package folder they belong to, so each broken package is one row.
        const groups = new Map();
        for (const issue of catalog.issues) {
            const path = resolve(issue.path);
            const base = [roots.userRoot, roots.directory, roots.legacyRoot].find(dir => inside(dir, path) && resolve(dir) !== path);
            const folder = base ? join(base, relative(base, path).split(sep)[0]) : null;
            const key = folder ?? issue.path;
            const name = folder ? relative(base, folder) : issue.path;
            if (!groups.has(key)) groups.set(key, { key, name, folder, official: base === roots.directory,
                installed: lock.plugins.some(item => item.id === name), messages: [] });
            groups.get(key).messages.push(issue.message);
        }
        const problems = [...groups.values()].map(group => ({ ...group, reason: reasonOf(group.messages[0]) }));
        return { mods, studio, problems, folder: roots.userRoot };
    }

    async function persistDisabled(next) {
        await mkdir(dirname(statePath), { recursive: true });
        const temp = statePath + '.' + randomBytes(4).toString('hex') + '.tmp';
        await writeFile(temp, JSON.stringify({ disabled: [...next].sort() }, null, 2) + '\n');
        await rename(temp, statePath);
    }

    async function findMod(id) {
        const { mods } = await list();
        const mod = mods.find(item => item.id === id);
        if (!mod) throw fail('找不到这个模组。', 404);
        return mod;
    }

    async function setEnabled(id, enabled) {
        const mod = await findMod(String(id ?? ''));
        if (mod.locked) throw fail('官方模组随伴侣提供，不能停用。');
        if (!enabled && mod.inUse) throw fail('这个模组的角色或世界正在运行。先离开当前世界，再停用。', 409);
        const disabled = await disabledPlugins(home);
        if (enabled) disabled.delete(mod.id);
        else disabled.add(mod.id);
        await persistDisabled(disabled);
        return { ok: true, message: enabled ? `已启用「${mod.name}」。` : `已停用「${mod.name}」。它的角色和世界暂时不出现在菜单里，存档保留。` };
    }

    async function uninstall(id) {
        const mod = await findMod(String(id ?? ''));
        if (mod.locked) throw fail('官方模组不能卸载。');
        if (mod.inUse) throw fail('这个模组的角色或世界正在运行。先离开当前世界，再卸载。', 409);
        const { core, roots } = await scan();
        if (typeof core.uninstallPlugin !== 'function') throw fail('当前内核还不支持卸载模组，请更新内核。', 501);
        await mkdir(backupRoot, { recursive: true });
        try {
            const result = await core.uninstallPlugin(roots.userRoot, mod.id, { backupDir: backupRoot });
            const disabled = await disabledPlugins(home);
            if (disabled.delete(mod.id)) await persistDisabled(disabled);
            return { ok: true, movedTo: result.movedTo, message: `已卸载「${mod.name}」。文件移到了备份目录，原来的人生存档保留，重新安装后可以继续。` };
        } catch (error) {
            if (error.issues) throw fail('不能卸载：' + error.issues.map(issue => issue.message).join('；'));
            throw error;
        }
    }

    // ---- install: stage → preview → confirm ----

    function sweep() {
        const now = Date.now();
        for (const [stageId, item] of staged) {
            if (now - item.created > STAGE_TTL_MS) { staged.delete(stageId); void rm(item.dir, { recursive: true, force: true }); }
        }
    }

    async function writeFiles(dir, files) {
        if (!Array.isArray(files) || !files.length) throw fail('没有收到任何文件。');
        if (files.length > MAX_FILES) throw fail(`文件太多（上限 ${MAX_FILES} 个）。`);
        const { relativePathProblem } = await loadPluginCore();
        let total = 0;
        for (const file of files) {
            const path = String(file?.path ?? '').replaceAll('\\', '/');
            if (!path || relativePathProblem(path)) throw fail(`文件路径不合法：${path || '（空）'}`);
            const bytes = Buffer.from(String(file.data ?? ''), 'base64');
            total += bytes.length;
            if (total > MAX_PACKAGE_BYTES) throw fail('模组太大（上限 40 MiB）。', 413);
            const target = join(dir, ...path.split('/'));
            if (!inside(dir, target)) throw fail(`文件路径不合法：${path}`);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, bytes, { flag: 'wx' });
        }
    }

    async function expandZip(dir, zip) {
        const bytes = Buffer.from(String(zip?.data ?? ''), 'base64');
        if (!bytes.length) throw fail('压缩包是空的。');
        if (bytes.length > MAX_PACKAGE_BYTES) throw fail('压缩包太大（上限 40 MiB）。', 413);
        if (bytes.readUInt32LE(0) !== 0x04034b50) throw fail('只支持 .zip 压缩包。');
        const archive = dir + '.zip';
        await writeFile(archive, bytes);
        const out = join(dir, 'zip');
        try {
            const code = await new Promise(done => {
                const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
                    'Expand-Archive -LiteralPath $env:CL_MOD_ZIP -DestinationPath $env:CL_MOD_OUT -Force'],
                { windowsHide: true, stdio: 'ignore', env: { ...process.env, CL_MOD_ZIP: archive, CL_MOD_OUT: out } });
                child.on('error', () => done(-1));
                child.on('exit', done);
            });
            if (code !== 0) throw fail('压缩包解不开，可能已损坏。');
        } finally {
            await rm(archive, { force: true });
        }
    }

    // The package root is where cl-plugin.json sits: the top, or a single wrapping folder (as most zips have).
    async function packageRoot(dir) {
        for (let current = dir, depth = 0; depth < 3; depth++) {
            if (existsSync(join(current, 'cl-plugin.json'))) return current;
            const entries = (await readdir(current, { withFileTypes: true })).filter(entry => !entry.name.startsWith('__MACOSX'));
            if (entries.length !== 1 || !entries[0].isDirectory()) break;
            current = join(current, entries[0].name);
        }
        throw fail('这里面没有找到 cl-plugin.json。模组文件夹的最外层应该有这个文件。');
    }

    async function preview(dir) {
        const core = await loadPluginCore();
        const pkg = await core.inspectPluginDirectory(dir);
        const manifest = pkg.manifest;
        const roots = await pluginRoots(root, home);
        const lock = await core.readPluginLock(roots.userRoot).catch(() => ({ plugins: [] }));
        const old = manifest && lock.plugins.find(item => item.id === manifest.id);
        const issues = pkg.issues.map(issue => ({ path: issue.path, message: issue.message, reason: reasonOf(issue.message) }));
        let change = 'new';
        if (old) change = old.version === manifest.version ? 'same' : compareLoose(manifest.version, old.version) < 0 ? 'downgrade' : 'upgrade';
        if (change === 'downgrade') issues.push({ path: 'version', message: 'plugin downgrade is forbidden', reason: reasonOf('downgrade') });
        const { characters } = await loadCatalog(root, home, { includeDisabled: true });
        const clashes = pkg.characters.filter(item => characters.some(existing => existing.id === item.characterId && existing.pluginId !== manifest?.id))
            .map(item => item.pack.manifest.name);
        return {
            ok: issues.length === 0,
            id: manifest?.id ?? null, name: manifest?.name ?? null, version: manifest?.version ?? null,
            summary: manifest?.summary ?? '', authors: manifest ? authorsOf(manifest) : [], license: manifest?.license ?? null,
            contentWarnings: manifest?.contentWarnings ?? [],
            characters: pkg.characters.map(item => ({ id: item.characterId, name: item.pack.manifest.name })),
            worlds: pkg.worlds.map(item => ({ id: item.worldId, name: item.manifest.name })),
            change, from: old?.version ?? null, clashes, issues,
        };
    }

    let leftoversCleared = false;
    async function stage(body) {
        sweep();
        // Previews do not survive a launcher restart; drop whatever an earlier run left behind.
        if (!leftoversCleared) { leftoversCleared = true; await rm(stagingRoot, { recursive: true, force: true }); }
        await mkdir(stagingRoot, { recursive: true });
        const stageId = randomBytes(12).toString('hex');
        const dir = join(stagingRoot, stageId);
        await mkdir(dir);
        try {
            let adopt = null;
            if (body?.adopt) {
                // A folder copied straight into the mods folder: preview a copy; the original is moved aside on install.
                const { userRoot } = await pluginRoots(root, home);
                adopt = join(userRoot, String(body.adopt));
                const name = String(body.adopt);
                const stat = await lstat(adopt).catch(() => null);
                if (!name || name.startsWith('.') || /[\\/]/.test(name) || !inside(userRoot, adopt) || !stat?.isDirectory()) throw fail('找不到这个文件夹。', 404);
                const { readPluginLock } = await loadPluginCore();
                if ((await readPluginLock(userRoot)).plugins.some(item => item.id === name)) throw fail('这个模组已经安装过了。');
                await cp(adopt, join(dir, name), { recursive: true, verbatimSymlinks: true });
            } else if (body?.zip) await expandZip(dir, body.zip);
            else await writeFiles(dir, body?.files);
            const pkgDir = await packageRoot(dir);
            const result = await preview(pkgDir);
            if (result.ok) staged.set(stageId, { dir, pkgDir, id: result.id, name: result.name, change: result.change, adopt, created: Date.now() });
            else await rm(dir, { recursive: true, force: true });
            return { ...result, stageId: result.ok ? stageId : null };
        } catch (error) {
            await rm(dir, { recursive: true, force: true });
            throw error;
        }
    }

    async function install(stageId) {
        if (!STAGE_ID.test(String(stageId ?? '')) || !staged.has(stageId)) throw fail('安装预览已过期，请重新拖入模组。', 410);
        const item = staged.get(stageId);
        staged.delete(stageId);
        const { core, roots } = await scan();
        // A stable per-ID source path, so updating a mod by dropping a newer copy is not treated as a new origin.
        const source = join(sourcesRoot, item.id);
        try {
            await mkdir(sourcesRoot, { recursive: true });
            await rm(source, { recursive: true, force: true });
            await rename(item.pkgDir, source).catch(async () => { await cp(item.pkgDir, source, { recursive: true }); });
            if (item.adopt) {
                await mkdir(backupRoot, { recursive: true });
                await rename(item.adopt, join(backupRoot, relative(dirname(item.adopt), item.adopt) + '-' + Date.now()));
            }
            const entry = await core.installFromDirectory(source, roots.userRoot, { confirmSourceChange: true });
            return { ok: true, id: entry.id, version: entry.version, message: item.change === 'upgrade' ? `已把「${item.name}」更新到 ${entry.version}。` : `已安装「${item.name}」${entry.version}。` };
        } catch (error) {
            if (error.issues) throw fail('安装失败：' + error.issues.map(issue => reasonOf(issue.message) + '（' + issue.message + '）').join('；'));
            throw error;
        } finally {
            await rm(source, { recursive: true, force: true });
            await rm(item.dir, { recursive: true, force: true });
        }
    }

    async function cancel(stageId) {
        const item = staged.get(stageId);
        staged.delete(stageId);
        if (item) await rm(item.dir, { recursive: true, force: true });
        return { ok: true };
    }

    async function folder() {
        const { userRoot } = await pluginRoots(root, home);
        await mkdir(userRoot, { recursive: true });
        if (!(await lstat(userRoot)).isDirectory()) throw fail('模组文件夹不可用。');
        return userRoot;
    }

    return { list, setEnabled, uninstall, stage, install, cancel, folder };
}

// Ordering for the preview only; Core enforces the exact SemVer rule at install time.
function compareLoose(a, b) {
    const parts = version => version.split(/[+-]/)[0].split('.').map(Number);
    const [x, y] = [parts(a), parts(b)];
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
}
