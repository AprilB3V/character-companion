import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { desktopOwnerSubject, desktopSavePreparation } from '../desktop-character.mjs';
import { jingjingPackDirectory, loadCharacterCore } from '../launcher/character-core.mjs';

const core = await loadCharacterCore();
const base = core.loadCharacterPack(jingjingPackDirectory()).manifest;
const pack = (version, id = 'fog') => core.templateFromManifest({ ...base, id, templateId: id, version });

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'cl-generic-owner-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    async function slot() {
        const binding = { saveId: randomUUID(), characterId: 'fog' };
        const parent = join(directory, binding.saveId);
        await mkdir(parent);
        return { binding, path: join(parent, 'characterlife.db') };
    }
    return { a: await slot(), b: await slot() };
}

function config(slot, template) {
    return { template, dbPath: slot.path, worldId: 'desktop', provider: new core.MockProvider(), modelSettingsPath: null };
}

function open(slot, template) {
    return core.assembleRuntime({ ...config(slot, template), ...desktopSavePreparation(core, slot.path, template, slot.binding) });
}

function createLegacyOwner(runtime, slot) {
    const subject = desktopOwnerSubject(slot.binding.saveId);
    return runtime.identityService.resolveOrCreate(subject.platform, subject.platformUserId).instance;
}

test('generic named lives retain their owners across an upgrade from the old desktop and a fresh start', async t => {
    const { a, b } = await fixture(t);
    const first = core.assembleRuntime(config(a, pack(1)));
    const original = createLegacyOwner(first, a);
    await first.close();
    const fresh = open(b, pack(1));
    const [second] = fresh.persistence.listInstances();
    await fresh.close();
    assert.equal(original.id, second.id);
    assert.notEqual(original.playerId, second.playerId);
    for (const [slot, prior] of [[a, original], [b, second]]) {
        const upgraded = open(slot, pack(2));
        try {
            const [instance] = upgraded.persistence.listInstances();
            assert.equal(instance.id, prior.id);
            assert.equal(instance.playerId, prior.playerId);
            assert.equal(instance.worldId, prior.worldId);
            assert.equal(instance.templateVersion, 2);
            assert.equal(instance.templateHash, pack(2).contentHash);
        } finally { await upgraded.close(); }
        const resumed = open(slot, pack(2));
        assert.equal(resumed.persistence.listInstances().length, 1);
        await resumed.close();
    }
});

test('unconfirmed generic saves refuse migration and leave the old owner and revision intact', async t => {
    for (const problem of ['otherOwner', 'wrongWorld', 'multipleOwners', 'noOwner', 'registered', 'foreignPack']) {
        const { a, b } = await fixture(t);
        const oldTemplate = pack(1, problem === 'foreignPack' ? 'other' : 'fog');
        const runtime = core.assembleRuntime({ ...config(a, oldTemplate), worldId: problem === 'wrongWorld' ? 'other' : 'desktop' });
        if (problem !== 'noOwner') createLegacyOwner(runtime, problem === 'otherOwner' ? b : a);
        if (problem === 'multipleOwners') createLegacyOwner(runtime, b);
        if (problem === 'registered') core.registerSaveOwner(runtime.db, desktopOwnerSubject(a.binding.saveId).namespace, randomUUID());
        const previous = runtime.persistence.listInstances();
        await runtime.close();
        const before = await readFile(a.path);
        assert.throws(() => open(a, pack(2)), /原实例|incompatible/, problem);
        assert.deepEqual(await readFile(a.path), before, problem);
        const inspect = core.assembleRuntime({ ...config(a, oldTemplate), worldId: problem === 'wrongWorld' ? 'other' : 'desktop' });
        try {
            assert.deepEqual(inspect.persistence.listInstances(), previous, problem);
            assert.equal(inspect.persistence.getTemplate('fog', 2), null, problem);
        } finally { await inspect.close(); }
    }
});

test('a failing preparation rolls back its writes and releases the lifetime writer lock', async t => {
    const { a } = await fixture(t);
    const first = open(a, pack(1));
    await first.close();
    assert.throws(() => core.assembleRuntime({
        ...config(a, pack(2)),
        prepareDatabase(database) {
            new core.CharacterPersistence(database).putTemplate(pack(2));
            throw new Error('fixture refused preparation');
        },
    }), /fixture refused preparation/);
    const resumed = open(a, pack(1));
    try {
        assert.equal(resumed.persistence.getTemplate('fog', 2), null);
        assert.equal(resumed.persistence.listInstances()[0].templateVersion, 1);
    } finally { await resumed.close(); }
});
