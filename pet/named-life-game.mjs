import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readGameSnapshot } from './game-world.mjs';
import { loadSave } from './launcher/instance-saves.mjs';

const READER_ID = /^[A-Za-z0-9_.-]{1,63}$/;
const UNAVAILABLE = Object.freeze({ ready: false, bound: false, canBind: false, runId: null, saveSlot: null,
    cash: null, events: [], capturedAt: null });
const conflict = message => Object.assign(new Error(message), { status: 409 });

function useRegistry(path, operation) {
    const db = new DatabaseSync(path);
    try {
        db.exec('PRAGMA busy_timeout = 3000');
        return operation(db);
    } finally {
        db.close();
    }
}

function openRegistry(path) {
    useRegistry(path, db => db.exec(`CREATE TABLE IF NOT EXISTS runs (
        runId TEXT PRIMARY KEY, saveId TEXT NOT NULL UNIQUE, readerSession TEXT NOT NULL,
        readerSeq INTEGER NOT NULL, boundAt INTEGER NOT NULL
    )`));
    return path;
}

function verifiedRun(state, now) {
    return state?.ready && Number.isSafeInteger(state.saveSlot) && state.saveSlot >= 0
        && typeof state.runId === 'string' && READER_ID.test(state.runId) && state.runId !== 'slot-' + state.saveSlot
        && typeof state.readerSession === 'string' && READER_ID.test(state.readerSession) && state.capturedAt <= now;
}

export async function originalGameAccess(home, state, principal, confirmBinding) {
    if (!principal || !verifiedRun(state, Date.now())) return { readable: false, bound: false };
    const { dir } = await loadSave(home, 'jingjing', null);
    const registry = openRegistry(join(dir, 'named-game.sqlite'));
    const runId = state.saveSlot + ':' + state.runId;
    // Original lives can visit multiple runs. Named save IDs cannot contain a colon.
    const owner = 'original:' + principal + ':' + runId;
    return useRegistry(registry, db => {
        if (confirmBinding?.()) {
            db.prepare('INSERT OR IGNORE INTO runs VALUES (?, ?, ?, ?, ?)').run(runId, owner,
                state.readerSession, state.readerSeq, Date.now());
        }
        const row = db.prepare('SELECT saveId FROM runs WHERE runId = ?').get(runId);
        const bound = row?.saveId === owner;
        return { bound, readable: !row || bound };
    });
}

function findTrades(state, owner) {
    const trades = new Map();
    for (const entry of state.events) {
        const sequence = Number(entry.id.split(':').at(-1));
        if (entry.type !== 'item_bought' && entry.type !== 'item_sold') continue;
        if (entry.runId !== owner.runId || !entry.itemId || !entry.itemName || entry.amount < 0
            || !Number.isSafeInteger(sequence) || sequence < 1 || sequence > state.readerSeq
            || entry.id !== state.readerSession + ':' + sequence
            || entry.at < owner.boundAt || entry.at > state.capturedAt
            || (state.readerSession === owner.readerSession && sequence <= owner.readerSeq)) continue;
        const eventId = 'ps-event:' + entry.id;
        // Two payloads claiming the same callback cannot establish what happened.
        if (trades.has(eventId)) { trades.set(eventId, null); continue; }
        trades.set(eventId, { runId: owner.runId, eventId, readerSession: state.readerSession, readerSeq: sequence,
            type: entry.type, itemName: entry.itemName, amount: entry.amount,
            ...(entry.commandId && { commandId: entry.commandId, itemId: entry.itemId }),
            ...(entry.actor === 'external' && { operator: 'external' }) });
    }
    return [...trades.values()].filter(Boolean);
}

export async function createNamedLifeGame({ home, saveId, statePath = process.env.JINGJING_GAME_STATE_PATH
    ?? join(home, 'probably-stolen', 'state.json'), now = Date.now }) {
    if (!saveId) throw conflict('请先选择鲸鲸的一段命名人生。');
    const { dir } = await loadSave(home, 'jingjing', saveId);
    const registry = openRegistry(resolve(dir, '..', '..', 'named-game.sqlite'));

    async function current() {
        try {
            const state = await readGameSnapshot(statePath, now());
            if (!verifiedRun(state, now())) return null;
            return { state, runId: state.saveSlot + ':' + state.runId };
        } catch {
            return null;
        }
    }

    function owners(runId) {
        return useRegistry(registry, db => db.prepare('SELECT * FROM runs WHERE runId = ? OR saveId = ?').all(runId, saveId));
    }

    async function observe() {
        const live = await current();
        if (!live) return { state: null, receipts: [], scene: { ...UNAVAILABLE, events: [] } };
        const { state, runId } = live;
        const rows = owners(runId);
        const owner = rows.find(row => row.runId === runId && row.saveId === saveId);
        if (!owner && rows.length) return { state: null, receipts: [], scene: { ...UNAVAILABLE, events: [] } };
        const receipts = owner ? findTrades(state, owner) : [];
        const events = receipts.map(trade => ({
            eventId: trade.eventId,
            summary: `游戏成交：${trade.type === 'item_bought' ? '买入' : '卖出'}${trade.itemName}，${trade.amount}。`,
        }));
        return { state: owner ? state : null, receipts, scene: { ready: true, bound: Boolean(owner), canBind: !owner, runId, saveSlot: state.saveSlot,
            cash: owner ? state.cash : null, capturedAt: owner ? state.capturedAt : null, events } };
    }

    async function inspect() { return (await observe()).scene; }

    async function bind(expectedRunId) {
        const live = await current();
        if (!live || live.runId !== expectedRunId) throw conflict('当铺运行已改变或现场已过期，请重新查看。');
        const { state, runId } = live;
        useRegistry(registry, db => {
            // The two uniqueness constraints arbitrate concurrent binds across launcher processes.
            db.prepare('INSERT INTO runs (runId, saveId, readerSession, readerSeq, boundAt) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
                .run(runId, saveId, state.readerSession, state.readerSeq, now());
            if (!db.prepare('SELECT 1 FROM runs WHERE runId = ? AND saveId = ?').get(runId, saveId)) {
                throw conflict('这段人生或当前游戏运行已有其他关联。');
            }
        });
        return inspect();
    }

    async function receipt(eventId) {
        const live = await current();
        if (live) {
            const owner = owners(live.runId).find(row => row.runId === live.runId && row.saveId === saveId);
            if (owner) {
                const trade = findTrades(live.state, owner).find(item => item.eventId === eventId);
                if (trade) return trade;
            }
        }
        throw conflict('当前已关联的游戏现场没有这条可核对的成交回执。');
    }

    return { inspect, observe, bind, receipt };
}
