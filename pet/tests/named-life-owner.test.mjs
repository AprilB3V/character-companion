import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { jingjingPackDirectory, loadCharacterCore } from '../launcher/character-core.mjs';
import { claimNamedLifeOwner, inspectNamedLifeOwner } from '../named-life-owner.mjs';
import { desktopOwnerSubject } from '../desktop-character.mjs';

const core = await loadCharacterCore();
const pack = core.loadCharacterPack(jingjingPackDirectory());

async function fixture(t) {
    const parent = await mkdtemp(join(tmpdir(), 'cl-owner-'));
    t.after(() => rm(parent, { recursive: true, force: true }));
    const binding = { characterId: 'jingjing', saveId: randomUUID() };
    const dir = join(parent, binding.saveId);
    await mkdir(dir);
    const dbPath = join(dir, 'characterlife.db');
    const inspect = () => inspectNamedLifeOwner(dir, binding, core, desktopOwnerSubject(binding.saveId));
    const open = (worldId = 'desktop') => core.assembleRuntime({ dbPath, worldId, template: pack.template, provider: new core.MockProvider() });
    const resolve = (runtime, saveId = binding.saveId) => {
        const account = 'desktop-player/' + saveId;
        const { instance } = runtime.identityService.resolveOrCreate('sillytavern', account);
        return { account, life: { instanceId: instance.id } };
    };
    function claim(guard, runtime) {
        return claimNamedLifeOwner(guard, runtime, () => resolve(runtime)).life.instanceId;
    }
    return { binding, dbPath, inspect, open, resolve, claim };
}

test('a missing or replaced enrolled database fails before a writable open, even if the replacement has the same instance id and account', async t => {
    const f = await fixture(t);
    const fresh = f.inspect();
    const original = f.open();
    const instanceId = f.claim(fresh, original);
    await original.close();
    const savedPath = f.dbPath + '.original';
    await rename(f.dbPath, savedPath);
    assert.throws(f.inspect, /存档缺失/);
    assert.equal(existsSync(f.dbPath), false);
    await writeFile(f.dbPath, '');
    assert.throws(f.inspect, /数据库为空/);
    const replacement = f.open();
    assert.equal(f.resolve(replacement).life.instanceId, instanceId);
    await replacement.close();
    assert.throws(f.inspect, /原库不符/);
    await rm(f.dbPath);
    await rename(savedPath, f.dbPath);
    const recovered = f.inspect();
    assert.equal(recovered.enrolled, true);
    const runtime = f.open();
    try { assert.equal(f.claim(recovered, runtime), instanceId); } finally { await runtime.close(); }
    await rm(fresh.registry);
    assert.throws(f.inspect, /恢复对应的人生登记/);
});

test('adoption retains a legacy owner and refuses empty, wrongly bound, multi-subject and wrong-world saves before migration', async t => {
    for (const previous of ['empty', 'other', 'multi', 'extraBinding', 'wrongWorld', 'owned']) {
        const f = await fixture(t);
        const old = f.open(previous === 'wrongWorld' ? 'foreign' : 'desktop');
        const owner = previous === 'empty' ? null : f.resolve(old, previous === 'other' ? randomUUID() : f.binding.saveId);
        if (previous === 'multi') f.resolve(old, randomUUID());
        if (previous === 'extraBinding') {
            old.platformStore.bind({ platform: 'other', platformUserId: 'guest', instanceId: owner.life.instanceId,
                source: 'admin', nowIso: new Date().toISOString() });
        }
        await old.close();
        if (previous !== 'owned') {
            const original = await readFile(f.dbPath);
            assert.throws(f.inspect, /原实例/);
            assert.deepEqual(await readFile(f.dbPath), original);
            continue;
        }
        const guard = f.inspect();
        assert.equal(guard.fresh, false);
        const runtime = f.open();
        try {
            assert.equal(f.claim(guard, runtime), owner.life.instanceId);
        } finally { await runtime.close(); }
    }
});

test('a v1 registry and marker written before the public API preserve their owner nonce and instance', async t => {
    const f = await fixture(t);
    const { registry } = f.inspect();
    const old = f.open();
    const nonce = randomUUID();
    const { life: { instanceId } } = f.resolve(old);
    // Write the historical v1 persistence format directly to keep this fixture independent of the new API.
    old.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('companion.named-life.owner.v1', nonce);
    await old.close();
    const registration = JSON.stringify({ status: 'ready', saveId: f.binding.saveId, instanceId, nonce });
    await writeFile(registry, registration);
    const guard = f.inspect();
    assert.equal(guard.enrolled, true);
    const runtime = f.open();
    try {
        const owner = claimNamedLifeOwner(guard, runtime, () => f.resolve(runtime));
        assert.equal(owner.nonce, nonce);
        assert.equal(owner.life.instanceId, instanceId);
        assert.equal(await readFile(registry, 'utf8'), registration);
    } finally { await runtime.close(); }
});

test('a pending registration finishes only after a matching SQLite commit', async t => {
    const f = await fixture(t);
    const guard = f.inspect();
    const runtime = f.open();
    const instanceId = f.claim(guard, runtime);
    await runtime.close();
    const record = JSON.parse(await readFile(guard.registry, 'utf8'));
    // A crash after SQLite commit but before the final registry rename.
    await writeFile(guard.registry, JSON.stringify({ ...record, status: 'pending' }));
    const retry = f.inspect();
    const next = f.open();
    try { assert.equal(f.claim(retry, next), instanceId); } finally { await next.close(); }
    assert.equal(JSON.parse(await readFile(guard.registry, 'utf8')).status, 'ready');

    const other = await fixture(t);
    const incomplete = other.inspect();
    const interrupted = other.open();
    interrupted.db.exec("CREATE TEMP TRIGGER stop_claim BEFORE INSERT ON main.meta BEGIN SELECT RAISE(ABORT, 'commit interrupted'); END");
    try {
        assert.throws(() => other.claim(incomplete, interrupted), /commit interrupted/);
        assert.deepEqual(interrupted.persistence.listInstances(), []);
    } finally { await interrupted.close(); }
    assert.equal(JSON.parse(await readFile(incomplete.registry, 'utf8')).status, 'pending');
    assert.throws(other.inspect, /首次登记未完成/);
});
