// Experimental: lets the companion trade at the counter of Probably Stolen.
// The reader mod (1.5.0+) executes one command at a time from command.json next to state.json and answers
// in command-result.json. Nothing here runs unless the world's experimental switch sets JINGJING_GAME_ACTIONS=1.
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const COMMAND_FILE = 'command.json';
export const RESULT_FILE = 'command-result.json';
export const ACTIONS = ['buy', 'sell', 'dismiss'];
// A deal must sit unchanged on the table this long before she judges it (the player may still be arranging it).
export const DEAL_SETTLE_MS = 3000;
const RESULT_TIMEOUT_MS = 4000;
const RESULT_POLL_MS = 100;
const MAX_RECENT = 20;
const DECIDE_TIMEOUT_MS = 20_000;

export const REASON_LABELS = {
    expired: '指令过期',
    no_game: '游戏未载入存档',
    not_in_store: '不在店里',
    no_client: '柜台没有来客',
    business_complete: '这位来客的生意已经做完',
    trade_locked: '正在逮捕或枪战，不能交易',
    deal_changed: '来客、货物或报价已变，本次操作已取消',
    visitor_not_selling: '来客不是来卖货的',
    visitor_not_buying: '来客不是来买货的',
    item_on_outer_counter: '货还在外柜台，要先拖到谈判桌上',
    item_not_found: '谈判桌上没有这件货',
    item_required: '桌上有好几件，需要指明是哪件',
    not_enough_cash: '现金不够',
    cannot_buy: '游戏不允许买入',
    visitor_refuses: '来客不肯买（可能是预算不够）',
    not_completed: '游戏没有完成这笔交易',
    not_dismissable: '这位来客不能送走',
    unknown_action: '未知操作',
    invalid_command: '指令格式不对',
    busy: '已有交易正在处理',
    invalid_receipt: '回执与发出的交易指令不符，无法确认成交',
    preflight_failed: '发送前未能确认交易许可或保存指令',
    permission_changed: '交易许可已变更',
    channel_error: '交易指令通道出错，无法确认成交',
    error: '游戏执行时出错',
    mod_not_responding: '读取模组没有回应（需要 1.5.0 以上，并已载入存档）',
};

export function gameActionsEnabled(env = process.env) {
    return env.JINGJING_GAME_ACTIONS === '1';
}

export class GameCommandChannel {
    constructor({ dir, now = Date.now, timeoutMs = RESULT_TIMEOUT_MS, pollMs = RESULT_POLL_MS, mayPublish = () => true }) {
        this.dir = dir;
        this.now = now;
        this.timeoutMs = timeoutMs;
        this.pollMs = pollMs;
        this.mayPublish = mayPublish;
        this.busy = false;
    }

    /** Send one command and wait for the mod's answer; resolves to the mod's result or a local failure. */
    async send({ action, itemId = null, visitKey, quoteId, requireSingle = false, commandId, runId }) {
        if (!ACTIONS.includes(action)) return { ok: false, action, reason: 'unknown_action' };
        if (this.busy) return { ok: false, action, reason: 'busy' };
        const id = commandId ?? randomUUID().replaceAll('-', '');
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return { ok: false, action, reason: 'invalid_command' };
        this.busy = true;
        const commandPath = join(this.dir, COMMAND_FILE);
        const resultPath = join(this.dir, RESULT_FILE);
        try {
            const temp = `${commandPath}.${id}.tmp`;
            await writeFile(temp, JSON.stringify({ id, action, itemId, visitKey, quoteId, requireSingle, runId, issuedAt: this.now() }), 'utf8');
            if (!await this.mayPublish({ commandId: id, runId })) {
                await rm(temp, { force: true });
                return { id, action, ok: false, reason: 'permission_changed' };
            }
            await rename(temp, commandPath);
            const deadline = Date.now() + this.timeoutMs;
            while (Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, this.pollMs));
                const result = await readFile(resultPath, 'utf8').then(text => JSON.parse(text.replace(/^﻿/, ''))).catch(() => null);
                if (result?.id === id) return result;
            }
            // Nobody picked it up: remove it so a later game start never executes a stale order.
            await rm(commandPath, { force: true });
            return { ok: false, id, action, itemId, reason: 'mod_not_responding' };
        } finally {
            this.busy = false;
        }
    }
}

/** The deal currently on the negotiation table, or null. Visitor intent is from the visitor's side. */
export function findDeal(state) {
    if (!state?.ready || !state.client?.visitKey || state.client.businessComplete !== false || state.scene?.id !== 'store') return null;
    const intent = state.client.intent;
    // A visitor who sells: she may buy their goods. A visitor who buys: she may hand over the player's goods.
    const mayBuy = intent === 'sell' || intent === 'sell_and_buy';
    const maySell = intent === 'buy' || intent === 'sell_and_buy';
    if (!mayBuy && !maySell) return null;
    const candidates = (state.items ?? []).filter(item => item.location === 'inner-counter'
        && ((mayBuy && item.owner === 'client') || (maySell && item.owner === 'player')));
    // Only one clear deal at a time; several items on the table are left to the player.
    if (candidates.length !== 1) return null;
    const item = candidates[0];
    if (!item.quoteId || !Number.isSafeInteger(item.offer) || item.offer < 0 || item.quantity < 1) return null;
    const action = item.owner === 'client' ? 'buy' : 'sell';
    return {
        action,
        key: JSON.stringify([state.client.visitKey, action, item.quoteId]),
        item,
        client: state.client,
        cash: state.cash,
        rent: state.rent ?? null,
        day: state.day ?? null,
        retailMarkup: state.difficulty?.retailMarkup ?? null,
        // What the player paid for this kind of item before, from the game's own journal.
        paid: (state.events ?? []).filter(event => event.type === 'item_bought' && event.itemId === item.id).map(event => event.amount).slice(-5),
    };
}

function describeAppraisal(features) {
    if (!features?.length) return '无鉴定信息';
    return features.map(feature => feature.match
        ? `${feature.label ?? feature.category}：属实`
        : `${feature.label ?? '无标签'} → 实际 ${feature.actual}${feature.overstated ? '（标签夸大）' : feature.understated ? '（标签低估）' : ''}`).join('；');
}

export function buildDecisionPrompt(deal) {
    const verb = deal.action === 'buy' ? '买入（来客卖给店里）' : '卖出（店里卖给来客）';
    const system = [
        '你是《Probably Stolen》当铺店员鲸鲸的交易判断。玩家开启了实验性功能，允许你直接替店里成交。',
        '只判断谈判桌上这一笔是否按平板上的价格成交，不还价。拿不准就放过（pass），交给玩家自己处理。',
        '买入时：标签夸大的货不买；买完现金不能低于房租；价格明显过高不买。卖出时：卖价低于店里买入价不卖。',
        '只输出 JSON：{"action":"accept"或"pass","reason":"不超过 40 字的中文理由"}',
    ].join('\n');
    const facts = {
        操作: verb,
        物品: `${deal.item.name}（${deal.item.id}）×${deal.item.quantity}`,
        平板价格: deal.item.offer,
        鉴定: describeAppraisal(deal.item.features),
        来客: deal.client.name ?? deal.client.id,
        现金: deal.cash,
        房租: deal.rent,
        天数: deal.day,
        零售加价百分比: deal.retailMarkup,
        以往买入价: deal.paid.length ? deal.paid : '无记录',
    };
    return { system, user: JSON.stringify(facts) };
}

/** Ask the configured chat model; resolves to { action: 'accept' | 'pass', reason }. */
export async function decideWithModel(deal, { baseUrl, apiKey, model, fetchImpl = fetch, timeoutMs = DECIDE_TIMEOUT_MS }) {
    const prompt = buildDecisionPrompt(deal);
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey && { Authorization: `Bearer ${apiKey}` }) },
        body: JSON.stringify({ model, temperature: 0, max_tokens: 200, response_format: { type: 'json_object' }, thinking: { type: 'disabled' },
            messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] }),
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`Trade model HTTP ${response.status}`);
    const payload = await response.json();
    const parsed = JSON.parse(String(payload?.choices?.[0]?.message?.content ?? '').replace(/^```(?:json)?\s*|\s*```$/g, ''));
    const action = parsed?.action === 'accept' ? 'accept' : 'pass';
    return { action, reason: typeof parsed?.reason === 'string' ? parsed.reason.slice(0, 80) : '' };
}

export function matchesReceipt(intent, receipt) {
    if (receipt.id !== intent.commandId || receipt.action !== intent.action
        || (receipt.runId != null && receipt.runId !== intent.runId)) return false;
    if (receipt.eventId != null && (!intent.runId || receipt.runId !== intent.runId || !intent.sessionId
        || typeof receipt.eventId !== 'string' || !receipt.eventId.startsWith(intent.sessionId + ':')
        || !/^[1-9]\d*$/.test(receipt.eventId.slice(intent.sessionId.length + 1)))) return false;
    if (intent.action === 'dismiss') return receipt.eventId == null;
    if (!receipt.eventId || !intent.itemId || receipt.itemId !== intent.itemId || !Number.isSafeInteger(intent.price)
        || receipt.price !== intent.price || !Number.isSafeInteger(receipt.cashBefore) || !Number.isSafeInteger(receipt.cashAfter)) return false;
    const expectedChange = intent.action === 'buy' ? -intent.price : intent.price;
    return receipt.cashAfter - receipt.cashBefore === expectedChange;
}

export class AutoTrader {
    /**
     * @param {object} deps
     * @param {GameCommandChannel} deps.channel
     * @param {(deal: object) => Promise<{action: string, reason: string}>} deps.decide
     * @param {(entry: object) => void} [deps.log]
     */
    constructor({ channel, decide, log = () => {}, onAction = () => {}, decisionMode, now = Date.now, settleMs = DEAL_SETTLE_MS }) {
        this.channel = channel;
        this.decide = decide;
        this.log = log;
        this.onAction = onAction;
        this.decisionMode = ['model', 'fixed_accept'].includes(decisionMode) ? decisionMode : 'unknown';
        this.now = now;
        this.settleMs = settleMs;
        this.pending = null;
        this.decided = new Set();
        this.inFlight = false;
        this.recent = [];
    }

    status() {
        return { enabled: true, inFlight: this.inFlight, recent: this.recent };
    }

    record(entry) {
        const full = { at: new Date(this.now()).toISOString(), ...entry };
        this.recent = [full, ...this.recent].slice(0, MAX_RECENT);
        this.log({ type: 'trade', ...full });
        return full;
    }

    async execute(command, state, entry, isCurrent = () => true) {
        const commandId = randomUUID().replaceAll('-', '');
        const runId = Number.isSafeInteger(state?.saveSlot) && state.runId ? `${state.saveSlot}:${state.runId}` : null;
        const evidence = { ...entry, commandId, runId, visitKey: command.visitKey, quoteId: command.quoteId,
            sessionId: state?.sessionId ?? null, eventId: null };
        try {
            await this.onAction({ ...evidence, status: 'pending', at: new Date(this.now()).toISOString() });
        } catch (error) {
            if (error.code === 'CL_QUOTE_RESERVED') {
                return this.record({ ...evidence, status: 'pending', ok: false, reason: 'quote_already_submitted' });
            }
            return this.record({ ...evidence, status: 'failed', ok: false, reason: 'preflight_failed' });
        }
        let result;
        try {
            result = isCurrent() ? await this.channel.send({ ...command, commandId, runId }) : { ok: false, reason: 'deal_changed' };
        } catch {
            result = { ok: false, reason: 'channel_error' };
        }
        if (result.ok !== false && (result.ok !== true || !matchesReceipt(evidence, result))) {
            result = { ok: false, reason: 'invalid_receipt' };
        }
        const uncertain = ['invalid_receipt', 'channel_error', 'mod_not_responding'].includes(result.reason);
        const full = { ...evidence, status: result.ok ? 'succeeded' : uncertain ? 'pending' : 'failed', ok: Boolean(result.ok),
            eventId: result.ok ? result.eventId ?? null : null, reason: result.reason ?? null, cashBefore: result.cashBefore ?? null,
            cashAfter: result.cashAfter ?? null, at: new Date(this.now()).toISOString() };
        await this.onAction(full);
        return this.record(full);
    }

    /** Call after every game state poll. Judges each settled deal once. */
    async observe(state) {
        const deal = findDeal(state);
        if (!deal) {
            this.pending = null;
            return null;
        }
        if (this.pending?.key !== deal.key) {
            this.pending = { key: deal.key, since: this.now() };
            return null;
        }
        if (this.now() - this.pending.since < this.settleMs || this.inFlight || this.decided.has(deal.key)) return null;
        const pending = this.pending;
        if (this.decided.size > 500) this.decided.clear();
        this.decided.add(deal.key);
        this.inFlight = true;
        try {
            let verdict;
            try {
                verdict = await this.decide(deal);
            } catch (error) {
                return this.record({ source: 'auto', action: deal.action, itemId: deal.item.id, itemName: deal.item.name, price: deal.item.offer,
                    decision: 'error', ok: false, reason: 'decide_failed', note: String(error.message).slice(0, 120) });
            }
            if (verdict.action !== 'accept') {
                return this.record({ source: 'auto', action: deal.action, itemId: deal.item.id, itemName: deal.item.name, price: deal.item.offer,
                    decision: 'pass', ok: true, note: verdict.reason });
            }
            return await this.execute({ action: deal.action, itemId: deal.item.id, visitKey: deal.client.visitKey,
                quoteId: deal.item.quoteId, requireSingle: true }, state, {
                source: 'auto', decisionMode: this.decisionMode, action: deal.action, itemId: deal.item.id, itemName: deal.item.name,
                price: deal.item.offer, decision: 'accept', note: typeof verdict.reason === 'string' ? verdict.reason : null,
            }, () => this.pending === pending);
        } finally {
            this.inFlight = false;
        }
    }

    /** Manual test command from the local API. */
    async manual(action, itemId, state) {
        const visitKey = state?.client?.visitKey;
        const owner = action === 'buy' ? 'client' : 'player';
        const matches = (state?.items ?? []).filter(item => item.location === 'inner-counter' && item.owner === owner && (!itemId || item.id === itemId));
        const quoteId = matches.length === 1 ? matches[0].quoteId : null;
        const item = action !== 'dismiss' && quoteId ? matches[0] : null;
        const entry = { source: 'manual', decisionMode: 'manual', action, itemId: itemId ?? item?.id ?? null,
            itemName: item?.name ?? null, price: item?.offer ?? null, note: null };
        if (!visitKey || this.inFlight) return this.record({ ...entry, status: 'failed', ok: false, reason: visitKey ? 'busy' : 'no_client' });
        this.inFlight = true;
        try {
            return await this.execute({ action, itemId, visitKey, quoteId, requireSingle: !itemId }, state, entry);
        } finally {
            this.inFlight = false;
        }
    }
}
