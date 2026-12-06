import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '../launcher/catalog.mjs';
import { createModStore, reasonOf } from '../launcher/mod-store.mjs';
import { loadPluginCore } from '../launcher/character-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

function teaHouse(version = '1.0.0', id = 'demo.tea-house') {
    const manifest = { pluginFormat: 1, pluginApi: 1, id, version, kind: 'content', name: '街角茶馆', summary: '示例世界',
        authors: [{ name: '测试作者' }], license: 'MIT', provides: { worlds: ['tea-house'] } };
    const world = { worldFormat: 2, id: 'tea-house', kind: 'desktop', name: '街角茶馆', summary: '下雨天的茶馆', characters: ['*'], requires: ['overlay-window'] };
    return {
        'cl-plugin.json': JSON.stringify(manifest),
        'README.md': '# 茶馆\n',
        'worlds/tea-house/world.json': JSON.stringify(world),
    };
}

const asUpload = (files, prefix = 'tea-house/') => ({
    files: Object.entries(files).map(([path, text]) => ({ path: prefix + path, data: Buffer.from(text).toString('base64') })),
});

async function setup(t, active = null) {
    const home = await mkdtemp(join(tmpdir(), 'launcher-mods-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const state = { active };
    const store = createModStore({ root: ROOT, home, activeSession: async () => state.active });
    return { home, store, state };
}

const worldIds = async home => (await loadCatalog(ROOT, home)).worlds.map(world => world.id);

test('official mods are listed as locked and cannot be switched off', async t => {
    const { store } = await setup(t);
    const { mods, problems } = await store.list();
    assert.deepEqual(problems, []);
    assert.deepEqual(mods.map(mod => mod.id).sort(), ['cl.desktop-chat', 'cl.jingjing']);
    assert.ok(mods.every(mod => mod.origin === 'official' && mod.locked && mod.enabled));
    assert.deepEqual(mods.find(mod => mod.id === 'cl.jingjing').characters.map(c => c.id), ['jingjing']);
    await assert.rejects(store.setEnabled('cl.jingjing', false), /不能停用/);
});

test('a dropped folder is previewed, installed, switched off and updated', async t => {
    const { home, store } = await setup(t);
    const preview = await store.stage(asUpload(teaHouse()));
    assert.equal(preview.ok, true);
    assert.equal(preview.change, 'new');
    assert.deepEqual(preview.worlds, [{ id: 'tea-house', name: '街角茶馆' }]);
    assert.ok(preview.stageId);
    assert.equal(existsSync(join(home, 'plugins', 'demo.tea-house')), false, 'preview must not install');

    const installed = await store.install(preview.stageId);
    assert.equal(installed.ok, true);
    assert.ok((await worldIds(home)).includes('tea-house'));
    await assert.rejects(store.install(preview.stageId), /过期/);
    assert.deepEqual(await readdir(join(home, 'launcher', 'mod-staging')), []);

    const off = await store.setEnabled('demo.tea-house', false);
    assert.equal(off.ok, true);
    assert.ok(!(await worldIds(home)).includes('tea-house'));
    assert.deepEqual(JSON.parse(await readFile(join(home, 'launcher', 'mods.json'), 'utf8')), { disabled: ['demo.tea-house'] });

    const update = await store.stage(asUpload(teaHouse('1.1.0')));
    assert.equal(update.change, 'upgrade');
    assert.equal(update.from, '1.0.0');
    assert.match((await store.install(update.stageId)).message, /更新到 1\.1\.0/);
    const mod = (await store.list()).mods.find(item => item.id === 'demo.tea-house');
    assert.equal(mod.version, '1.1.0');
    assert.equal(mod.enabled, false, 'an update keeps the player\'s switch');

    const downgrade = await store.stage(asUpload(teaHouse('1.0.0')));
    assert.equal(downgrade.ok, false);
    assert.equal(downgrade.stageId, null);
    assert.ok(downgrade.issues.some(issue => issue.reason === '不能用旧版本覆盖新版本'));

    await store.setEnabled('demo.tea-house', true);
    assert.ok((await worldIds(home)).includes('tea-house'));
});

test('staging rejects unsafe paths, reserved IDs and folders without a manifest', async t => {
    const { home, store } = await setup(t);
    await assert.rejects(store.stage({ files: [{ path: '../escape.txt', data: '' }] }), /路径不合法/);
    await assert.rejects(store.stage({ files: [{ path: 'C:/abs.txt', data: '' }] }), /路径不合法/);
    await assert.rejects(store.stage(asUpload({ 'README.md': '# x\n' })), /cl-plugin\.json/);
    const reserved = await store.stage(asUpload(teaHouse('1.0.0', 'cl.fake')));
    assert.equal(reserved.ok, false);
    await assert.rejects(store.stage({ files: [] }), /没有收到/);
    await assert.rejects(store.stage({ zip: { data: Buffer.from('not a zip').toString('base64') } }), /\.zip/);
    assert.deepEqual(await readdir(join(home, 'launcher', 'mod-staging')), []);
});

test('a running mod cannot be switched off or uninstalled', async t => {
    const { store, state } = await setup(t);
    await store.install((await store.stage(asUpload(teaHouse()))).stageId);
    state.active = { characterId: 'jingjing', worldId: 'tea-house' };
    assert.equal((await store.list()).mods.find(mod => mod.id === 'demo.tea-house').inUse, true);
    await assert.rejects(store.setEnabled('demo.tea-house', false), /正在运行/);
    await assert.rejects(store.uninstall('demo.tea-house'), /正在运行/);
});

test('a folder copied straight into the mods folder is a problem until adopted', async t => {
    const { home, store } = await setup(t);
    const stray = join(home, 'plugins', 'stray');
    for (const [path, text] of Object.entries(teaHouse())) {
        await mkdir(dirname(join(stray, path)), { recursive: true });
        await writeFile(join(stray, path), text);
    }
    let listed = await store.list();
    assert.equal(listed.problems.length, 1);
    assert.equal(listed.problems[0].name, 'stray');
    assert.equal(listed.problems[0].installed, false);
    await assert.rejects(store.stage({ adopt: '..' }), /找不到/);
    const preview = await store.stage({ adopt: 'stray' });
    assert.equal(preview.ok, true);
    await store.install(preview.stageId);
    listed = await store.list();
    assert.deepEqual(listed.problems, []);
    assert.ok(listed.mods.some(mod => mod.id === 'demo.tea-house'));
    assert.equal(existsSync(stray), false);
    assert.equal((await readdir(join(home, 'archive', 'mods'))).filter(name => name.startsWith('stray-')).length, 1);
});

test('uninstall moves the mod to the backup folder and a reinstall brings it back', async t => {
    const core = await loadPluginCore();
    if (typeof core.uninstallPlugin !== 'function') return t.skip('Core without uninstallPlugin');
    const { home, store } = await setup(t);
    await store.install((await store.stage(asUpload(teaHouse()))).stageId);
    await store.setEnabled('demo.tea-house', false);
    const result = await store.uninstall('demo.tea-house');
    assert.equal(result.ok, true);
    assert.ok(!(await store.list()).mods.some(mod => mod.id === 'demo.tea-house'));
    assert.equal(existsSync(join(home, 'plugins', 'demo.tea-house')), false);
    assert.equal((await readdir(join(home, 'archive', 'mods'))).length, 1);
    assert.deepEqual(JSON.parse(await readFile(join(home, 'launcher', 'mods.json'), 'utf8')), { disabled: [] });
    await assert.rejects(store.uninstall('cl.jingjing'), /官方/);
    await store.install((await store.stage(asUpload(teaHouse()))).stageId);
    assert.ok((await worldIds(home)).includes('tea-house'));
});

test('a zip with a wrapping folder installs like the folder itself', { skip: process.platform !== 'win32' }, async t => {
    const { home, store } = await setup(t);
    const source = join(home, 'zip-src', 'tea-house');
    for (const [path, text] of Object.entries(teaHouse())) {
        await mkdir(dirname(join(source, path)), { recursive: true });
        await writeFile(join(source, path), text);
    }
    const archive = join(home, 'tea-house.zip');
    const made = spawnSync('powershell.exe', ['-NoProfile', '-Command', 'Compress-Archive -Path $env:SRC -DestinationPath $env:DST'],
        { env: { ...process.env, SRC: source, DST: archive }, windowsHide: true });
    assert.equal(made.status, 0, String(made.stderr));
    const preview = await store.stage({ zip: { name: 'tea-house.zip', data: (await readFile(archive)).toString('base64') } });
    assert.equal(preview.ok, true, JSON.stringify(preview.issues));
    await store.install(preview.stageId);
    assert.ok((await worldIds(home)).includes('tea-house'));
});

test('core issue messages become short player-facing reasons', () => {
    assert.equal(reasonOf('Digest differs from plugins.lock.json'), '文件在安装后被改动过');
    assert.equal(reasonOf('Plugin has no confirmed lock entry; user plugins cannot claim reserved cl.* IDs'), '直接放进了模组文件夹，没有经过安装确认');
    assert.equal(reasonOf('something new'), '包内容不符合模组格式');
});

test('disabled user mods are hidden from the catalog; official IDs in the list are ignored', async t => {
    const { home, store } = await setup(t);
    await store.install((await store.stage(asUpload(teaHouse()))).stageId);
    await mkdir(join(home, 'launcher'), { recursive: true });
    await writeFile(join(home, 'launcher', 'mods.json'), JSON.stringify({ disabled: ['cl.desktop-chat', 'demo.tea-house'] }));
    const ids = await worldIds(home);
    assert.ok(ids.includes('desktop'));
    assert.ok(!ids.includes('tea-house'));
    assert.ok((await loadCatalog(ROOT, home, { includeDisabled: true })).worlds.some(world => world.id === 'tea-house'));
});
