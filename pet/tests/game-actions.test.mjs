import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoTrader, COMMAND_FILE, GameCommandChannel, RESULT_FILE, buildDecisionPrompt, decideWithModel, findDeal, gameActionsEnabled } from '../game-actions.mjs';
import { GameWorldBridge } from '../game-world.mjs';

const lamp = { id: 'lamp', name: '台灯', location: 'inner-counter', owner: 'client', role: 'client_offer', quantity: 1, offer: 120 };
const state = (overrides = {}) => ({
    ready: true, sessionId: 'session', saveSlot: 1, runId: 'run-1', cash: 500, rent: 200, day: 3, scene: { id: 'store' },
    client: { id: 'scrapper', name: '拾荒者', visit: 4, visitKey: 'session:1:run-1:4', intent: 'sell', businessComplete: false },
    events: [{ type: 'item_bought', itemId: 'lamp', amount: 90 }],
    ...overrides,
    items: (overrides.items ?? [lamp, { id: 'bag', name: '包', location: 'store', owner: 'player', quantity: 1 }])
        .map(item => ({ quoteId: item.offer == null ? null : `${item.id}:${item.offer}:${item.quantity}`, ...item })),
});

test('the switch is off unless the world sets it', () => {
    assert.equal(gameActionsEnabled({}), false);
    assert.equal(gameActionsEnabled({ JINGJING_GAME_ACTIONS: '0' }), false);
    assert.equal(gameActionsEnabled({ JINGJING_GAME_ACTIONS: '1' }), true);
});

test('a deal is one priced item on the table that matches the visitor', () => {
    const deal = findDeal(state());
    assert.equal(deal.action, 'buy');
    assert.equal(deal.item.id, 'lamp');
    assert.deepEqual(deal.paid, [90], 'earlier purchase prices come from the game journal');
    assert.equal(findDeal(state({ client: { ...state().client, intent: 'buy' } })), null, 'a buying visitor does not sell us their goods');
    const radio = { id: 'radio', name: '收音机', location: 'inner-counter', owner: 'player', quantity: 1, offer: 300 };
    assert.equal(findDeal(state({ client: { ...state().client, intent: 'buy' }, items: [radio] })).action, 'sell');
    assert.equal(findDeal(state({ items: [lamp, { ...lamp, id: 'lamp2' }] })), null, 'two candidates are left to the player');
    assert.equal(findDeal(state({ items: [{ ...lamp, location: 'outer-counter' }] })), null, 'goods on the outer counter are not on the table yet');
    assert.equal(findDeal(state({ items: [{ ...lamp, offer: null }] })), null, 'no tablet price, no deal');
    assert.equal(findDeal(state({ scene: { id: 'map' } })), null);
    assert.equal(findDeal(state({ client: { ...state().client, intent: 'rent' } })), null);
    assert.equal(findDeal(state({ client: { ...state().client, businessComplete: true } })), null);
    assert.equal(findDeal(state({ ready: false })), null);
    assert.notEqual(findDeal(state()).key, findDeal(state({ items: [{ ...lamp, offer: 100 }] })).key, 'a new price is a new deal');
});

test('the decision prompt carries the facts and the appraisal', () => {
    const deal = findDeal(state({ items: [{ ...lamp, features: [{ category: 'C', label: '纯净水', actual: '鬼水', match: false, overstated: true }] }] }));
    const prompt = buildDecisionPrompt(deal);
    const facts = JSON.parse(prompt.user);
    assert.equal(facts.平板价格, 120);
    assert.equal(facts.现金, 500);
    assert.match(facts.鉴定, /纯净水 → 实际 鬼水（标签夸大）/);
    assert.match(prompt.system, /只输出 JSON/);
});

test('the model verdict is read as accept or pass', async () => {
    const reply = content => async () => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });
    const deal = findDeal(state());
    const model = { baseUrl: 'http://m/v1/', apiKey: 'k', model: 'x' };
    assert.deepEqual(await decideWithModel(deal, { ...model, fetchImpl: reply('{"action":"accept","reason":"便宜"}') }), { action: 'accept', reason: '便宜' });
    assert.equal((await decideWithModel(deal, { ...model, fetchImpl: reply('```json\n{"action":"buy now"}\n```') })).action, 'pass', 'anything else is a pass');
    await assert.rejects(decideWithModel(deal, { ...model, fetchImpl: async () => ({ ok: false, status: 500 }) }));
});

test('the trader waits for a settled deal, judges it once, and records the outcome', async () => {
    let clock = 0;
    const sent = [];
    const logged = [];
    const actions = [];
    const verdicts = [{ action: 'accept', reason: '划算' }];
    const trader = new AutoTrader({
        onAction: entry => actions.push(entry),
        decisionMode: 'model',
        channel: { send: async command => {
            assert.equal(actions.at(-1).status, 'pending');
            sent.push(command);
            return { ok: true, id: command.commandId, action: command.action, itemId: command.itemId, runId: command.runId,
                eventId: 'session:4', itemName: '台灯', price: 120, cashBefore: 500, cashAfter: 380 };
        } },
        decide: async () => verdicts.shift() ?? { action: 'pass', reason: '再看看' },
        log: entry => logged.push(entry),
        now: () => clock,
        settleMs: 3000,
    });
    assert.equal(await trader.observe(state()), null, 'first sight only starts the settle timer');
    clock = 2000;
    assert.equal(await trader.observe(state()), null);
    clock = 3500;
    const done = await trader.observe(state());
    assert.equal(done.decision, 'accept');
    assert.equal(done.ok, true);
    assert.equal(done.cashAfter, 380);
    assert.match(done.commandId, /^[a-f0-9]{32}$/);
    assert.deepEqual(sent, [{ action: 'buy', itemId: 'lamp', visitKey: state().client.visitKey, quoteId: 'lamp:120:1',
        requireSingle: true, runId: '1:run-1', commandId: done.commandId }]);
    assert.deepEqual(actions.map(row => [row.status, row.eventId, row.commandId, row.sessionId, row.decisionMode, row.note]), [
        ['pending', null, done.commandId, 'session', 'model', '划算'],
        ['succeeded', 'session:4', done.commandId, 'session', 'model', '划算'],
    ]);
    clock = 9000;
    assert.equal(await trader.observe(state()), null, 'the same deal is never judged twice');
    assert.equal(sent.length, 1);
    const cheaper = state({ items: [{ ...lamp, offer: 100 }] });
    await trader.observe(cheaper);
    clock = 13000;
    const passed = await trader.observe(cheaper);
    assert.equal(passed.decision, 'pass');
    assert.equal(sent.length, 1, 'a pass sends nothing');
    assert.deepEqual(logged.map(entry => [entry.type, entry.decision]), [['trade', 'accept'], ['trade', 'pass']]);
    assert.equal(trader.status().recent[0].decision, 'pass', 'newest first');
});

test('a failing model never trades', async () => {
    let clock = 0;
    const sent = [];
    const trader = new AutoTrader({ channel: { send: async c => { sent.push(c); return { ok: true }; } }, decide: async () => { throw new Error('timeout'); }, now: () => clock, settleMs: 0 });
    await trader.observe(state());
    clock = 1;
    const entry = await trader.observe(state());
    assert.equal(entry.reason, 'decide_failed');
    assert.equal(sent.length, 0);
});

test('manual receipts must match the submitted action, item, quote, settlement, run and session', async () => {
    const results = [
        { ok: true }, { ok: true, id: 'another' }, { ok: true, runId: '9:another' },
        { ok: true, runId: '1:run-1', eventId: 'elsewhere:3' }, { ok: true, action: 'sell' },
        { ok: true, itemId: 'radio' }, { ok: true, price: 98 }, { ok: true, cashAfter: 390 },
        { ok: false, reason: 'not_completed' },
    ];
    const rows = [];
    const trader = new AutoTrader({ onAction: row => rows.push(row),
        channel: { send: async command => ({ id: command.commandId, action: 'buy', itemId: 'lamp',
            price: 120, cashBefore: 500, cashAfter: 380, ...results.shift() }) } });
    for (const expected of ['succeeded', ...Array(results.length - 1).fill('failed')]) {
        const row = await trader.manual('buy', 'lamp', state());
        assert.equal(row.status, expected);
        assert.equal(row.eventId, null);
        assert.equal(row.decisionMode, 'manual');
        assert.equal(row.note, null);
        assert.equal(row.action, 'buy');
        assert.equal(row.itemId, 'lamp');
        assert.equal(row.price, 120);
        assert.equal(rows.at(-2).status, 'pending');
        assert.equal(rows.at(-2).commandId, row.commandId);
    }
});

test('failure to record a pending command prevents submission', async () => {
    const trader = new AutoTrader({ onAction: () => { throw new Error('permission revoked'); },
        channel: { send: () => assert.fail('must retain pending record before sending') } });
    const result = await trader.manual('buy', 'lamp', state());
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'preflight_failed');
});

test('the file bridge preserves the exact quote and a pending verdict cannot follow a new visitor', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'game-quote-'));
    try {
        const statePath = join(dir, 'state.json');
        const bridge = new GameWorldBridge({ statePath, send: async () => {} });
        const raw = { ...state(), schemaVersion: 1, source: 'probably-stolen', sessionId: 'session', saveSlot: 1, capturedAt: Date.now(), events: [] };
        await writeFile(statePath, JSON.stringify(raw));
        await bridge.poll();
        const snapshot = bridge.snapshot();
        assert.equal(findDeal(snapshot).item.offer, 120);
        assert.equal(snapshot.tradeProtocol, 1, 'legacy offers expose the original trade command protocol');
        let finish;
        const trader = new AutoTrader({ settleMs: 0, decide: () => new Promise(resolve => { finish = resolve; }),
            channel: { send: () => assert.fail('changed deal reached command.json') } });
        await trader.observe(snapshot);
        const deciding = trader.observe(snapshot);
        await trader.observe({ ...snapshot, client: { ...snapshot.client, visitKey: 'session:1:run-1:5' } });
        finish({ action: 'accept' });
        assert.equal((await deciding).reason, 'deal_changed');
        assert.equal(findDeal(state({ items: [{ ...lamp, quoteId: null }] })), null);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the command channel hands one command to the mod and reads its answer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'game-actions-'));
    try {
        const channel = new GameCommandChannel({ dir, timeoutMs: 2000, pollMs: 20 });
        // Minimal stand-in for the mod: pick up command.json, delete it, answer with the same id.
        let stop = false;
        const mod = (async () => {
            while (!stop) {
                await new Promise(resolve => setTimeout(resolve, 15));
                const path = join(dir, COMMAND_FILE);
                if (!existsSync(path)) continue;
                const command = JSON.parse(await readFile(path, 'utf8'));
                await rm(path);
                await writeFile(join(dir, `${RESULT_FILE}.tmp`), JSON.stringify({ id: command.id, action: command.action, itemId: command.itemId, ok: true, issuedAt: command.issuedAt }));
                await rename(join(dir, `${RESULT_FILE}.tmp`), join(dir, RESULT_FILE));
            }
        })();
        const result = await channel.send({ action: 'buy', itemId: 'lamp' });
        stop = true;
        await mod;
        assert.equal(result.ok, true);
        assert.equal(result.itemId, 'lamp');
        assert.ok(result.issuedAt > 0, 'the command carries its issue time for the mod to check');
        assert.deepEqual(await channel.send({ action: 'steal' }), { ok: false, action: 'steal', reason: 'unknown_action' });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('an unanswered command is withdrawn so it never runs later', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'game-actions-'));
    try {
        const channel = new GameCommandChannel({ dir, timeoutMs: 150, pollMs: 20 });
        const result = await channel.send({ action: 'dismiss' });
        assert.equal(result.reason, 'mod_not_responding');
        assert.equal(existsSync(join(dir, COMMAND_FILE)), false);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
