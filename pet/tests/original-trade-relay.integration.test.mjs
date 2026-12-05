import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { loadCharacterCore } from '../launcher/character-core.mjs';

const QUESTION = '刚才是谁买了台灯？';
const FALSE_REPLY = '是我买的台灯，因为看到了底牌。';
const CHECKED = '其他操作者买入了台灯，成交价 120。';
const OWNER = { platform: 'sillytavern', platformUserId: 'jingjing-video', instanceId: 'inst-shop', boundAt: '2026-01-01' };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('original relay checks all public chat formats and both overlay reply paths before publishing attribution', { timeout: 25000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'original-trade-relay-'));
    const dbPath = join(directory, 'owner.sqlite');
    const database = new DatabaseSync(dbPath);
    database.exec('CREATE TABLE platform_identities(platform TEXT,platform_user_id TEXT,instance_id TEXT,created_at TEXT)');
    database.prepare('INSERT INTO platform_identities VALUES (?,?,?,?)').run(OWNER.platform, OWNER.platformUserId, OWNER.instanceId, OWNER.boundAt);
    const { inspectSaveFileId } = await loadCharacterCore();
    const authority = { fileId: inspectSaveFileId(dbPath), worldId: 'world_jingjing_video', templateId: 'jingjing' };
    const statePath = join(directory, 'state.json');
    const state = { schemaVersion: 1, source: 'probably-stolen', ready: true, tradeProtocol: 2, sessionId: 'reader',
        saveSlot: 1, runId: 'run-A', cash: 380, eventSequence: 1, items: [], events: [
            { id: 'reader:1', runId: '1:run-A', at: Date.now(), actor: 'external', type: 'item_bought', itemId: 'lamp', itemName: '台灯', amount: 120 },
        ], capturedAt: Date.now() };
    await writeFile(statePath, JSON.stringify(state));
    let thinkDisabled = false;
    let revokeDuringCompletion = false;
    const projections = [];
    const seenRequests = [];
    const upstream = http.createServer(async (req, res) => {
        const parts = [];
        for await (const chunk of req) parts.push(chunk);
        const input = JSON.parse(Buffer.concat(parts).toString() || '{}');
        const json = (status, body) => {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(body));
        };
        if (req.url === '/v1/identity/me') {
            const row = database.prepare('SELECT instance_id FROM platform_identities').get();
            return json(200, { ...OWNER, saveAuthority: row.instance_id === OWNER.instanceId ? authority : null });
        }
        if (req.url === '/v1/world/events') {
            projections.push(...input.events.filter(event => event.eventId.startsWith('ps-trader:')));
            return json(200, { accepted: input.events.map(event => event.eventId) });
        }
        if (req.headers.authorization === 'Bearer wrong') return json(401, { error: 'unauthorized' });
        if (input.identity && input.identity !== OWNER.platformUserId) return json(403, { error: 'identity mismatch' });
        seenRequests.push({ path: req.url, authorization: req.headers.authorization, requestId: req.headers['x-request-id'] });
        if (req.url === '/v1/think' && thinkDisabled) return json(503, {});
        if (revokeDuringCompletion && input.text === '你现在有交易权限吗？') {
            revokeDuringCompletion = false;
            await setSettings(false);
            return json(200, { reply: '自动交易已开启。我会在内柜台上自动判断报价。' });
        }
        const openAI = req.url === '/v1/chat/completions';
        const native = { instanceId: OWNER.instanceId, sessionId: 'session-A', reply: FALSE_REPLY };
        if (req.url === '/v1/think') native.thought = { decision: 'speak', emotion: 'neutral', text: FALSE_REPLY, innerOS: FALSE_REPLY };
        if (!input.stream) return json(200, openAI ? { id: 'sample', choices: [{ message: { content: FALSE_REPLY } }] } : native);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const frame = obj => res.write('data: ' + JSON.stringify(obj) + '\n\n');
        if (!openAI) {
            frame({ type: 'start' });
            if (native.thought) {
                frame({ type: 'thought_step', draft: { reason: FALSE_REPLY } });
                frame({ type: 'decided', thought: native.thought });
            }
        }
        for (const text of ['是我买的台灯', '，因为看到了底牌。']) {
            frame(openAI ? { id: 'sample', choices: [{ index: 0, delta: { content: text } }] } : { type: 'delta', text });
            await wait(15);
        }
        if (openAI) {
            frame({ id: 'sample', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
            res.end('data: [DONE]\n\n');
        } else { frame({ type: 'end', ...native }); res.end(); }
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const reserve = http.createServer();
    await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
    const port = reserve.address().port;
    await new Promise(resolve => reserve.close(resolve));
    const base = 'http://127.0.0.1:' + port;
    const settingsPath = join(directory, 'settings.json');
    const setSettings = enabled => writeFile(settingsPath, JSON.stringify({ active: { worldId: 'probably-stolen', characterId: 'jingjing' },
        ports: { relay: port }, settings: { 'probably-stolen': { 'game-actions': enabled } } }));
    await setSettings(false);
    const hookPath = join(directory, 'revoke-before-publish.mjs');
    // Inject the switch change at the exact temporary-write boundary in the isolated relay process.
    await writeFile(hookPath, `import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { join } from 'node:path';
        const write = fs.promises.writeFile;
        fs.promises.writeFile = async function(path, ...args) {
            const result = await write(path, ...args);
            if (String(path).includes('command.json.') && String(path).endsWith('.tmp')) {
                const settings = JSON.parse(fs.readFileSync(process.env.CL_TRADE_SETTINGS_PATH, 'utf8'));
                settings.settings['probably-stolen']['game-actions'] = false;
                fs.writeFileSync(process.env.CL_TRADE_SETTINGS_PATH, JSON.stringify(settings));
                fs.writeFileSync(join(process.env.JINGJING_DATA_DIR, 'revoked-at-temp'), '');
            }
            return result;
        };
        syncBuiltinESMExports();`);
    const relay = spawn(process.execPath, ['--import', pathToFileURL(hookPath).href, fileURLToPath(new URL('../jingjing-relay.mjs', import.meta.url))], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PORT: String(port), CL_URL: 'http://127.0.0.1:' + upstream.address().port, CHARACTERLIFE_API_TOKEN: 'owner',
            CHARACTER_COMPANION_HOME: directory, JINGJING_GAME_STATE_PATH: statePath, JINGJING_DATA_DIR: directory, FRONTEND_HISTORY_DIR: join(directory, 'empty'),
            JINGJING_PROACTIVE: '0', JINGJING_WORLD_TOKEN: 'world', CHARACTERLIFE_VIDEO_DB: dbPath, JINGJING_THINKING: '1',
            CL_TRADE_SETTINGS_PATH: settingsPath, JINGJING_ALLOW_MOCK: '0', DEEPSEEK_API_KEY: 'isolated-test',
            DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + upstream.address().port, JINGJING_GAME_ACTIONS: '0' },
    });
    const post = (path, input, token = 'owner') => fetch(base + path, { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-request-id': 'keep-me' }, body: JSON.stringify(input) });
    const events = [];
    const controller = new AbortController();
    let collecting;
    try {
        await Promise.race([once(relay.stdout, 'data'), once(relay, 'exit').then(() => { throw new Error('Relay failed to start'); })]);
        const response = await fetch(base + '/events?presentation=1', { signal: controller.signal });
        collecting = (async () => {
            const decoder = new TextDecoder();
            let tail = '';
            try {
                for await (const chunk of response.body) {
                    tail += decoder.decode(chunk, { stream: true });
                    const lines = tail.split('\n');
                    tail = lines.pop();
                    for (const line of lines) if (line.startsWith('data:')) events.push(JSON.parse(line.slice(5)));
                }
            } catch (error) { if (!controller.signal.aborted) throw error; }
        })();
        const routes = [
            ['/v1/chat/completions', { messages: [{ role: 'user', content: QUESTION }] }],
            ['/v1/messages', { text: QUESTION }], ['/v1/think', { inputs: [{ kind: 'speech', text: QUESTION }] }],
        ];
        for (const [path, body] of routes) {
            for (const stream of [true, false]) {
                const result = await post(path, { ...body, stream });
                assert.equal(result.status, 200);
                const raw = await result.text();
                assert.ok(raw.includes(CHECKED), raw);
                assert.doesNotMatch(raw, /底牌|是我买的台灯/);
                if (stream && path.endsWith('/completions')) assert.match(raw, /finish_reason":"stop".*\n\ndata: \[DONE\]/su);
                if (path !== '/v1/chat/completions') assert.match(raw, /session-A/u);
            }
        }
        assert.ok(projections.some(event => event.instanceId === OWNER.instanceId && event.facts.some(fact => fact.value === CHECKED)));
        assert.ok(seenRequests.every(call => call.authorization === 'Bearer owner' && call.requestId === 'keep-me'));
        const capability = { text: '你现在有交易权限吗？' };
        assert.match((await (await post('/v1/messages', capability)).json()).reply, /开关现在关着/u);
        await setSettings(true);
        const { bindingOffer } = await (await fetch(base + '/api/game/trades')).json();
        assert.equal(bindingOffer.runId, '1:run-A');
        assert.equal((await post('/api/game/bind', bindingOffer)).status, 200);
        revokeDuringCompletion = true;
        assert.match((await (await post('/v1/messages', capability)).json()).reply, /开关现在关着/u);
        assert.ok(projections.some(event => /自动交易已开启|自动买卖开着/u.test(event.summary)), 'the model started while permission was on');
        await setSettings(true);
        await writeFile(statePath, JSON.stringify({ ...state, capturedAt: Date.now(), scene: { id: 'store' },
            client: { id: 'vendor', name: '来客', visitKey: 'reader:1:run-A:1', intent: 'sell', businessComplete: false },
            items: [{ id: 'lamp', name: '台灯', owner: 'client', location: 'inner-counter', quantity: 1, offer: 120, quoteId: 'quote-lamp' }] }));
        await post('/v1/messages', capability);
        const refused = await post('/api/game/action', { action: 'buy', itemId: 'lamp' });
        assert.equal(refused.status, 409);
        assert.equal((await refused.json()).reason, 'permission_changed');
        const files = await readdir(directory);
        assert.ok(files.includes('revoked-at-temp'));
        assert.ok(!files.some(name => name.startsWith('command.json')), 'neither command nor temporary command remains');
        assert.match((await (await post('/v1/messages', capability)).json()).reply, /开关现在关着/u);
        await writeFile(statePath, JSON.stringify({ ...state, capturedAt: Date.now() - 60000 }));
        assert.match((await (await post('/v1/messages', capability)).json()).reply, /没连上/u);
        await writeFile(statePath, JSON.stringify({ ...state, capturedAt: Date.now() }));
        const query = { text: QUESTION };
        assert.equal((await post('/v1/messages', query, 'wrong')).status, 401);
        assert.equal((await post('/v1/messages', { ...query, identity: 'other' })).status, 403);
        const foreign = await (await post('/v1/messages', query, 'other-valid')).text();
        assert.ok(!foreign.includes(CHECKED) && !foreign.includes(FALSE_REPLY));
        database.prepare('UPDATE platform_identities SET instance_id=?').run('different-store');
        const mismatch = await (await post('/v1/messages', query)).text();
        assert.ok(!mismatch.includes(CHECKED) && !mismatch.includes(FALSE_REPLY));
        database.prepare('UPDATE platform_identities SET instance_id=?').run(OWNER.instanceId);
        for (const prefix of ['思考', '直答']) {
            thinkDisabled = prefix === '直答';
            const text = prefix + QUESTION;
            assert.equal((await post('/api/chat', { text, speechEndAt: Date.now() - 1800 })).status, 202);
            let done;
            for (let i = 0; i < 140 && !done; i++) {
                const user = events.find(event => event.type === 'user' && event.text === text);
                done = user && events.find(event => event.type === 'end' && event.turn === user.turn);
                if (!done) await wait(50);
            }
            assert.equal(done?.text, CHECKED);
            assert.equal(events.filter(event => event.turn === done.turn && event.type === 'delta').map(event => event.text).join(''), CHECKED);
            assert.doesNotMatch(JSON.stringify(events), /底牌|是我买的台灯/);
        }
    } finally {
        controller.abort();
        await collecting;
        const closed = once(relay, 'exit');
        relay.kill();
        await closed;
        upstream.closeAllConnections();
        await new Promise(resolve => upstream.close(resolve));
        database.close();
        await rm(directory, { recursive: true, force: true });
    }
});
