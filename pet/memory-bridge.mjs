import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { loadCharacterCore } from './launcher/character-core.mjs';

export const SOURCE_REF_PREFIX = 'bridge:onebot:';
export const MAX_PER_SYNC = 50;
const BRIDGE_ACTOR = {
    id: 'bridge:onebot',
    label: 'QQ 记忆同步桥',
    capabilities: new Set(['memory:write', 'memory:delete']),
};

const DEFAULT_URL = 'http://127.0.0.1:8788';
class BridgeError extends Error {}

function consoleOrigin(url) {
    if (!/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/i.test(url)) {
        throw new BridgeError('仅允许本机 HTTP 后台地址');
    }
    try { return new URL(url).origin; }
    catch { throw new BridgeError('本机后台地址无效'); }
}

export async function readSourceMemories({ url, token, qq }) {
    const origin = consoleOrigin(url);
    async function get(path) {
        const signal = AbortSignal.timeout(5000);
        try {
            const response = await fetch(origin + path, {
                method: 'GET', headers: { authorization: 'Bearer ' + token }, redirect: 'manual', signal,
            });
            if (response.status !== 200) {
                await response.body?.cancel();
                throw new BridgeError(response.status === 401 ? '令牌错误（401）' : '后台 HTTP ' + response.status);
            }
            const rows = await response.json();
            if (!Array.isArray(rows)) throw new BridgeError('后台返回格式错误');
            return rows;
        } catch (error) {
            if (error instanceof BridgeError) throw error;
            if (signal.aborted) throw new BridgeError('QQ 后台请求超时');
            if (error instanceof SyntaxError) throw new BridgeError('后台返回格式错误');
            throw new BridgeError('QQ 服务未运行或连接失败');
        }
    }
    const { anonymizeUserId } = await loadCharacterCore();
    const instances = await get('/api/instances');
    const anonymized = 'onebot:' + anonymizeUserId(qq);
    const owner = instances.find(item => item.playerId === anonymized)
        ?? instances.find(item => item.playerId === 'onebot:' + qq);
    if (!owner) return { memories: [], reason: 'unbound' };
    const rows = await get('/api/instances/' + encodeURIComponent(owner.id) + '/memories?deleted=1&limit=2000');
    return { memories: rows.filter(row => row.kind === 'episodic' || row.kind === 'user')
        .sort((left, right) => left.createdAtWall.localeCompare(right.createdAtWall)) };
}

function deleteCopy(workspace, copy) {
    if (workspace.memory.get(copy.id)) return workspace.deleteMemory(copy.id, BRIDGE_ACTOR);
    // Core can evict a live entry from RAM while retaining its durable row. Restore
    // only that entry for the audited deletion, then return the cache to its prior state.
    const memory = workspace.memory;
    const saved = memory.toJSON();
    try {
        memory.fromJSON({ ...saved, [copy.kind]: [...saved[copy.kind], copy] });
        return workspace.deleteMemory(copy.id, BRIDGE_ACTOR);
    } finally {
        memory.fromJSON(saved);
    }
}

// existingMemories must include persisted tombstones, even after Core cache eviction.
export function syncMemories({ workspace, source, existingMemories, maxPerSync = MAX_PER_SYNC }) {
    const result = { imported: 0, deleted: 0, skipped: 0, rejected: 0, verdicts: {} };
    const copies = new Map(existingMemories.map(memory => [memory.sourceRef, memory]));
    for (const memory of source.memories) {
        const sourceRef = SOURCE_REF_PREFIX + memory.id;
        const copy = copies.get(sourceRef);
        if (memory.deletedAtSim !== null && copy?.deletedAtSim === null) {
            if (deleteCopy(workspace, copy)) result.deleted++;
            else result.skipped++;
            continue;
        }
        if (copy || memory.deletedAtSim !== null || result.imported >= maxPerSync) {
            result.skipped++;
            continue;
        }
        const tags = memory.tags.filter(tag => tag !== 'from:qq').slice(0, 11);
        const written = workspace.writeMemory({
            kind: memory.kind,
            title: ('（QQ）' + memory.title).slice(0, 80).replace(/[\uD800-\uDBFF]$/u, ''),
            content: memory.content,
            origin: 'import',
            status: memory.status,
            trust: memory.trust,
            confirmed: memory.confirmed,
            salience: memory.salience * 0.8,
            tags: [...tags, 'from:qq'],
        }, BRIDGE_ACTOR, sourceRef);
        if (written.written) {
            result.imported++;
        } else {
            result.rejected++;
            result.verdicts[written.verdict] = (result.verdicts[written.verdict] ?? 0) + 1;
        }
    }
    return result;
}

async function readTokenFile(path) {
    if (!isAbsolute(path)) throw new BridgeError('令牌文件必须使用绝对路径');
    const contents = await readFile(path, 'utf8').catch(() => {
        throw new BridgeError('无法读取令牌文件');
    });
    const token = contents.trim();
    if (!token) throw new BridgeError('令牌文件为空');
    return token;
}

export async function startMemoryBridge({ runtime, subject, selfUrls = [], env = process.env, log = console.log }) {
    const url = env.JINGJING_MEMORY_BRIDGE_URL?.trim() || DEFAULT_URL;
    const token = env.JINGJING_MEMORY_BRIDGE_TOKEN?.trim();
    const tokenFile = env.JINGJING_MEMORY_BRIDGE_TOKEN_FILE?.trim();
    const qq = env.JINGJING_MEMORY_BRIDGE_QQ;
    const noop = () => {};
    if ((!token && !tokenFile) || !qq || runtime.db.filePath === ':memory:') return noop;
    try {
        const port = new URL(consoleOrigin(url)).port;
        if (selfUrls.some(self => new URL(self).port === port)) throw new BridgeError('不能指向桌宠自身端口');
    } catch (error) {
        log('QQ 记忆桥未启用：' + (error instanceof BridgeError ? error.message : '后台地址无效') + '。');
        return noop;
    }
    if (!/^\d+$/u.test(qq)) {
        log('QQ 记忆桥未启用：主人 QQ 号必须是纯数字。');
        return noop;
    }
    const minutes = Number(env.JINGJING_MEMORY_BRIDGE_INTERVAL_MIN?.trim() || 10);
    const intervalMs = minutes * 60_000;
    if (!Number.isFinite(intervalMs) || intervalMs < 0 || intervalMs > 2_147_483_647) {
        log('QQ 记忆桥未启用：同步间隔超出定时器范围。');
        return noop;
    }

    let timer, pending;
    let stopped = false;
    async function run() {
        try {
            const sourceToken = token || await readTokenFile(tokenFile);
            const source = await readSourceMemories({ url, token: sourceToken, qq });
            let counts = { imported: 0, deleted: 0, skipped: 0, rejected: 0 };
            if (source.memories.length) {
                const { instance } = runtime.identityService.resolveOrCreate(subject.platform, subject.platformUserId);
                const manager = runtime.runtimeManager;
                counts = await manager.withLock(instance.id, () => {
                    if (stopped) return counts;
                    const { workspace } = manager.get(instance.id);
                    const existingMemories = runtime.persistence.listMemories(instance.id, { includeDeleted: true });
                    return syncMemories({ workspace, existingMemories, source });
                });
            }
            const { imported, deleted, skipped, rejected, verdicts = {} } = counts;
            const reasons = Object.entries(verdicts).map(([verdict, total]) => verdict + '=' + total);
            if (source.reason === 'unbound') reasons.push('未找到主人 QQ 绑定');
            const note = reasons.length ? '（' + reasons.join('、') + '）' : '';
            log(`QQ 记忆桥：导入 ${imported}、删除 ${deleted}、跳过 ${skipped}、拒绝 ${rejected}${note}。`);
        } catch (error) {
            log('QQ 记忆桥同步失败：' + (error instanceof BridgeError ? error.message : '处理记忆失败') + '。');
        }
    }

    await run();
    if (!stopped && intervalMs > 0) {
        timer = setInterval(() => {
            pending ??= run().finally(() => { pending = undefined; });
        }, intervalMs);
        timer.unref();
    }
    return async () => {
        stopped = true;
        clearInterval(timer);
        await pending;
    };
}
