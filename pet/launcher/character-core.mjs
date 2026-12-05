import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Source checkouts and compiled portable releases both use the cohost's public dependency.
const cohostRequire = createRequire(new URL('../../vendor/CharacterLife-VideoCohost/package.json', import.meta.url));

export function jingjingPackDirectory() {
    return fileURLToPath(new URL('../../plugins/bundled/cl.jingjing/characters/jingjing', import.meta.url));
}

export function loadOwnerConsole() {
    return import(pathToFileURL(cohostRequire.resolve('characterlife/console')).href);
}

export async function loadCharacterCore() {
    const core = await import(pathToFileURL(cohostRequire.resolve('characterlife')).href);
    if (typeof core.saveCharacterPack !== 'function' || typeof core.upgradeInstancesToTemplate !== 'function') {
        throw new Error('当前内核缺少角色工作室，请更新到带角色库的版本。');
    }
    return core;
}

export function loadPluginCore() {
    return import(pathToFileURL(cohostRequire.resolve('characterlife/plugins')).href);
}
