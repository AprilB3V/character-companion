import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPluginCore } from '../pet/launcher/character-core.mjs';

export async function bundledAllow(root, check = true) {
    const { inspectTree, digestFileList } = await loadPluginCore();
    const directory = join(root, 'plugins', 'bundled');
    const allow = Object.create(null);
    for (const id of (await readdir(directory)).sort()) {
        const tree = await inspectTree(join(directory, id));
        assert.deepEqual(tree.issues, [], id + ': invalid package tree');
        allow[id] = digestFileList(tree.files);
    }
    const path = join(root, 'plugins', 'bundled.allow.json');
    if (check) assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { ...allow }, 'Regenerate with node tools/plugins-allow.mjs');
    else await writeFile(path, JSON.stringify(allow, null, 4) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    await bundledAllow(resolve(dirname(fileURLToPath(import.meta.url)), '..'), process.argv.includes('--check'));
}
