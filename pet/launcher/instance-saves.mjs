import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { personalitySeed } from './personality-points.mjs';

const SAVE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const fail = message => Object.assign(new Error(message), { status: 422 });

export function validateSaveId(id) {
    if (typeof id !== 'string' || !SAVE_ID.test(id)) throw fail('无效的人生存档编号。');
}

async function characterDirectory(home, characterId, suffix, create) {
    if (typeof characterId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(characterId) || characterId.length > 48) {
        throw fail('无效的角色编号。');
    }
    let dir = resolve(home);
    if (create) await mkdir(dir, { recursive: true });
    const root = await realpath(dir);
    for (const part of ['data', 'characters', characterId, ...suffix]) {
        dir = join(dir, part);
        if (create) await mkdir(dir).catch(error => { if (error.code !== 'EEXIST') throw error; });
        if (!(await lstat(dir)).isDirectory()) throw fail('角色存档需要独立的本地目录。');
    }
    if (relative(root, await realpath(dir)) !== relative(resolve(home), dir)) throw fail('存档目录与所选角色不符。');
    return dir;
}

async function readSlot(dir, characterId, id) {
    const file = join(dir, 'instance.json');
    const info = await lstat(file);
    if (!info.isFile() || info.size > 4096) throw fail('人生存档的设定文件无效。');
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (data.id !== id || data.characterId !== characterId || typeof data.name !== 'string' || !data.name.trim()) {
        throw fail('人生存档与所选角色不符。');
    }
    return { id, characterId, name: data.name, seed: personalitySeed(data.seed) };
}

export async function createSave(home, characterId, name, tuning) {
    if (typeof name !== 'string' || !name.trim() || name.length > 60) throw fail('请填写 1 到 60 字的存档名称。');
    let seed;
    try { seed = personalitySeed(tuning); } catch (error) { throw fail(error.message); }
    const parent = await characterDirectory(home, characterId, ['instances'], true);
    const id = randomUUID();
    const dir = join(parent, id);
    const save = { id, characterId, name: name.trim(), seed };
    await mkdir(dir);
    const temp = join(dir, 'instance.tmp');
    await writeFile(temp, JSON.stringify(save, null, 4) + '\n', { flag: 'wx' });
    await rename(temp, join(dir, 'instance.json'));
    return save;
}

// Menu hints use companion registration files only. The active host still verifies the actual save.
async function bridgeIssue(parent, id) {
    const info = file => lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    const [db, registration] = await Promise.all([info(join(parent, id, 'characterlife.db')), info(join(parent, '.' + id + '.owner.json'))]);
    if (db && !registration) return '旧桌面人生尚未登记聊天桥';
    if (registration && !db) return '已登记的人生缺少原存档';
    return null;
}

export async function listSaves(home, characterId) {
    const saves = [];
    const problems = [];
    let dir;
    try { dir = await characterDirectory(home, characterId, ['instances'], false); }
    catch (error) {
        if (error.code !== 'ENOENT') problems.push({ id: characterId, message: error.message });
        return { saves, problems };
    }
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !SAVE_ID.test(entry.name)) continue;
        try {
            const save = await readSlot(join(dir, entry.name), characterId, entry.name);
            const issue = await bridgeIssue(dir, entry.name);
            saves.push(issue ? { ...save, bridgeIssue: issue } : save);
        }
        catch (error) {
            if (error.code !== 'ENOENT') problems.push({ id: entry.name, message: '无法读取人生存档。' });
        }
    }
    saves.sort((a, b) => a.name.localeCompare(b.name));
    return { saves, problems };
}

export async function loadSave(home, characterId, id) {
    if (id == null) return { dir: await characterDirectory(home, characterId, [], true), save: null };
    validateSaveId(id);
    try {
        const dir = await characterDirectory(home, characterId, ['instances', id], false);
        return { dir, save: await readSlot(dir, characterId, id) };
    } catch (error) {
        if (error.code === 'ENOENT') throw fail('找不到所选角色的人生存档。');
        throw error;
    }
}
