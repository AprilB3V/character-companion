import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { daysBetween, localDay } from './budget.mjs';

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const DECAY = 0.85;
const TOPICS = [
    ['设计', /设计|design/i], ['文档', /文档|document|\.md\b/i], ['编程', /编程|代码|coding|\.([cm]?js|tsx?|py|rs|cpp)\b/i],
    ['绘画', /绘画|插画|画布|painting|krita/i], ['音乐', /音乐|歌曲|music/i], ['阅读', /阅读|读书|电子书|ebook/i],
    ['游戏', /游戏|game/i], ['视频', /视频|video/i], ['表格', /表格|spreadsheet|excel/i], ['学习', /学习|教程|tutorial/i],
];
const CATEGORY_LABELS = {
    coding: '编写代码', browsing: '浏览网页', video: '观看视频', gaming: '玩游戏',
    meeting: '开会', chat: '聊天', office: '处理文档', other: '使用应用',
};

const APP_NAMES = {
    chrome: 'Chrome', msedge: 'Edge', firefox: 'Firefox', brave: 'Brave', opera: 'Opera', code: 'VS Code',
    claude: 'Claude', explorer: '文件资源管理器', notepad: '记事本', winword: 'Word', excel: 'Excel', powerpnt: 'PowerPoint',
    wps: 'WPS', obsidian: 'Obsidian', notion: 'Notion', steam: 'Steam', bilibili: '哔哩哔哩', potplayermini64: 'PotPlayer',
};
const BROWSER_SUFFIX = /\s+[-–—]\s+(?:Google Chrome|Microsoft​? Edge|Mozilla Firefox|Brave|Opera|Visual Studio Code|Claude)$/u;
const CJK = '\\u3400-\\u9fff\\uf900-\\ufaff\\u3000-\\u303f\\uff00-\\uffef';

// "chrome.exe" -> "Chrome": the summary is read by the character, not by a log parser.
export function appLabel(app) {
    if (typeof app !== 'string' || !app) return null;
    const key = app.replace(/\.exe$/iu, '');
    return APP_NAMES[key.toLowerCase()] ?? key;
}

// Windows OCR separates CJK characters with spaces and picks up toolbar fragments.
// Join the characters again and keep only tokens that carry some text.
export function cleanOcr(value, limit = 60) {
    if (typeof value !== 'string') return null;
    const joined = value.replace(new RegExp('([' + CJK + '])\\s+(?=[' + CJK + '])', 'gu'), '$1');
    const tokens = joined.split(/\s+/u).filter(token => {
        const cjk = (token.match(new RegExp('[\\u3400-\\u9fff]', 'gu')) ?? []).length;
        const word = (token.match(/[A-Za-z0-9]/gu) ?? []).length;
        return cjk >= 2 || word >= 3 || (cjk >= 1 && word >= 1);
    });
    const seen = new Set();
    const kept = tokens.filter(token => !seen.has(token) && seen.add(token));
    return Array.from(kept.join(' ')).slice(0, limit).join('') || null;
}

// Free text is never a transport for an image, including provider output and skipped reasons.
function textOnly(value, limit) {
    if (typeof value !== 'string' || /data\s*:/iu.test(value)) return null;
    return Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('') || null;
}

function makeRow(observation) {
    const { id, at } = observation;
    const requested = textOnly(observation.requested, 64);
    if (!textOnly(id, 128) || id.length > 128 || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) {
        throw new TypeError('Invalid observation id or time');
    }
    const privateCategory = ['private', 'skipped', 'chat'].includes(observation.category);
    const skipped = textOnly(observation.skipped, 80) || (privateCategory || observation.skipped ? '隐私保护' : null);
    const category = Object.hasOwn(CATEGORY_LABELS, observation.category) || ['private', 'skipped'].includes(observation.category)
        ? observation.category : 'other';
    const app = skipped ? null : textOnly(observation.app, 128);
    const title = skipped ? null : textOnly(observation.title, 256);
    const shortTitle = title && textOnly(title.replace(BROWSER_SUFFIX, ''), 40);
    const ocr = skipped ? null : cleanOcr(observation.ocr);
    const label = appLabel(app);
    const summary = skipped ? (category === 'chat' ? '在聊天' : null)
        : textOnly('主人在' + (label ? ' ' + label + ' 里' : '') + CATEGORY_LABELS[category]
            + (shortTitle ? '：' + shortTitle : '') + (ocr ? '；窗口上的字：' + ocr : ''), 120);
    return {
        v: 1, id, at: new Date(at).toISOString(), app, category, title,
        ...(requested && { requested }),
        tier: !skipped && ['window', 'diff', 'ocr'].includes(observation.tier) ? observation.tier : null,
        change: !skipped && Number.isFinite(observation.change) ? Math.min(1, Math.max(0, observation.change)) : null,
        dwellSec: !skipped && Number.isFinite(observation.dwellSec) ? Math.max(0, observation.dwellSec) : 0,
        summary, sentToModel: false, skipped, decision: 'silent', utterance: null, feedback: null,
    };
}

function tags(row, hidden) {
    if (row.skipped) return [];
    const source = [row.title, row.summary].join(' ');
    const topics = TOPICS.filter(([, pattern]) => pattern.test(source)).map(([tag]) => tag);
    return [row.category, ...topics].filter(tag => !hidden[tag] || Date.parse(row.at) > hidden[tag]);
}

// Weighted sampling without replacement. A quiet glance can still be remembered.
function sampleDreams(rows, limit, random) {
    return rows.filter(row => !row.skipped).map(row => {
        const weight = 1 + Math.min(row.dwellSec || 0, 600) / 60 + (row.utterance ? 3 : 0) + (row.feedback === 'ok' ? 4 : 0);
        return { row, rank: -Math.log(Math.max(random(), Number.MIN_VALUE)) / weight };
    }).sort((a, b) => a.rank - b.rank).slice(0, limit).map(item => item.row);
}

async function readText(file) {
    try {
        return await readFile(file, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return '';
    }
}

async function readJson(file, fallback) {
    const text = await readText(file);
    return text.trim() ? JSON.parse(text) : fallback;
}

async function readLines(file) {
    const text = await readText(file);
    const lines = text.split('\n');
    const tail = lines.pop();
    const rows = lines.filter(line => line.trim()).map(line => JSON.parse(line));
    if (tail.trim()) {
        // A crash between writes can leave the final appended record incomplete.
        let complete = false;
        try {
            rows.push(JSON.parse(tail));
            complete = true;
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
        }
        await replace(file, complete ? text + '\n' : text.slice(0, text.length - tail.length));
    }
    return rows;
}

async function replace(file, content) {
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
        await rename(tmp, file);
    } finally {
        await rm(tmp, { force: true });
    }
}

function writeJson(file, value) {
    return replace(file, JSON.stringify(value) + '\n');
}

function writeLines(file, rows) {
    return replace(file, rows.map(row => JSON.stringify(row) + '\n').join(''));
}

function newestFirst(rows) {
    return [...rows].reverse().sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

function addCounts(counts, keys, delta) {
    for (const key of keys) counts[key] = (counts[key] ?? 0) + delta;
}

/** One instance owns a save directory. Its queue serializes journal updates, deletion and day rollover. */
export class ObservationStore {
    #dir;
    #now;
    #random;
    #day;
    #rows = new Map();
    #dreams = [];
    #weights = {};
    #maintenance;
    #tail = Promise.resolve();

    constructor({ dataDir, now = Date.now, random = Math.random }) {
        this.#dir = path.join(dataDir, 'observations');
        this.#now = now;
        this.#random = random;
    }

    #file(name) { return path.join(this.#dir, name); }

    #run(action) {
        const done = this.#tail.then(async () => {
            const day = localDay(this.#now());
            if (this.#day !== day) await this.#roll(day);
            return action();
        });
        this.#tail = done.catch(() => { this.#day = null; });
        return done;
    }

    #onDay(day) {
        return [...this.#rows.values()].filter(row => localDay(row.at) === day);
    }

    async #writeWeights() {
        const weights = {};
        for (const [day, counts] of Object.entries(this.#maintenance.archives)) {
            const decay = DECAY ** Math.max(0, daysBetween(day, this.#day));
            for (const [tag, count] of Object.entries(counts)) addCounts(weights, [tag], count * decay);
        }
        for (const row of this.#rows.values()) {
            const age = Math.max(0, daysBetween(localDay(row.at), this.#day));
            addCounts(weights, tags(row, this.#maintenance.hidden), DECAY ** age);
        }
        this.#weights = Object.fromEntries(Object.entries(weights).filter(([, weight]) => weight >= 0.01)
            .map(([tag, weight]) => [tag, Number(weight.toFixed(4))]));
        await writeJson(this.#file('interests.json'), this.#weights);
    }

    async #roll(day) {
        await mkdir(this.#dir, { recursive: true });
        const state = await readJson(this.#file('maintenance.json'), { day: null, archives: {}, hidden: {} });
        const dreams = await readLines(this.#file('dream.jsonl'));
        const expired = [];
        const expiredDays = [];
        this.#rows.clear();
        for (const file of (await readdir(this.#dir)).filter(name => DAY_FILE.test(name)).sort()) {
            const sourceDay = file.slice(0, 10);
            const rows = await readLines(this.#file(file));
            if (daysBetween(sourceDay, day) < 7) {
                for (const row of rows) this.#rows.set(row.id, row);
                continue;
            }
            expiredDays.push(sourceDay);
            expired.push(...rows);
            // Only vocabulary counts survive expiry. Replacing a bucket makes a retry idempotent.
            const counts = {};
            for (const row of rows) addCounts(counts, tags(row, state.hidden), 1);
            state.archives[sourceDay] = counts;
        }
        for (const [sourceDay, counts] of Object.entries(state.archives)) {
            const decay = DECAY ** daysBetween(sourceDay, day);
            if (!Object.values(counts).some(count => count * decay >= 0.001)) delete state.archives[sourceDay];
        }
        if (state.day !== day && expired.length) {
            const slots = Math.max(0, 3 - dreams.filter(row => row.dreamedOn === day).length);
            const existing = new Set(dreams.map(row => row.id));
            const selected = sampleDreams(expired.filter(row => !existing.has(row.id)), slots, this.#random);
            for (const row of selected) dreams.push({ ...row, dreamedOn: day });
        }
        this.#dreams = dreams.slice(-200);
        await writeLines(this.#file('dream.jsonl'), this.#dreams);
        state.day = day;
        await writeJson(this.#file('maintenance.json'), state);
        for (const sourceDay of expiredDays) await rm(this.#file(sourceDay + '.jsonl'), { force: true });
        this.#maintenance = state;
        this.#day = day;
        await this.#writeWeights();
    }

    maintain() { return this.#run(() => undefined); }

    get(id) {
        return this.#run(() => this.#rows.get(id) ?? this.#dreams.find(row => row.id === id) ?? null);
    }

    list(day) {
        return this.#run(() => newestFirst(day ? this.#onDay(day) : this.#rows.values()));
    }

    dreams() { return this.#run(() => newestFirst(this.#dreams)); }

    interests() {
        return this.#run(() => Object.entries(this.#weights).map(([tag, weight]) => ({ tag, weight }))
            .sort((a, b) => b.weight - a.weight || a.tag.localeCompare(b.tag)));
    }

    append(observation) {
        return this.#run(async () => {
            const row = makeRow(observation);
            const existing = this.#rows.get(row.id) ?? this.#dreams.find(item => item.id === row.id);
            if (existing) return existing;
            const day = localDay(row.at);
            if (daysBetween(day, this.#day) >= 7 || day > this.#day) throw new RangeError('Observation outside the retained days');
            await appendFile(this.#file(day + '.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 });
            this.#rows.set(row.id, row);
            const keys = tags(row, this.#maintenance.hidden);
            if (keys.length) {
                addCounts(this.#weights, keys, DECAY ** daysBetween(day, this.#day));
                await writeJson(this.#file('interests.json'), this.#weights);
            }
            return row;
        });
    }

    update(id, patch) {
        return this.#run(async () => {
            const previous = this.#rows.get(id);
            if (!previous) {
                const index = this.#dreams.findIndex(row => row.id === id);
                if (index < 0 || !['ok', 'hush', 'ignored'].includes(patch.feedback)) return null;
                const dream = { ...this.#dreams[index], feedback: patch.feedback };
                this.#dreams[index] = dream;
                await writeLines(this.#file('dream.jsonl'), this.#dreams);
                return dream;
            }
            if (previous.skipped && previous.requested !== 'hotkey') return previous;
            // A privacy recheck can revoke the observation before its frame arrives.
            const row = patch.skipped && previous.requested
                ? makeRow({ id, at: previous.at, requested: previous.requested, category: patch.category, skipped: patch.skipped })
                : { ...previous };
            if (!row.skipped && patch.summary != null) row.summary = textOnly(patch.summary, 80) || previous.summary;
            if (!row.skipped && ['vision', 'ocr', 'diff', 'window'].includes(patch.tier)) row.tier = patch.tier;
            if (typeof patch.sentToModel === 'boolean') row.sentToModel = patch.sentToModel;
            if (['silent', 'spoke'].includes(patch.decision)) row.decision = patch.decision;
            if ('utterance' in patch) row.utterance = textOnly(patch.utterance, 8000);
            if (['ok', 'hush', 'ignored'].includes(patch.feedback)) row.feedback = patch.feedback;
            this.#rows.set(id, row);
            const day = localDay(row.at);
            await writeLines(this.#file(day + '.jsonl'), this.#onDay(day));
            if (row.summary !== previous.summary || row.skipped !== previous.skipped) await this.#writeWeights();
            return row;
        });
    }

    remove({ id, day, all }) {
        return this.#run(async () => {
            if (all === true || all === '1') {
                const count = this.#rows.size + this.#dreams.length + Object.keys(this.#weights).length;
                // Keep frequency and cooldown counters independent of journal deletion.
                for (const file of await readdir(this.#dir)) {
                    if (DAY_FILE.test(file) || ['interests.json', 'dream.jsonl', 'maintenance.json'].includes(file)) {
                        await rm(this.#file(file), { force: true });
                    }
                }
                this.#day = null;
                await this.#roll(localDay(this.#now()));
                return count;
            }
            if (day && !DAY_KEY.test(day)) throw new TypeError('Invalid journal day');
            if (id?.startsWith('interest:')) {
                const tag = id.slice('interest:'.length);
                if (!Object.hasOwn(this.#weights, tag)) return 0;
                this.#maintenance.hidden[tag] = Number(this.#now());
                for (const counts of Object.values(this.#maintenance.archives)) delete counts[tag];
                await writeJson(this.#file('maintenance.json'), this.#maintenance);
                await this.#writeWeights();
                return 1;
            }
            const matches = row => id ? row.id === id : day && localDay(row.at) === day;
            const removed = [...this.#rows.values()].filter(matches);
            for (const row of removed) this.#rows.delete(row.id);
            for (const date of new Set(removed.map(row => localDay(row.at)))) {
                const rows = this.#onDay(date);
                if (rows.length) await writeLines(this.#file(date + '.jsonl'), rows);
                else await rm(this.#file(date + '.jsonl'), { force: true });
            }
            const lostDreams = this.#dreams.filter(matches);
            if (lostDreams.length) {
                this.#dreams = this.#dreams.filter(row => !matches(row));
                await writeLines(this.#file('dream.jsonl'), this.#dreams);
                for (const row of lostDreams) {
                    const counts = this.#maintenance.archives[localDay(row.at)];
                    if (counts) for (const tag of tags(row, this.#maintenance.hidden)) {
                        if (counts[tag] > 0) counts[tag] -= 1;
                    }
                }
            }
            if (day) delete this.#maintenance.archives[day];
            await writeJson(this.#file('maintenance.json'), this.#maintenance);
            await this.#writeWeights();
            return removed.length + lostDreams.length;
        });
    }

    loadBudget() { return this.#run(() => readJson(this.#file('budget.json'), null)); }

    saveBudget(state) {
        return this.#run(() => writeJson(this.#file('budget.json'), state));
    }
}
