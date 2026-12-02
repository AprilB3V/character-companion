import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateSaveId } from './launcher/instance-saves.mjs';

const OWNER_KEY = 'companion.named-life.owner.v1';

function refuse(reason) {
    throw Object.assign(new Error(reason), { code: 'CL_NAMED_LIFE_OWNER', status: 409 });
}

function regularFile(path) {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) refuse('人生登记与存档必须使用各自的本地文件。');
    return info;
}

function readRegistration(guard) {
    const info = regularFile(guard.registry);
    if (!info) return null;
    let record;
    if (info.size < 4096) {
        try { record = JSON.parse(readFileSync(guard.registry, 'utf8')); } catch { /* Fail closed below. */ }
    }
    if (!record || record.saveId !== guard.saveId || !['pending', 'ready'].includes(record.status) ||
        typeof record.instanceId !== 'string' || !record.instanceId || typeof record.nonce !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(record.nonce)) {
        refuse('人生登记无效，请恢复此人生的登记和原存档。');
    }
    return record;
}

function writeRegistration(path, registration) {
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
        writeFileSync(temp, JSON.stringify(registration) + '\n', { flag: 'wx', flush: true });
        renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
}

function checkMarker(record, readMarker) {
    const marker = readMarker()?.value;
    if (record && marker !== record.nonce) {
        refuse(record.status === 'pending' ? '人生首次登记未完成，未确认原存档。请恢复配对的登记和原库，或新建独立人生。'
            : '所选人生数据库与已登记的原库不符。请恢复原存档。');
    }
    if (!record && marker !== undefined) refuse('该库已属于登记过的人生，请恢复对应的人生登记。');
}

/** Run before any writable SQLite open; the verified save directory comes from loadSave. */
export function inspectNamedLifeOwner(dataDir, binding) {
    validateSaveId(binding.saveId);
    if (binding.characterId !== 'jingjing' || basename(dataDir) !== binding.saveId) refuse('所选人生与实际目录不符。');
    const guard = { dbPath: join(dataDir, 'characterlife.db'), saveId: binding.saveId,
        registry: join(dirname(dataDir), '.' + binding.saveId + '.owner.json') };
    const record = readRegistration(guard);
    const file = regularFile(guard.dbPath);
    if (!file) {
        if (record) refuse('已登记的人生存档缺失。请恢复原存档后再进入。');
        return { ...guard, enrolled: false, fresh: true };
    }
    if (file.size === 0) refuse('人生数据库为空，无法验证归属。请恢复原存档。');
    const db = new DatabaseSync(guard.dbPath, { readOnly: true });
    try {
        checkMarker(record, () => db.prepare('SELECT value FROM meta WHERE key = ?').get(OWNER_KEY));
    } catch (error) {
        if ((error.errcode & 255) === 5) throw Object.assign(new Error('存档正在使用中，请关闭占用此存档的服务。'), { code: 'CL_SAVE_IN_USE' });
        throw error;
    } finally { db.close(); }
    return { ...guard, enrolled: Boolean(record), fresh: false };
}

/** Bind the existing Core owner, or create the first owner, under its lifetime DB lock. */
export function claimNamedLifeOwner(guard, runtime, resolveOwner) {
    if (resolve(runtime.db.filePath) !== resolve(guard.dbPath)) refuse('运行时没有打开所选人生的权威存档。');
    let record = readRegistration(guard);
    const owner = runtime.db.transaction(() => {
        checkMarker(record, () => runtime.db.prepare('SELECT value FROM meta WHERE key = ?').get(OWNER_KEY));
        const rows = runtime.persistence.listInstances();
        if (rows.length !== 1 && (record || !guard.fresh || rows.length > 0)) refuse('此人生缺少唯一的原实例，已停止进入。');
        if (rows.length && (rows[0].worldId !== 'desktop' || rows[0].playerId !== 'sillytavern:desktop-player/' + guard.saveId ||
            runtime.identityService.instanceFor('sillytavern', 'desktop-player/' + guard.saveId) !== rows[0].id ||
            (record && rows[0].id !== record.instanceId))) refuse('所选人生的原实例或账号绑定不符。');
        const result = resolveOwner();
        if (!record) {
            record = { status: 'pending', saveId: guard.saveId, instanceId: result.life.instanceId, nonce: randomUUID() };
            // Publish the intent before the DB commit. Restart can finish only if the same nonce committed.
            writeRegistration(guard.registry, record);
            runtime.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(OWNER_KEY, record.nonce);
        }
        return result;
    });
    if (record.status === 'pending') writeRegistration(guard.registry, { ...record, status: 'ready' });
    return owner;
}
