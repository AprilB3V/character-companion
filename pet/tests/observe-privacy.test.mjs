import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classify, gateSample, hasSensitiveWords, isPaused, redactOcr, sanitizeText } from '../observe/privacy.cjs';
import { defaultSettings, loadSettings, saveSettings } from '../observe/settings.cjs';

function sample(processName = 'Code.exe', title = 'notes.md', extra = {}) {
    return { processId: 17, processName, title, isPassword: false, fullscreen: false, ...extra };
}

function enabledSettings(changes = {}) {
    return { ...defaultSettings(), enabled: true, consented: true, ...changes };
}

test('observe settings default to opt-out and preserve custom lists and unrelated settings on update', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-settings-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'nested', 'observe-settings.json');
    assert.deepEqual(loadSettings(file), defaultSettings());
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual([settings.enabled, settings.consented, settings.vision, settings.pausedUntil], [false, false, false, null]);
    const whitelist = { processes: ['draw.exe'], titles: [] };
    fs.writeFileSync(file, JSON.stringify({ ...settings, listMode: 'whitelist', whitelist, budget: { n: 2 } }));
    saveSettings(file, { enabled: true });
    assert.deepEqual(loadSettings(file), { ...settings, listMode: 'whitelist', whitelist, budget: { n: 2 }, enabled: true });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['observe-settings.json']);
});

test('malformed settings disable observation and survive for manual repair', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'observe-settings-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'observe-settings.json');
    for (const contents of ['{', '{"enabled":true,"consented":true,"listMode":"all"}', '{"blacklist":{"titles":[]}}']) {
        fs.writeFileSync(file, contents);
        assert.equal(loadSettings(file).enabled, false);
        assert.throws(() => saveSettings(file, { vision: true }));
        assert.equal(fs.readFileSync(file, 'utf8'), contents);
    }
});

test('disabled, pending consent and paused states discard samples, including indefinite pauses', () => {
    const options = { now: 1000 };
    assert.equal(gateSample(sample(), defaultSettings(), options), null);
    assert.equal(gateSample(sample(), enabledSettings({ consented: false }), options), null);
    for (const value of [1001, new Date(1001).toISOString(), 'forever', 'invalid']) {
        assert.equal(isPaused(value, 1000), true);
        assert.equal(gateSample(sample(), enabledSettings({ pausedUntil: value }), options), null);
    }
    assert.equal(gateSample(sample(), enabledSettings({ pausedUntil: 1000 }), options).category, 'coding');
});

test('default exclusions suppress credentials, payments and private browsing before capture', () => {
    const settings = enabledSettings({ vision: true });
    for (const processName of ['1PASSWORD.EXE', 'Bitwarden.exe', 'KeePass.exe', 'KeePassXC.exe', 'LastPass.exe', 'CredentialUIBroker.exe']) {
        assert.deepEqual(Object.keys(gateSample(sample(processName), settings)).sort(), ['app', 'category', 'skipped']);
    }
    for (const word of ['登录', 'Password', '2fa', '微信支付', 'PayPal', '网银', '证券', '钱包', '无痕', 'Incognito', 'InPrivate', 'PRIVATE BROWSING']) {
        const result = gateSample(sample('chrome.exe', 'tab ' + word), settings);
        assert.equal(result.category, 'private');
        assert.equal(result.title, undefined);
        assert.equal(result.visionAllowed, undefined);
    }
});

test('chat windows only disclose the chat category even if the user allowlists the executable', () => {
    for (const processName of ['WeChat', 'Weixin', 'QQ', 'QQNT', 'Telegram', 'DingTalk', 'Feishu', 'Lark', 'Discord']) {
        const settings = enabledSettings({
            blacklist: { processes: [], titles: [] }, listMode: 'whitelist',
            whitelist: { processes: [processName], titles: [] },
        });
        const result = gateSample(sample(processName + '.exe', 'fictional recipient'), settings);
        assert.deepEqual(result, { app: null, category: 'chat', skipped: '在聊天' });
    }
});

test('password focus and companion windows take precedence over an allowed browser', () => {
    const settings = enabledSettings({ listMode: 'whitelist', whitelist: { processes: ['CHROME'], titles: [] } });
    const browser = sample('chrome.exe', 'allowed');
    assert.equal(gateSample({ ...browser, isPassword: true }, settings).skipped, '密码输入框');
    assert.equal(gateSample({ ...browser, isPassword: null }, settings).category, 'browsing');
    assert.equal(gateSample(browser, settings, { ownPid: 17 }).category, 'skipped');
    assert.equal(gateSample({ ...browser, title: '主人后台' }, settings).category, 'skipped');
    assert.equal(gateSample({ ...browser, title: 'CharacterLife 后台 · 浏览器' }, settings).category, 'skipped');
    assert.equal(gateSample({ ...browser, title: 'InPrivate' }, settings).category, 'private');
    assert.equal(gateSample({ ...browser, processName: '' }, settings).category, 'skipped');
    assert.equal(gateSample(null, settings), null);
});

test('editable lists use exact executable names and case-insensitive title keywords', () => {
    const blacklist = { processes: ['secretapp'], titles: ['Payroll'] };
    assert.ok(gateSample(sample('SecretApp.EXE'), enabledSettings({ blacklist })).skipped);
    assert.ok(gateSample(sample('editor.exe', 'payroll - June'), enabledSettings({ blacklist })).skipped);
    const settings = enabledSettings({ listMode: 'whitelist', whitelist: { processes: ['Code.exe'], titles: ['手册'] } });
    assert.equal(gateSample(sample('CodeHelper.exe'), settings).category, 'skipped');
    assert.equal(gateSample(sample('code.exe'), settings).category, 'coding');
    assert.equal(gateSample(sample('other.exe', '制作手册'), settings).category, 'other');
});

test('classification and quiet flags distinguish fullscreen from games and conferences', () => {
    for (const [name, title, category] of [
        ['idea64.exe', '', 'coding'], ['firefox.exe', '', 'browsing'], ['msedge.exe', 'YouTube', 'video'],
        ['steam.exe', '', 'gaming'], ['Zoom.exe', '', 'meeting'], ['Teams.exe', '', 'meeting'], ['wemeetapp.exe', '', 'meeting'],
        ['helper.exe', '钉钉会议', 'meeting'], ['helper.exe', '飞书会议', 'meeting'], ['QQ.exe', '', 'chat'],
        ['Excel.exe', '', 'office'], ['thing.exe', '', 'other'],
    ]) {
        assert.equal(classify(sample(name, title)), category);
    }
    const settings = enabledSettings();
    const game = sample('demo.exe', '', { fullscreen: true, parentNames: ['helper.exe', 'EpicGamesLauncher.exe'] });
    assert.deepEqual(gateSample(game, settings).quiet, { fullscreen: true, meeting: false, game: true });
    assert.equal(gateSample(game, settings).category, 'gaming');
    assert.equal(gateSample({ ...game, fullscreen: false }, settings).quiet.game, false);
    assert.deepEqual(gateSample(sample('ms-teams.exe'), settings).quiet, { fullscreen: false, meeting: true, game: false });
    assert.deepEqual(gateSample(sample('firefox.exe', '', { fullscreen: true }), settings).quiet,
        { fullscreen: true, meeting: false, game: false });
});

test('title and OCR redaction removes complete identifiers while retaining ordinary text', () => {
    const fixtures = [
        ['person+test@example.org', '[邮箱]'], ['+86 139 0000 0000', '[手机]'], ['+81 90-1234-5678', '[手机]'],
        ['12345619900101123X', '[证件]'], ['4242-4242-4242-4242', '[银行卡]'],
        ['654321', '[数字]'], ['１０１０１０', '[数字]'],
        ['https://example.org/view?page=2&name=test', 'https://example.org/view?[已隐藏]'],
        ['example.org/view?page=2&name=test', 'example.org/view?[已隐藏]'],
        ['sk-demo_abcdefghijklmnopqrstuvwxyz', '[密钥]'], ['ghp_demoABCDEFGHIJK', '[密钥]'],
        ['AKIAXXXXXXXXXXXXXXXX', '[密钥]'], ['abcdef0123456789'.repeat(2), '[密钥]'],
        ['ZGVtb0NvbnRlbnRGb3JUZXN0aW5nT25seQ==', '[密钥]'],
        ['aB12cdEfgHijkLm_NopqR1S2tU-vwxYz90Ac', '[密钥]'],
        ['192.0.2.78', '[IP]'], ['2001:db8::1', '[IP]'], ['::1', '[IP]'], ['IP:2001:db8::1', 'IP:[IP]'],
        ['IPv6:fe80::1%eth0', 'IPv6:[IP]'],
    ];
    for (const [input, expected] of fixtures) {
        assert.equal(sanitizeText(input), expected);
        assert.equal(redactOcr(input).ocr, expected);
        assert.equal(gateSample(sample('editor.exe', input), enabledSettings()).title, expected);
    }
    const plain = '观察笔记，版本 2.4.6，下午 15:30 更新 task-notes.md。';
    assert.equal(sanitizeText(plain), plain);
    const sentence = 'Pneumonoultramicroscopicsilicovolcanoconiosis appears in long-english-dictionary-word-examples.';
    assert.equal(sanitizeText(sentence), sentence);
    assert.equal(sanitizeText('地址 2001:db8::3。闭店 2026-12-06T15:30:00.000Z'),
        '地址 [IP]。闭店 2026-12-06T15:30:00.000Z');
    assert.equal(sanitizeText('4242-4242-4242-4241'), '4242-4242-4242-4241');
});

test('OCR checks the entire redacted string for sensitive words before truncation', () => {
    for (const word of ['密 码', '余额', '卡号', '验 证 码', 'PASSCODE', 'card number', 'private key']) {
        assert.equal(hasSensitiveWords(word), true);
        assert.equal(redactOcr('页'.repeat(1600) + word).sensitive, true);
    }
    assert.equal(redactOcr('页'.repeat(1600)).ocr.length, 1500);
    assert.deepEqual(redactOcr('sk-exampleFixtureValue'), { ocr: '[密钥]', sensitive: true });
    assert.deepEqual(redactOcr('   '), { ocr: null, sensitive: false });
    assert.equal(gateSample(sample('editor.exe', '余额'), enabledSettings({ vision: true })).visionAllowed, false);
    assert.equal(gateSample(sample(), enabledSettings()).visionAllowed, false);
    assert.equal(gateSample(sample(), enabledSettings({ vision: true })).visionAllowed, true);
});
