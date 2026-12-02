import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diagnose, normalizeModelInput, parseEnv, renderEnv, statusFromText, validateModelInput, maskSecret, TOKEN_KEY } from '../config-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = join(HERE, '..', 'config-app.mjs');
const FAKE_KEY = 'test-key-0123456789abcdef';
const CL_AUTH = 'test-cl-auth-1234';
// Build env lines without literal NAME=value pairs so the repository secret scan stays clean.
const envLine = (name, value, prefix = '') => prefix + [name, value].join('=');

test('commented model lines are detected and recovered', () => {
    const text = [envLine(TOKEN_KEY, CL_AUTH), envLine('DEEPSEEK_API_KEY', FAKE_KEY, '# '),
        envLine('DEEPSEEK_BASE_URL', 'https://api.deepseek.com', '#'), envLine('DEEPSEEK_MODEL', 'deepseek-flash', '# '), ''].join('\n');
    assert.equal(statusFromText(text).ready, false);
    const result = diagnose({ exists: true, text });
    assert.deepEqual(result.fromComment, ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_MODEL']);
    assert.equal(result.values.DEEPSEEK_API_KEY, FAKE_KEY);
    assert.ok(result.problems.some(problem => problem.code === 'commented'));
    const fixed = renderEnv(text, normalizeModelInput({ apiKey: result.values.DEEPSEEK_API_KEY, baseUrl: result.values.DEEPSEEK_BASE_URL, model: result.values.DEEPSEEK_MODEL }));
    assert.equal(statusFromText(fixed).ready, true);
    assert.ok(!/^#\s*DEEPSEEK/m.test(fixed));
    assert.equal(parseEnv(fixed).active[TOKEN_KEY], CL_AUTH);
});

test('deleted lines, missing token and BOM are reported and repaired', () => {
    const text = '﻿# my note\nCHARACTERLIFE_THINK_MODEL=x\n';
    const codes = diagnose({ exists: true, text }).problems.map(problem => problem.code);
    assert.deepEqual(codes.sort(), ['bom', 'missing-lines', 'missing-token']);
    const fixed = renderEnv(text, { apiKey: FAKE_KEY, baseUrl: '', model: '' });
    const { active } = parseEnv(fixed);
    assert.match(active.CHARACTERLIFE_API_TOKEN, /^[0-9a-f]{64}$/);
    assert.equal(active.DEEPSEEK_BASE_URL, 'https://api.deepseek.com');
    assert.equal(active.DEEPSEEK_MODEL, 'deepseek-flash');
    assert.equal(active.CHARACTERLIFE_THINK_MODEL, 'x');
    assert.ok(fixed.includes('# my note'));
    assert.ok(!fixed.startsWith('﻿'));
    assert.deepEqual(diagnose({ exists: false, text: '' }).problems.map(problem => problem.code), ['missing-file']);
});

test('copy-paste mistakes are normalized and validated', () => {
    const input = normalizeModelInput({ apiKey: ` Bearer ${FAKE_KEY} `, baseUrl: 'https://llm.example/v1/chat/completions/', model: ' "deepseek-flash" ' });
    assert.deepEqual(input, { apiKey: FAKE_KEY, baseUrl: 'https://llm.example/v1', model: 'deepseek-flash' });
    assert.deepEqual(validateModelInput(input), {});
    const fullWidth = 'sk－全角';
    assert.ok(validateModelInput({ apiKey: fullWidth, baseUrl: '', model: '' }).apiKey);
    assert.ok(validateModelInput({ apiKey: 'x', baseUrl: 'ftp://a', model: '' }).baseUrl);
    assert.ok(validateModelInput({ apiKey: 'x', baseUrl: 'https://u:p@a.example', model: '' }).baseUrl);
    assert.ok(validateModelInput({ apiKey: '', baseUrl: '', model: '' }).apiKey);
    assert.ok(!maskSecret(FAKE_KEY).includes('0123456789'));
});

test('settings alias opens the authenticated management menu without writing the legacy configuration', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'cc-config-'));
    const file = join(dir, 'fixture.env');
    await writeFile(file, envLine(TOKEN_KEY, CL_AUTH));
    const child = spawn(process.execPath, [APP, '--config', file, '--no-open'], {
        env: { ...process.env, CHARACTER_COMPANION_HOME: dir }, stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(async () => { child.kill(); await rm(dir, { recursive: true, force: true }); });
    let output = '';
    for await (const chunk of child.stdout) {
        output += chunk;
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[a-f0-9]+#management/);
        if (!match) continue;
        const url = new URL(match[0]);
        assert.match(await (await fetch(url)).text(), /配置伴侣默认模型/);
        assert.equal((await fetch(url.origin + '/api/management')).status, 403);
        assert.equal((await fetch(url.origin + '/api/save', { method: 'POST' })).status, 404);
        assert.equal(await readFile(file, 'utf8'), envLine(TOKEN_KEY, CL_AUTH));
        await fetch(url.origin + '/api/close', { method: 'POST', headers: {
            'Content-Type': 'application/json', 'X-Launcher-Token': url.searchParams.get('t') }, body: '{}' });
        return;
    }
    assert.fail('Management menu did not start');
});

test('--ensure exits 0 when configured and for -Demo', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cc-ensure-'));
    const configPath = join(dir, '.env.video.local');
    await writeFile(configPath, [envLine(TOKEN_KEY, CL_AUTH), envLine('DEEPSEEK_API_KEY', FAKE_KEY), ''].join('\n'));
    const run = extra => new Promise(r => spawn(process.execPath, [APP, '--ensure', '--no-open', ...extra], {
        env: { ...process.env, CHARACTER_COMPANION_HOME: dir, CHARACTER_COMPANION_CONFIG: configPath }, stdio: 'ignore',
    }).on('exit', r));
    assert.equal(await run([]), 0);
    await writeFile(configPath, envLine('DEEPSEEK_API_KEY', FAKE_KEY, '# '));
    assert.equal(await run(['-Demo']), 0);
    await rm(dir, { recursive: true, force: true });
});
