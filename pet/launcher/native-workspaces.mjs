import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { writeState } from './session.mjs';

export async function nativeWorkspaces(file) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function browsers() {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
    const choices = [];
    for (const [id, name, relative, executable] of [
        ['edge', 'Microsoft Edge', 'Microsoft/Edge', 'msedge.exe'], ['chrome', 'Google Chrome', 'Google/Chrome', 'chrome.exe'],
    ]) {
        const program = roots.map(root => join(root, relative, 'Application', executable)).find(existsSync);
        if (!program || !process.env.LOCALAPPDATA) continue;
        const entries = await readdir(join(process.env.LOCALAPPDATA, relative, 'User Data'), { withFileTypes: true }).catch(() => []);
        for (const entry of entries.filter(e => e.isDirectory() && /^(Default|Profile [0-9]+)$/.test(e.name))) {
            choices.push({ id: id + '/' + entry.name, name: name + ' · ' + entry.name, program, args: ['--profile-directory=' + entry.name] });
        }
    }
    const firefox = roots.map(root => join(root, 'Mozilla Firefox', 'firefox.exe')).find(existsSync);
    if (firefox && process.env.APPDATA) {
        const ini = await readFile(join(process.env.APPDATA, 'Mozilla', 'Firefox', 'profiles.ini'), 'utf8').catch(() => '');
        for (const match of ini.matchAll(/^\[Profile\d+\][^[]*?^Name=([^\r\n]+)/gm)) {
            const name = match[1].trim();
            choices.push({ id: 'firefox/' + name, name: 'Firefox · ' + name, program: firefox, args: ['-P', name, '-new-tab'] });
        }
    }
    return choices;
}

export async function browserChoices() {
    return (await browsers()).map(({ id, name }) => ({ id, name }));
}

export async function openWorkspace(file, id) {
    const entry = (await nativeWorkspaces(file)).find(item => item.id === id);
    const browser = entry && (await browsers()).find(item => item.id === entry.browser);
    if (!browser) throw new Error('登记的浏览器配置不可用。请在原浏览器打开，或重新登记。');
    const child = spawn(browser.program, [...browser.args, entry.address], { stdio: 'ignore', windowsHide: false });
    await new Promise((done, fail) => { child.once('error', fail); child.once('spawn', done); });
    child.unref();
    return { ok: true, message: '已在登记的浏览器配置中打开。' };
}

export async function registerWorkspace(file, { name, address, browser = '' }) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) throw new Error('请填写 1 到 60 字的工作区名称。');
    let url;
    try { url = new URL(address); } catch { throw new Error('请填写 DSH 工作区的网页地址。'); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (!(url.protocol === 'https:' || (local && url.protocol === 'http:')) ||
        url.username || url.password || url.search || url.hash) {
        throw new Error('请使用登录后的工作区地址，去掉登录令牌、查询参数及片段。远程地址需要 HTTPS。');
    }
    if (browser && !(await browserChoices()).some(item => item.id === browser)) throw new Error('登记的浏览器配置不可用。');
    const entries = await nativeWorkspaces(file);
    const existing = entries.find(item => item.address === url.href);
    if (existing) Object.assign(existing, { name: name.trim(), browser });
    else entries.push({ id: randomUUID(), name: name.trim(), address: url.href, browser });
    await writeState(file, entries);
    return { ok: true };
}

export async function forgetWorkspace(file, id) {
    await writeState(file, (await nativeWorkspaces(file)).filter(item => item.id !== id));
    return { ok: true };
}
