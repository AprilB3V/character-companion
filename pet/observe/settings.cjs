const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const CHAT_PROCESSES = Object.freeze([
    'WeChat.exe', 'Weixin.exe', 'WeChatAppEx.exe', 'WeixinAppEx.exe', 'QQ.exe', 'QQNT.exe', 'Telegram.exe',
    'DingTalk.exe', 'DingTalkLauncher.exe', 'Feishu.exe', 'Lark.exe',
    'Discord.exe', 'DiscordCanary.exe', 'DiscordPTB.exe',
]);
const PRIVATE_TITLES = Object.freeze([
    'InPrivate', '无痕', 'Incognito', '隐私浏览', 'Private Browsing',
]);
const CONSOLE_TITLES = Object.freeze([
    '主人后台', 'CL Console', 'CharacterLife Console', 'CharacterLife 控制台', 'CharacterLife 后台',
]);

function defaultSettings() {
    return {
        enabled: false,
        consented: false,
        vision: false,
        listMode: 'blacklist',
        blacklist: {
            processes: [
                '1Password.exe', '1Password-BrowserSupport.exe', 'Bitwarden.exe', 'KeePass.exe',
                'KeePassXC.exe', 'LastPass.exe', 'CredentialUIBroker.exe', ...CHAT_PROCESSES,
            ],
            titles: [
                '1Password', 'Bitwarden', 'KeePass', 'LastPass',
                '密码', 'password', '登录', 'sign in', '验证码', '2FA',
                '银行', '网银', '支付宝', '微信支付', '云闪付', 'PayPal', '证券', '交易', '钱包',
                ...PRIVATE_TITLES, ...CONSOLE_TITLES,
            ],
        },
        whitelist: { processes: [], titles: [] },
        pausedUntil: null,
    };
}

function validList(list) {
    return list && ['processes', 'titles'].every(key =>
        Array.isArray(list[key]) && list[key].every(value => typeof value === 'string' && value.trim()));
}

function pauseTime(value) {
    if (value === null) return 0;
    if (value === 'forever') return Infinity;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    return typeof value === 'string' ? Date.parse(value) : NaN;
}

function isPaused(until, now = Date.now()) {
    const time = pauseTime(until);
    return Number.isNaN(time) || time > now;
}

function checkedSettings(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid observe settings');
    const settings = { ...defaultSettings(), ...data };
    if (!['enabled', 'consented', 'vision'].every(key => typeof settings[key] === 'boolean')
        || !['blacklist', 'whitelist'].includes(settings.listMode) || !validList(settings.blacklist)
        || !validList(settings.whitelist) || Number.isNaN(pauseTime(settings.pausedUntil))) {
        throw new Error('Invalid observe settings');
    }
    return settings;
}

function readSettings(filePath) {
    return checkedSettings(JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')));
}

function writeSettings(filePath, settings) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporary = filePath + '.' + randomUUID() + '.tmp';
    try {
        fs.writeFileSync(temporary, JSON.stringify(settings, null, 4) + '\n', { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, filePath);
    } finally {
        fs.rmSync(temporary, { force: true });
    }
}

function loadSettings(filePath) {
    try {
        return readSettings(filePath);
    } catch (error) {
        const settings = defaultSettings();
        // Leave a malformed or unreadable file available for repair, with observation disabled.
        if (error.code === 'ENOENT') writeSettings(filePath, settings);
        return settings;
    }
}

function saveSettings(filePath, changes) {
    let previous;
    try {
        previous = readSettings(filePath);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        previous = defaultSettings();
    }
    const settings = checkedSettings({ ...previous, ...changes });
    writeSettings(filePath, settings);
    return settings;
}

module.exports = {
    CHAT_PROCESSES, CONSOLE_TITLES, PRIVATE_TITLES, defaultSettings, isPaused, readSettings, loadSettings, saveSettings,
};
