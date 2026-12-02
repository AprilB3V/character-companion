import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { loadCharacterCore } from '../launcher/character-core.mjs';
import { createCharacterLibrary } from '../launcher/character-library.mjs';
import { makeTuning } from '../launcher/personality-points.mjs';
import { createSave, listSaves, loadSave } from '../launcher/instance-saves.mjs';

const execute = promisify(execFile);

function setup(t, getProvider) {
    const temp = mkdtempSync(join(tmpdir(), 'cc-character-test-'));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const directory = join(temp, 'characters');
    return { directory, library: createCharacterLibrary({ directory, getProvider }) };
}

function hasStatus(status) {
    return error => error.status === status && /[\u3400-\u9fff]/.test(error.message);
}

function cardPng(card) {
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    const encoded = Buffer.from(JSON.stringify(card)).toString('base64');
    const data = Buffer.concat([Buffer.from('chara'), Buffer.from([0]), Buffer.from(encoded)]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const chunk = Buffer.concat([Buffer.from('tEXt'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(chunk));
    return Buffer.concat([image.subarray(0, -12), length, chunk, crc, image.subarray(-12)]);
}

test('new packs, editor points and independent display metadata survive a library restart', async t => {
    const { directory, library } = setup(t);
    assert.deepEqual(await library.list(), { characters: [], problems: [] });
    const first = await library.draft({ kind: 'blank', name: 'Mara' });
    const second = await library.draft({ kind: 'blank', name: 'Mara' });
    assert.notEqual(first.manifest.id, second.manifest.id);
    assert.equal(existsSync(directory), false);
    first.manifest.profile.speechStyle = '手写的短句。';
    const tuning = { ...makeTuning('scholar'), points: [0, 12, 0, 0], bandWeights: [0, 0, 0] };
    const saved = await library.save({ manifest: first.manifest, create: true, tuning });
    assert.equal(saved.manifest.version, 1);
    const again = createCharacterLibrary({ directory });
    const opened = await again.open({ id: saved.id });
    assert.equal(opened.revision, saved.revision);
    assert.deepEqual(opened.tuning, tuning);
    assert.equal(opened.portrait, null);
    assert.equal(opened.manifest.profile.speechStyle, '手写的短句。');
    const dir = join(directory, saved.id);
    assert.deepEqual(readdirSync(dir), ['character.json']);
    assert.deepEqual((await again.list()).characters, [{
        id: 'mara', name: 'Mara', tagline: first.manifest.summary, kernelCharacterId: 'char_mara', version: 1,
        packDir: dir, portraitPath: null, available: true, editable: true, memoryScope: 'instance',
    }]);
    assert.ok(!Object.hasOwn(JSON.parse(readFileSync(join(dir, 'character.json'), 'utf8')), 'tuning'));
    await assert.rejects(again.save({ manifest: first.manifest, create: true }), hasStatus(409));
});

test('independent lives for the same seed can be reopened without an editor or launcher state', async t => {
    const { directory } = setup(t);
    const tuning = makeTuning('scholar');
    const [a, b] = await Promise.all([createSave(directory, 'mist', 'A', tuning), createSave(directory, 'mist', 'B', tuning)]);
    assert.notEqual(a.id, b.id);
    const life = await loadSave(directory, 'mist', a.id);
    assert.equal(life.dir, join(directory, 'data', 'characters', 'mist', 'instances', a.id));
    assert.deepEqual(life.save.seed, { preset: 'scholar', points: [2, 7, 2, 1] });
    assert.deepEqual((await listSaves(directory, 'mist')).saves.map(s => s.id), [a.id, b.id]);
    assert.deepEqual((await listSaves(directory, 'other')).saves, []);
    assert.equal((await loadSave(directory, 'mist', null)).save, null);
    await assert.rejects(loadSave(directory, 'other', a.id), hasStatus(422));
    await assert.rejects(loadSave(directory, 'mist', '../another-folder'), hasStatus(422));
    writeFileSync(join(life.dir, 'instance.json'), 'invalid');
    const remaining = await listSaves(directory, 'mist');
    assert.deepEqual(remaining.saves.map(s => s.id), [b.id]);
    assert.equal(remaining.problems.length, 1);
});

test('revision detects concurrent text, metadata and tuning edits while only persona edits bump version', async t => {
    const { directory, library } = setup(t);
    const manifest = (await library.draft({ kind: 'blank', name: 'Aster' })).manifest;
    const saved = await library.save({ manifest, create: true });
    const second = createCharacterLibrary({ directory });
    const competing = await Promise.allSettled([
        library.save({ manifest: { ...manifest, summary: '第一版介绍' }, create: false, revision: saved.revision }),
        second.save({ manifest: { ...manifest, summary: '另一版介绍' }, create: false, revision: saved.revision }),
    ]);
    assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(competing.find(result => result.status === 'rejected').reason.status, 409);
    let opened = await second.open({ id: saved.id });
    assert.equal(opened.manifest.version, 1);
    const tuned = await second.save({ manifest: opened.manifest, create: false, revision: opened.revision, tuning: makeTuning('traveler') });
    assert.equal(tuned.manifest.version, 1);
    assert.notEqual(tuned.revision, opened.revision);
    await assert.rejects(library.save({ manifest: opened.manifest, revision: opened.revision, create: false }), hasStatus(409));
    opened = await library.open({ id: saved.id });
    opened.manifest.profile.speechStyle = '每句话都带一个能看见的例子。';
    const edited = await library.save({ manifest: opened.manifest, create: false, revision: opened.revision });
    assert.equal(edited.manifest.version, 2);
    assert.deepEqual(edited.tuning, tuned.tuning);
    const unchanged = await second.save({ manifest: edited.manifest, create: false, revision: edited.revision });
    assert.equal(unchanged.manifest.version, 2);
    assert.equal(unchanged.revision, edited.revision);
});

test('separate launcher processes cannot overwrite one another with the same open revision', async t => {
    const { directory, library } = setup(t);
    const manifest = (await library.draft({ kind: 'blank', name: 'Aster' })).manifest;
    const { revision } = await library.save({ manifest, create: true });
    const source = `
        const { createCharacterLibrary } = await import(process.argv[1]);
        const library = createCharacterLibrary({ directory: process.argv[2] });
        try {
            await library.save(JSON.parse(process.argv[3]));
            console.log('saved');
        } catch (error) {
            console.log(error.status);
        }
    `;
    const moduleUrl = new URL('../launcher/character-library.mjs', import.meta.url).href;
    const workers = ['甲的简介', '乙的简介'].map(async summary => {
        const body = JSON.stringify({ manifest: { ...manifest, summary }, create: false, revision });
        const { stdout } = await execute(process.execPath, ['--input-type=module', '-e', source, moduleUrl, directory, body], { windowsHide: true });
        return stdout.trim();
    });
    assert.deepEqual((await Promise.all(workers)).sort(), ['409', 'saved']);
    assert.equal((await library.open({ id: manifest.id })).manifest.version, 1);
});

test('Studio and older packs keep their explicit template, unrelated files and identity', async t => {
    const { directory, library } = setup(t);
    const core = await loadCharacterCore();
    const { manifest } = core.blankPack('Aster', 'en');
    manifest.templateId = 'legacy_Aster';
    manifest.knowledge = ['notes/local.md'];
    const legacy = core.saveCharacterPack(directory, manifest, { 'notes/local.md': Buffer.from('preserve fixture') });
    writeFileSync(join(legacy.dir, 'README.md'), 'original');
    const opened = await library.open({ id: manifest.id });
    assert.equal(opened.tuning, undefined);
    assert.equal((await library.list()).characters[0].kernelCharacterId, 'legacy_Aster');
    const renamed = structuredClone(opened.manifest);
    renamed.name = renamed.profile.name = '星星';
    const result = await library.save({ manifest: renamed, create: false, revision: opened.revision });
    assert.equal(result.id, 'aster');
    assert.equal(result.manifest.version, 2);
    assert.equal(readFileSync(join(legacy.dir, 'notes/local.md'), 'utf8'), 'preserve fixture');
    assert.equal(readFileSync(join(legacy.dir, 'README.md'), 'utf8'), 'original');
    await assert.rejects(library.save({
        manifest: { ...result.manifest, templateId: 'new_id' }, create: false, revision: result.revision,
    }), hasStatus(409));
    await assert.rejects(library.save({ manifest: { ...result.manifest, id: 'elsewhere' }, create: false, revision: result.revision }), hasStatus(404));
});

test('a Studio template override reserves its identity when a new display name maps to the same template', async t => {
    const { directory, library } = setup(t);
    const core = await loadCharacterCore();
    const early = await library.draft({ kind: 'blank', name: 'Iris' });
    assert.equal(early.manifest.id, 'iris');
    assert.ok(early.pendingId);
    const legacy = core.blankPack('Original', 'en').manifest;
    legacy.templateId = 'char_iris';
    core.saveCharacterPack(directory, legacy);
    const next = await library.draft({ kind: 'blank', name: 'Iris' });
    assert.notEqual(next.manifest.id, 'iris');
    await assert.rejects(library.save({ manifest: { ...next.manifest, id: 'iris' }, create: true }), hasStatus(409));
    const saved = await library.save({ manifest: next.manifest, create: true });
    await assert.rejects(library.save({ manifest: next.manifest, create: true, pendingId: next.pendingId }), hasStatus(409));
    const shifted = await library.save({ manifest: early.manifest, create: true, pendingId: early.pendingId });
    assert.notEqual(shifted.id, early.manifest.id);
    assert.notEqual(shifted.id, saved.id);
    const catalog = await library.list();
    assert.deepEqual(catalog.problems, []);
    assert.notEqual(catalog.characters.find(character => character.id === saved.id).kernelCharacterId, legacy.templateId);
    assert.equal(new Set(catalog.characters.map(character => character.kernelCharacterId)).size, 3);
});

test('same-name PNG drafts in independent launcher libraries keep their own edits, points, portrait and notes', async t => {
    const { directory, library } = setup(t);
    const clients = [library, createCharacterLibrary({ directory })];
    const imports = ['甲', '乙'].map(label => cardPng({ name: 'Iris', first_mes: label + '的原始问候' }));
    const drafts = await Promise.all(clients.map((client, index) => client.draft({
        kind: 'import', cardBase64: imports[index].toString('base64'),
    })));
    assert.equal(drafts[0].manifest.id, drafts[1].manifest.id);
    const requests = drafts.map((draft, index) => {
        draft.manifest.profile.speechStyle = index ? '慢慢说完手写长句。' : '只说手写短句。';
        return { manifest: draft.manifest, pendingId: draft.pendingId, create: true, tuning: makeTuning(index ? 'scholar' : 'traveler') };
    });
    const results = await Promise.all(clients.map((client, index) => client.save(requests[index])));
    assert.deepEqual(results.map(result => result.id).sort(), ['iris', 'iris-2']);
    for (const [index, result] of results.entries()) {
        const opened = await library.open({ id: result.id });
        assert.deepEqual(result.manifest, { ...requests[index].manifest, id: result.id });
        assert.equal(opened.manifest.profile.speechStyle, requests[index].manifest.profile.speechStyle);
        assert.deepEqual(opened.tuning, requests[index].tuning);
        assert.equal(opened.portrait, 'data:image/png;base64,' + imports[index].toString('base64'));
        assert.ok(readFileSync(join(directory, result.id, 'knowledge/card.md'), 'utf8').includes((index ? '乙' : '甲') + '的原始问候'));
        await assert.rejects(clients[index].save(requests[index]), hasStatus(409));
        await assert.rejects(clients[index].save({ manifest: result.manifest, create: true }), hasStatus(409));
    }
    assert.equal((await library.list()).characters.length, 2);
});

test('a failed PNG save leaves no published pack and the original attachment can be retried', async t => {
    const { directory, library } = setup(t);
    const png = cardPng({ name: 'Iris', personality: 'patient', first_mes: 'private greeting for fixture', creator_notes: 'private author note' });
    const draft = await library.draft({ kind: 'import', cardBase64: png.toString('base64') });
    assert.doesNotMatch(draft.manifest.summary, /private author note/);
    assert.ok(draft.pendingId);
    assert.equal(draft.portrait, 'data:image/png;base64,' + png.toString('base64'));
    const broken = { ...draft.manifest, knowledge: ['knowledge/missing.md'] };
    await assert.rejects(library.save({ manifest: broken, create: true, pendingId: draft.pendingId }), hasStatus(422));
    assert.equal(existsSync(join(directory, draft.manifest.id)), false);
    assert.deepEqual(await library.list(), { characters: [], problems: [] });
    const saved = await library.save({ manifest: draft.manifest, create: true, pendingId: draft.pendingId });
    const opened = await createCharacterLibrary({ directory }).open({ id: saved.id });
    const dir = join(directory, saved.id);
    assert.deepEqual(readFileSync(join(dir, 'portrait.png')), png);
    assert.match(readFileSync(join(dir, 'knowledge/card.md'), 'utf8'), /private greeting for fixture/);
    assert.match(readFileSync(join(dir, 'knowledge/card.md'), 'utf8'), /private author note/);
    assert.equal(opened.portrait, draft.portrait);
    assert.equal((await library.list()).characters[0].portraitPath, join(dir, 'portrait.png'));
    const invalidEdit = { ...opened.manifest, assets: { portrait: 'absent.png' } };
    await assert.rejects(library.save({ manifest: invalidEdit, revision: opened.revision, create: false, tuning: makeTuning('adventurer') }), hasStatus(422));
    assert.deepEqual(await library.open({ id: saved.id }), opened);
    await assert.rejects(library.save({ manifest: draft.manifest, create: true, pendingId: draft.pendingId }), hasStatus(409));
});

test('JSON cards retain their supplementary notes and public drafts stay independent from the model', async t => {
    let requests = 0;
    const { directory, library } = setup(t, async () => ({
        complete: async request => {
            requests++;
            assert.equal(request.meta.scene, 'character-draft');
            return { text: JSON.stringify({ name: '林风', occupation: '钟表师', speechStyle: '像拨钟摆一样一字一句。' }) };
        },
    }));
    const json = Buffer.from(JSON.stringify({ name: '小雨', description: '在港口的花店工作。', first_mes: '欢迎来到花店。' })).toString('base64');
    const card = await library.draft({ kind: 'import', cardBase64: json });
    assert.equal(card.portrait, null);
    assert.ok(card.manifest.knowledge.includes('knowledge/card.md'));
    assert.equal(requests, 0);
    await library.save({ manifest: card.manifest, create: true, pendingId: card.pendingId });
    const generated = await library.draft({ kind: 'description', description: '一位擅长修理老钟表、总会提前到约定地点的工匠。' });
    assert.equal(requests, 1);
    assert.equal(generated.manifest.name, '林风');
    assert.equal(generated.manifest.profile.occupation, '钟表师');
    assert.equal(existsSync(join(directory, generated.manifest.id)), false);
    await assert.rejects(library.draft({ kind: 'description', description: '太短' }), hasStatus(422));
    await assert.rejects(createCharacterLibrary({ directory }).draft({ kind: 'description', description: '一位喜欢在渡口旁边写生的画师。' }), hasStatus(503));
    const emptyModel = createCharacterLibrary({ directory, getProvider: () => ({ complete: async () => ({ text: '{}' }) }) });
    await assert.rejects(emptyModel.draft({ kind: 'description', description: '一位喜欢在渡口旁边写生的画师。' }), hasStatus(502));
    await assert.rejects(library.draft({ kind: 'import', cardBase64: '@' }), hasStatus(422));
    await assert.rejects(library.draft(null), hasStatus(422));
});

test('reserved identities and invalid folders stay out of the catalog and saves validate before publication', async t => {
    const { directory, library } = setup(t);
    const { manifest } = await library.draft({ kind: 'blank', name: 'jingjing' });
    assert.notEqual(manifest.id, 'jingjing');
    await assert.rejects(library.save({ manifest: { ...manifest, id: 'jingjing' }, create: true }), hasStatus(409));
    await assert.rejects(library.save({ manifest: { ...manifest, templateId: 'jingjing' }, create: true }), hasStatus(409));
    await assert.rejects(library.open({ id: '../character' }), hasStatus(422));
    await assert.rejects(library.save({ manifest: { ...manifest, summary: 42 }, create: true }), hasStatus(422));
    await assert.rejects(library.save({ manifest, create: true, tuning: { ...makeTuning(), points: [20, 0, 0, 0] } }), hasStatus(422));
    mkdirSync(join(directory, 'mismatch'), { recursive: true });
    writeFileSync(join(directory, 'mismatch', 'character.json'), JSON.stringify(manifest));
    mkdirSync(join(directory, 'display'));
    writeFileSync(join(directory, 'display', 'character.json'), JSON.stringify({ schema: 1, id: 'display', name: '展示清单' }));
    const catalog = await library.list();
    assert.deepEqual(catalog.characters, []);
    assert.equal(catalog.problems.length, 2);
    assert.ok(catalog.problems.every(problem => typeof problem.file === 'string' && problem.errors.length));
});
