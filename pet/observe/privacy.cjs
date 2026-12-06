const { isIP } = require('node:net');
const path = require('node:path');
const { CHAT_PROCESSES, CONSOLE_TITLES, PRIVATE_TITLES, isPaused } = require('./settings.cjs');

const CHAT_NAMES = new Set(CHAT_PROCESSES.map(processKey));
const GAME_LAUNCHERS = new Set([
    'steam', 'steamwebhelper', 'epicgameslauncher', 'epicwebhelper', 'goggalaxy', 'galaxyclient',
    'battle.net', 'ubisoftconnect', 'upc', 'eadesktop',
]);
const SENSITIVE_WORDS = /密码|口令|余额|卡号|验证码|校验码|身份证|证件|银行卡|私钥|密钥|安全码|password|passcode|verificationcode|securitycode|cardnumber|balance|privatekey|apikey|one[- ]?timecode|2fa/i;

function processKey(value) {
    return typeof value === 'string' ? path.win32.basename(value.trim()).toLowerCase().replace(/\.exe$/, '') : '';
}

function matchesTitles(title, words) {
    const lower = title.normalize('NFKC').toLowerCase();
    return words.some(word => lower.includes(word.trim().normalize('NFKC').toLowerCase()));
}

function matchesList(key, title, list) {
    return list.processes.some(name => processKey(name) === key) || matchesTitles(title, list.titles);
}

function isCard(candidate) {
    const digits = candidate.replace(/\D/g, '');
    let sum = 0;
    for (let index = digits.length - 1; index >= 0; index--) {
        let digit = Number(digits[index]);
        if ((digits.length - index) % 2 === 0) digit = digit > 4 ? digit * 2 - 9 : digit * 2;
        sum += digit;
    }
    return sum % 10 === 0;
}

function redactEncodedToken(token) {
    // A dictionary word or lowercase file slug also fits the base64 alphabet.
    const encoded = token.endsWith('=') || /^([a-z\d])\1{31,}$/i.test(token)
        || (token.includes('_') && token.includes('-')) || (/[A-Z].*[A-Z]/.test(token) && /[a-z]/.test(token))
        || (/\d/.test(token) && /[a-z]/i.test(token));
    return encoded ? '[密钥]' : token;
}

function sanitizeText(value) {
    if (typeof value !== 'string') return '';
    return value
        // Fold full-width identifiers without rewriting ordinary Chinese punctuation.
        .replace(/[０-９Ａ-Ｚａ-ｚ＠．]/g, character => character.normalize('NFKC'))
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200d\ufeff]/g, '')
        .replace(/(?<![a-z\d.-])((?:[a-z][a-z\d+.-]{0,15}:\/\/|www\.)[^\s?#<>"'，。！？、]+|(?:[a-z\d-]{1,63}\.)+[a-z]{2,}(?:\/[^\s?#<>"'，。！？、]*)?)\?[^\s<>"'，。！？、]*/gi, '$1?[已隐藏]')
        .replace(/(?<![a-z\d.!#$%&'*+/=?^_\x60{|}~-])[a-z\d.!#$%&'*+/=?^_\x60{|}~-]+@[a-z\d-]+(?:\.[a-z\d-]+)+/gi, '[邮箱]')
        .replace(/(?<![a-z\d_])(?:sk-|gh[pousr]_|github_pat_)[a-z\d_-]+|AKIA[A-Z0-9]{16}/gi, '[密钥]')
        .replace(/(?<![a-z\d])[a-f\d]{32,}(?![a-z\d])/gi, '[密钥]')
        .replace(/(?<![a-z\d+/_-])[a-z\d+/_-]{32,}={0,2}(?![a-z\d+/_-])/gi, redactEncodedToken)
        .replace(/(?<![a-f\d.:])[a-f\d.:]*:[a-f\d.:]+(?:%[\w.-]+)?/gi, (candidate, offset, source) => {
            const address = candidate.replace(/\.$/, '');
            const suffix = candidate.slice(address.length);
            const separator = address.indexOf(':') + 1;
            if (offset > 0 && /\w/.test(source[offset - 1]) && isIP(address.slice(separator)) === 6) {
                return address.slice(0, separator) + '[IP]' + suffix;
            }
            if (isIP(address) === 6) return '[IP]' + suffix;
            if (address.startsWith(':') && isIP(address.slice(1)) === 6) return ':[IP]' + suffix;
            return candidate;
        })
        .replace(/(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/g, address => isIP(address) ? '[IP]' : address)
        .replace(/(?<!\d)\d{6}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g, '[证件]')
        .replace(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, number => isCard(number) ? '[银行卡]' : number)
        .replace(/(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)/g, '[手机]')
        .replace(/(?<!\d)(?:\+1[ .-]?)?(?:\(\d{3}\)[ .-]?|\d{3}[ .-])\d{3}[ .-]\d{4}(?!\d)/g, '[手机]')
        .replace(/(?<!\d)\+(?:\d[ ().-]?){7,14}\d(?!\d)/g, '[手机]')
        .replace(/\d{6,}/g, '[数字]');
}

function hasSensitiveWords(text) {
    return typeof text === 'string' && SENSITIVE_WORDS.test(text.normalize('NFKC').replace(/\s+/g, ''));
}

function redactOcr(value) {
    const safe = sanitizeText(value).trim();
    return { ocr: safe.slice(0, 1500) || null, sensitive: hasSensitiveWords(safe) };
}

function environment(sample) {
    const key = processKey(sample.processName);
    const title = typeof sample.title === 'string' ? sample.title : '';
    const fullscreen = sample.fullscreen === true;
    const meeting = /^(zoom|zoomhost|teams|ms-teams|wemeetapp|voovmeeting|feishumeeting|larkmeeting|dingtalkmeeting)$/.test(key)
        || /飞书会议|钉钉会议|腾讯会议|lark meeting|zoom meeting|microsoft teams meeting/i.test(title);
    const game = fullscreen && (GAME_LAUNCHERS.has(key)
        || (Array.isArray(sample.parentNames) && sample.parentNames.some(name => GAME_LAUNCHERS.has(processKey(name)))));
    return { fullscreen, meeting, game };
}

function classify(sample, quiet = environment(sample)) {
    const key = processKey(sample.processName);
    const title = typeof sample.title === 'string' ? sample.title : '';
    if (quiet.meeting) return 'meeting';
    if (CHAT_NAMES.has(key)) return 'chat';
    if (quiet.game || GAME_LAUNCHERS.has(key) || /^(minecraft|minecraftlauncher|robloxplayerbeta|cs2|dota2)$/.test(key)) return 'gaming';
    if (/^(code(?: - insiders)?|devenv|cursor|idea64|pycharm64|webstorm64|clion64|rider64|goland64|androidstudio64|windowsterminal|vim|nvim)$/.test(key)
        || /visual studio(?: code)?|intellij idea|pycharm/i.test(title)) return 'coding';
    if (/^(vlc|mpv|potplayermini(?:64)?|wmplayer|bilibili|netflix)$/.test(key)
        || /youtube|bilibili|哔哩哔哩|netflix|腾讯视频|爱奇艺/i.test(title)) return 'video';
    if (/^(winword|excel|powerpnt|outlook|onenote|wps|et|wpp|soffice(?:\.bin)?)$/.test(key)
        || /google docs|google sheets|google slides|腾讯文档|金山文档/i.test(title)) return 'office';
    if (/^(chrome|msedge|firefox|brave|opera|vivaldi|iexplore|arc)$/.test(key)) return 'browsing';
    return 'other';
}

function gateSample(sample, settings, { ownPid = process.pid, now = Date.now() } = {}) {
    if (!settings?.enabled || !settings.consented || isPaused(settings.pausedUntil, now)
        || !sample || !Number.isInteger(sample.processId) || sample.processId <= 0) return null;
    const key = processKey(sample.processName);
    const title = typeof sample.title === 'string' ? sample.title : '';
    const app = key ? sanitizeText(path.win32.basename(sample.processName)).slice(0, 120) : null;
    if (sample.processId === ownPid || matchesTitles(title, CONSOLE_TITLES)) {
        return { app: null, category: 'skipped', skipped: '伙伴或主人后台' };
    }
    if (!key || typeof sample.title !== 'string') return { app: null, category: 'skipped', skipped: '前台信息不完整' };
    if (CHAT_NAMES.has(key)) return { app: null, category: 'chat', skipped: '在聊天' };
    if (sample.isPassword === true) return { app: null, category: 'private', skipped: '密码输入框' };
    if (matchesList(key, title, settings.blacklist)) {
        const reason = matchesTitles(title, PRIVATE_TITLES) ? '无痕浏览' : '黑名单';
        return { app, category: 'private', skipped: reason };
    }
    if (settings.listMode === 'whitelist' && !matchesList(key, title, settings.whitelist)) {
        return { app, category: 'skipped', skipped: '不在白名单' };
    }
    const quiet = environment(sample);
    const safe = sanitizeText(title);
    return {
        app, category: classify(sample, quiet), title: safe.slice(0, 512) || null,
        visionAllowed: settings.vision === true && !hasSensitiveWords(safe), quiet,
    };
}

module.exports = { classify, gateSample, hasSensitiveWords, isPaused, redactOcr, sanitizeText };
