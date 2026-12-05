import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AutoTrader, decideWithModel, GameCommandChannel, matchesReceipt, RESULT_FILE } from './game-actions.mjs';

export const TRADE_RULE = '谁做了哪笔交易，只按记录说；聊天不会触发买卖。买卖的理由只说记录里留下的，没记就说没记。';

export function ownerKey(...parts) {
    if (parts.some(part => part === null || part === undefined || part === '')) return null;
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function tradeGrant(saveId = null, env = process.env) {
    if (!env.CL_TRADE_SETTINGS_PATH) return !saveId && env.JINGJING_GAME_ACTIONS === '1' ? 'process' : null;
    let file;
    try {
        // The launcher replaces this file atomically. A grant observed before a switch cannot authorize a later decision.
        file = openSync(env.CL_TRADE_SETTINGS_PATH, 'r');
        const info = fstatSync(file, { bigint: true });
        const state = JSON.parse(readFileSync(file, 'utf8'));
        const active = state.active;
        const allowed = active?.worldId === 'probably-stolen' && active.characterId === 'jingjing'
            && (active.saveId ?? null) === saveId && state.ports?.relay === Number(env.PORT)
            && state.settings?.[saveId ? 'probably-stolen/' + saveId : 'probably-stolen']?.['game-actions'] === true;
        return allowed ? [info.dev, info.ino, info.ctimeNs, info.mtimeNs].join('/') : null;
    } catch { return null; }
    finally { if (file !== undefined) closeSync(file); }
}

export function tradePermission(saveId = null, env = process.env) {
    return tradeGrant(saveId, env) !== null;
}

export function tradingMode({ desktop, enabled, connected, bound = true, model, supported }) {
    if (desktop) return 'desktop';
    if (!connected) return 'disconnected';
    if (!bound) return 'unbound';
    if (!enabled) return 'off';
    if (!model) return 'noModel';
    return supported ? 'auto' : 'unverified';
}

export function capabilityText(mode) {
    return ({
        // First person: the same sentence is the character's fallback reply when a model reply overclaims.
        desktop: '我在桌面这边，碰不到游戏，也看不到现在的账；游戏里的事只知道你带回来跟我说的。',
        disconnected: '游戏那边现在没连上，实时的账和来客我都看不到，也没法自动买卖。',
        unbound: '这段相处还没关联到这局游戏，所以我不会自动买卖。',
        off: '游戏连上了，账我能看、买卖也能陪你聊；不过自动买卖的开关现在关着。',
        noModel: '负责判断买卖的模型现在用不了，所以不会自动买卖。',
        unverified: '自动买卖开着，但还没确认这版游戏能接我的单。你把一件货放上内柜台，我就能认出报价。',
        auto: '自动买卖开着。你把一件货放到内柜台、报价稳定后，我会按平板价格判断买不买、卖不卖；拿不准就留给你。聊天里说下单不算数。',
    })[mode] ?? '游戏那边现在什么情况、我能不能动手，我都确认不了。';
}

export function tradeSupported(state) {
    return state?.tradeProtocol >= 1;
}

export function actionSentence(record) {
    const verb = record.action === 'buy' ? '买入' : '卖出';
    const item = record.itemName || record.itemId;
    if (record.status === 'pending') return `我有一笔${item}的${verb}指令在等回执，尚未确认成交。`;
    if (record.status === 'failed') return `这笔${item}的${verb}指令没有成功回执。`;
    const who = { self: '我自动', other: '其他操作者', unknown: '店里' }[record.actor] ?? '店里';
    let line = `${who}${verb}了${item}，成交价 ${record.price}。`;
    if (record.actor === 'unknown') return line + '这笔记录没有标明是谁操作的。';
    if (record.actor !== 'self') return line;
    if (record.decisionMode === 'fixed_accept') return line + '这次是验收预设的固定接受。';
    if (record.decisionMode === 'model') return line + (record.note ? '当时的判断是：' + record.note + (/[。！？.!?]$/u.test(record.note) ? '' : '。') : '当时的模型没有留下理由。');
    return line + '当时的决策来源或理由没有记录。';
}

export function receiptAction(receipt, journal, principal) {
    const action = receipt.type === 'item_bought' ? 'buy' : 'sell';
    const observed = { actor: 'unknown', status: 'succeeded', action, itemName: receipt.itemName, price: receipt.amount, eventId: receipt.eventId };
    const record = journal?.match(principal, receipt, action);
    if (record && receipt.operator !== 'external') return { ...observed, actor: record.source === 'auto' ? 'self' : 'other',
        principal, runId: receipt.runId, commandId: record.commandId, decisionMode: record.decisionMode, note: record.note || null };
    if (receipt.operator === 'external') observed.actor = 'other';
    return observed;
}

// Rows live beside this life's data. The principal also identifies the verified database owner.
export class TradeJournal {
    constructor(path, { sharedGameQuotes = false } = {}) {
        this.sharedGameQuotes = sharedGameQuotes;
        this.db = new DatabaseSync(path);
        this.db.exec(`PRAGMA busy_timeout = 3000;
            CREATE TABLE IF NOT EXISTS trade_commands (
                id TEXT PRIMARY KEY, principal TEXT NOT NULL, runId TEXT NOT NULL, record TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS trade_run ON trade_commands(principal, runId);`);
    }

    close() { this.db.close(); }

    save(principal, entry) {
        if (!principal || !entry.commandId || !entry.runId) throw new Error('Missing trade owner or command');
        const data = JSON.stringify(entry);
        if (entry.status === 'pending' && !entry.reason) {
            // Reserve the physical offer before publishing. One SQLite statement also serializes competing relays.
            const inserted = this.db.prepare(`INSERT INTO trade_commands SELECT ?, ?, ?, ?
                WHERE NOT EXISTS (SELECT 1 FROM trade_commands WHERE (principal = ? OR ? = 1) AND runId = ?
                    AND json_extract(record, '$.sessionId') = ? AND json_extract(record, '$.action') = ?
                    AND ((json_extract(record, '$.visitKey') = ? AND json_extract(record, '$.quoteId') IS ?)
                      OR (? IS NOT NULL AND json_extract(record, '$.visitKey') IS NULL
                          AND json_extract(record, '$.itemId') IS ? AND json_extract(record, '$.price') IS ?)))`)
                .run(entry.commandId, principal, entry.runId, data, principal, Number(this.sharedGameQuotes), entry.runId, entry.sessionId ?? null,
                    entry.action, entry.visitKey ?? null, entry.quoteId ?? null, entry.visitKey ?? null,
                    entry.itemId ?? null, entry.price ?? null);
            if (!inserted.changes) throw Object.assign(new Error('Quote already submitted'), { code: 'CL_QUOTE_RESERVED' });
        } else {
            const updated = this.db.prepare(`UPDATE trade_commands SET record = ?
                WHERE id = ? AND principal = ? AND runId = ? AND json_extract(record, '$.status') = 'pending'`)
                .run(data, entry.commandId, principal, entry.runId);
            if (!updated.changes) {
                const row = this.db.prepare('SELECT record FROM trade_commands WHERE id = ? AND principal = ? AND runId = ?')
                    .get(entry.commandId, principal, entry.runId);
                const prior = row && JSON.parse(row.record);
                const sameResult = prior?.status === 'succeeded' && entry.status === 'succeeded' &&
                    ['eventId', 'sessionId', 'action', 'itemId', 'price', 'cashBefore', 'cashAfter'].every(key => prior[key] === entry[key]);
                if (!sameResult) throw new Error('Missing pending command');
            }
        }
    }

    recover(principal, runId, result) {
        if (!principal || !runId || result?.ok !== true || !result.eventId || typeof result.id !== 'string') return;
        const row = this.db.prepare('SELECT record FROM trade_commands WHERE id = ? AND principal = ? AND runId = ?')
            .get(result.id, principal, runId);
        if (!row) return;
        const entry = JSON.parse(row.record);
        if (entry.status !== 'pending' || !matchesReceipt(entry, result)) return;
        const settled = { ...entry, ok: true, status: 'succeeded', reason: null, eventId: result.eventId,
            cashBefore: result.cashBefore, cashAfter: result.cashAfter };
        // A live relay may already have consumed this same result.
        this.db.prepare("UPDATE trade_commands SET record = ? WHERE id = ? AND json_extract(record, '$.status') = 'pending'")
            .run(JSON.stringify(settled), result.id);
    }

    match(principal, receipt, action) {
        if (!principal || !receipt.commandId || receipt.operator === 'external') return null;
        const row = this.db.prepare('SELECT record FROM trade_commands WHERE id = ? AND principal = ? AND runId = ?')
            .get(receipt.commandId, principal, receipt.runId);
        if (!row) return null;
        const record = JSON.parse(row.record);
        const matched = record.status === 'succeeded' && record.eventId && 'ps-event:' + record.eventId === receipt.eventId
            && record.sessionId === receipt.readerSession && record.action === action && record.itemId === receipt.itemId
            && record.price === receipt.amount;
        if (!matched) return null;
        if (!record.confirmed) this.db.prepare("UPDATE trade_commands SET record = json_set(record, '$.confirmed', 1) WHERE id = ?").run(record.commandId);
        return record;
    }

    history(principal, runId, question = '') {
        if (!principal || !runId) return [];
        const prices = JSON.stringify(question.match(/\d+/gu) ?? []);
        return this.db.prepare(`SELECT record FROM trade_commands WHERE principal = ? AND runId = ?
            AND (json_extract(record, '$.confirmed') = 1 OR (json_extract(record, '$.source') = 'auto'
                AND json_extract(record, '$.status') IN ('pending', 'failed')))
            ORDER BY (instr(?, json_extract(record, '$.itemName')) > 0) DESC,
            (CAST(json_extract(record, '$.price') AS TEXT) IN (SELECT value FROM json_each(?))) DESC, rowid DESC LIMIT 12`)
            .all(principal, runId, question, prices).map(row => {
                const record = JSON.parse(row.record);
                return { ...record, eventId: record.eventId ? 'ps-event:' + record.eventId : null, actor: record.source === 'auto' ? 'self' : 'other' };
            }).reverse();
    }

    recent(principal, runId, limit = 12) {
        if (!principal || !runId) return [];
        return this.db.prepare('SELECT record FROM trade_commands WHERE principal = ? AND runId = ? ORDER BY rowid DESC LIMIT ?')
            .all(principal, runId, limit).map(row => JSON.parse(row.record));
    }
}

export function createTradeRuntime({ directory, journal, access, model, log, decide, decisionMode, settleMs, mayPublish }) {
    const owners = new Map();
    let deciding = null;
    const check = async command => {
        const live = await access();
        const owner = owners.get(command.commandId) ?? deciding;
        return live.allowed && live.principal && live.principal === owner?.principal && live.grant === owner.grant
            && (owner.sessionId ?? command.sessionId) === (live.state?.sessionId ?? null)
            && command.runId === live.state?.saveSlot + ':' + live.state?.runId;
    };
    const channel = new GameCommandChannel({ dir: directory, mayPublish: async command => {
        try { return await check(command) && (mayPublish?.(owners.get(command.commandId)?.grant) ?? true); }
        catch { return false; }
    } });
    const trader = new AutoTrader({
        channel: { async send(command) {
            if (!await check(command)) return { id: command.commandId, ok: false, reason: 'permission_changed' };
            return channel.send(command);
        } },
        decide: decide ?? (deal => decideWithModel(deal, model)), decisionMode: decisionMode ?? (decide ? 'unknown' : 'model'), log, settleMs,
        async onAction(entry) {
            if (entry.status === 'pending' && !entry.reason) {
                if (!await check(entry)) throw new Error('Trade permission changed');
                journal.save(deciding.principal, entry);
                owners.set(entry.commandId, { principal: deciding.principal, grant: deciding.grant, sessionId: entry.sessionId });
            } else {
                const owner = owners.get(entry.commandId);
                if (owner) {
                    journal.save(owner.principal, entry);
                    owners.delete(entry.commandId);
                }
            }
        },
    });
    async function recoverOutstanding(live) {
        if (trader.inFlight || !live.principal || !live.state?.runId) return;
        const result = await readFile(join(directory, RESULT_FILE), 'utf8')
            .then(text => JSON.parse(text.replace(/^\uFEFF/u, ''))).catch(() => null);
        journal.recover(live.principal, live.state.saveSlot + ':' + live.state.runId, result);
    }
    return {
        status: () => trader.status(),
        async poll() {
            const live = await access();
            await recoverOutstanding(live);
            if (!trader.inFlight) deciding = live;
            return trader.observe(live.allowed && live.model && deciding?.principal === live.principal && deciding.grant === live.grant ? live.state : null);
        },
        async manual(action, itemId) {
            const live = await access();
            await recoverOutstanding(live);
            if (!live.allowed || !live.principal || trader.inFlight) return { ok: false, reason: 'permission_changed' };
            deciding = live;
            return trader.manual(action, itemId, live.state);
        },
    };
}
