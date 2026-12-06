import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, extname, join, relative, sep, isAbsolute } from 'node:path';
import { loadDesktopCharacter } from './desktop-character.mjs';
import { ConversationStore } from './history-store.mjs';
import { getModelStatus } from './model-status.mjs';
import { servePresentation } from './presentation-http.mjs';
import { createTradeRuntime, receiptAction, tradeGrant, tradingMode, tradeSupported, TradeJournal } from './trade-context.mjs';
import { createObserver } from './observe-relay/service.mjs';
import { readNativeReply } from './native-stream.mjs';
import { observeError } from './observe-relay/input.mjs';

const COMPANION_MODULES = new Set(['/companion/app.mjs', '/companion/model.mjs', '/companion/stage.mjs', '/companion/observation-journal.mjs']);
const OBSERVE_PATH = '/api/observe';
const FRAME_PATH = OBSERVE_PATH + '/frame';
const REQUESTS_PATH = OBSERVE_PATH + '/requests';
const SHELL_OBSERVE_PATHS = new Set([OBSERVE_PATH, FRAME_PATH, REQUESTS_PATH]);
const SPRITE_MODULES = new Set(['/presentation-painter.mjs', '/presentation-model.mjs', '/presentation-contract.mjs']);
const attribute = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// The shared /companion page learns which relay and character it serves from attributes on <body>.
export function companionPage(html, { name, bindingKey, entry, entryName, figure, portrait }) {
    const data = { desk: '1', binding: bindingKey, entry: entry ?? '', 'entry-name': entryName, name, figure, portrait: portrait ? '1' : '0' };
    const attributes = Object.entries(data).map(([key, value]) => ` data-${key}="${attribute(value)}"`).join('');
    return html.replace('<body>', () => `<body${attributes}>`)
        .replace(/<title>[^<]*<\/title>/, () => `<title>${attribute(name)} · ${attribute(entryName)}</title>`);
}

async function packPortrait(pack) {
    if (pack.manifest.id === 'jingjing') {
        return { mime: 'image/png', bytes: await readFile(new URL('./assets/jingjing/neutral_closed.png', import.meta.url)) };
    }
    if (!pack.files.portrait) return null;
    const root = await realpath(pack.dir);
    const file = await realpath(pack.files.portrait);
    const path = relative(root, file);
    if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) throw new Error('Portrait is outside the character pack.');
    const mime = { '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' }[extname(file).toLowerCase()];
    if (!mime) throw new Error('Unsupported portrait format.');
    return { mime, bytes: await readFile(file) };
}

function send(res, code, payload, type = 'application/json; charset=utf-8') {
    res.writeHead(code, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    });
    res.end(typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
}

async function readBody(req, limit = 32 * 1024) {
    const chunks = [];
    let bytes = 0;
    if (Number(req.headers['content-length']) > limit) {
        req.resume();
        throw observeError(413, '消息过长。');
    }
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > limit) {
            req.resume();
            throw observeError(413, '消息过长。');
        }
        chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw observeError(400, '请求格式不正确。'); }
    if (!body || Array.isArray(body) || typeof body !== 'object') throw observeError(400, '请求格式不正确。');
    return body;
}

export async function startDesktopRelay() {
    const { pack, binding, bindingKey, dataDir, home, relayToken, readerToken } = await loadDesktopCharacter();
    const model = getModelStatus();
    const shop = binding.entry === 'probably-stolen';
    const store = new ConversationStore(model.mode === 'demo' ? ':memory:' : join(dataDir, shop ? 'shop-conversations.sqlite' : 'conversations.sqlite'));
    let game;
    if (shop) {
        if (!readerToken) throw new Error('Missing named game reader binding.');
        const { createNamedLifeGame } = await import('./named-life-game.mjs');
        game = await createNamedLifeGame({ home, saveId: binding.saveId,
            statePath: process.env.JINGJING_GAME_STATE_PATH });
    }
    const portrait = await packPortrait(pack);
    const replacements = {
        __CHARACTER_NAME__: pack.template.profile.name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
        __BINDING__: bindingKey,
        __ENTRY__: binding.entry ?? '',
        __ENTRY_NAME__: shop ? '深空当铺' : '桌面闲聊',
        __PORTRAIT__: portrait ? '<img class="portrait" src="/portrait" alt="">' : '',
    };
    const page = (await readFile(new URL('./desktop-overlay.html', import.meta.url), 'utf8'))
        .replace(/__(?:CHARACTER_NAME|BINDING|PORTRAIT|ENTRY|ENTRY_NAME)__/g, token => replacements[token]);
    // Jingjing's named lives keep her layered sprites; other packs get the portrait card.
    const sprites = pack.manifest.id === 'jingjing';
    const companion = companionPage(await readFile(new URL('./companion.html', import.meta.url), 'utf8'), {
        name: pack.template.profile.name, bindingKey, entry: binding.entry, entryName: replacements.__ENTRY_NAME__,
        figure: sprites ? 'sprites' : 'card', portrait: Boolean(portrait),
    });
    const upstream = new URL(process.env.CL_URL ?? 'http://127.0.0.1:8787');
    let port = Number(process.env.PORT ?? 8790);
    let instance = null;
    const journal = game ? new TradeJournal(join(dataDir, 'trade-actions.sqlite')) : null;
    async function tradeAccess() {
        const { scene, state, receipts } = await game.observe();
        const realModel = model.mode === 'model';
        let principal = null;
        if (scene.bound && realModel) {
            const identity = await request('/v1/identity/me');
            if (identity.entry === binding.entry && identity.saveId === binding.saveId && identity.templateId === binding.templateId) {
                principal = identity.tradePrincipal;
            }
        }
        if (principal) {
            for (const receipt of receipts) {
                if (receipt.commandId) receiptAction(receipt, journal, principal);
            }
        }
        const grant = tradeGrant(binding.saveId);
        const enabled = Boolean(grant);
        const mode = tradingMode({ enabled, connected: scene.ready, bound: scene.bound, model: realModel, supported: tradeSupported(state) });
        return { scene, state, receipts, mode: enabled && scene.bound && realModel && !principal ? 'off' : mode,
            model: realModel, principal, grant, allowed: Boolean(principal && enabled && scene.bound && realModel) };
    }
    const trader = game && createTradeRuntime({
        directory: dirname(process.env.JINGJING_GAME_STATE_PATH ?? join(home, 'probably-stolen', 'state.json')),
        journal, access: tradeAccess, mayPublish: grant => grant && tradeGrant(binding.saveId) === grant,
        model: { model: model.model, apiKey: process.env.DEEPSEEK_API_KEY,
            baseUrl: process.env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com' },
    });

    async function request(path, body, requestId, token = relayToken, signal, onDelta = () => {}) {
        const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
        if (requestId) headers['X-Request-ID'] = requestId;
        const timeout = AbortSignal.timeout(['/v1/messages', '/v1/companion/observe'].includes(path) ? 150000 : 5000);
        const response = await fetch(new URL(path, upstream), {
            method: body === undefined ? 'GET' : 'POST', headers,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (!response.ok) throw Object.assign(new Error(`CL HTTP ${response.status}`), { status: response.status });
        if (path === '/v1/messages') return readNativeReply(response, onDelta);
        return await response.json();
    }

    const streams = new Set();
    const publish = event => {
        const packet = 'data: ' + JSON.stringify(event) + '\n\n';
        for (const client of streams) {
            if (!client.write(packet)) client.destroy();
        }
    };
    const observeToken = process.env.JINGJING_OBSERVE_TOKEN;
    const digest = value => createHash('sha256').update(value).digest();
    const credential = observeToken && digest('Bearer ' + observeToken);
    const observer = binding.entry ? createObserver({
        dataDir, character: pack.manifest, conversations: store, publish,
        settingsFile: join(process.env.JINGJING_ELECTRON_DATA || join(import.meta.dirname, 'electron-data'), 'observe-settings.json'),
        async capabilities() {
            const identity = await request('/v1/identity/me').catch(() => null);
            if (!identity) return { think: false, vision: false };
            return identity.entry === binding.entry && identity.saveId === binding.saveId && identity.templateId === binding.templateId
                ? identity.observe ?? { think: false, vision: false } : null;
        },
        think: (body, signal) => request('/v1/companion/observe', body, undefined, relayToken, signal),
    }) : null;

    async function observeRoute(url, req, res) {
        const path = url.pathname;
        if (SHELL_OBSERVE_PATHS.has(path)) {
            if (req.headers.origin !== undefined) throw observeError(403, '此接口只接受外壳请求。');
            if (!timingSafeEqual(credential, digest(req.headers.authorization ?? ''))) throw observeError(401, '观察凭据无效。');
        }
        if (req.method === 'GET' && path === REQUESTS_PATH) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            res.write('retry: 2000\n\n');
            const unsubscribe = observer.subscribeRequests(event => {
                if (!res.write('data: ' + JSON.stringify(event) + '\n\n')) res.destroy();
            });
            res.once('close', unsubscribe);
            return;
        }
        if (req.method === 'POST' && [OBSERVE_PATH, FRAME_PATH, OBSERVE_PATH + '/feedback'].includes(path)) {
            if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw observeError(415, '需要 JSON 消息。');
            const body = await readBody(req, path === FRAME_PATH ? 1024 * 1024 : path === OBSERVE_PATH ? 16 * 1024 : 32 * 1024);
            if (path === FRAME_PATH) return send(res, 200, await observer.frame(body));
            if (path === OBSERVE_PATH) return send(res, 200, await observer.observe(body));
            if (typeof body.turn !== 'string' || !['ok', 'hush'].includes(body.value)) throw observeError(400, '反馈格式不正确。');
            await observer.feedback(body.turn, body.value);
            return send(res, 200, { ok: true });
        }
        const day = url.searchParams.get('day');
        if (day !== null && (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day))
            || new Date(day).toISOString().slice(0, 10) !== day)) throw observeError(400, '日期格式不正确。');
        if (req.method === 'GET') {
            if (path === OBSERVE_PATH + '/log') return send(res, 200, { entries: await observer.store.list(day ?? undefined) });
            if (path === OBSERVE_PATH + '/dream') return send(res, 200, { entries: await observer.store.dreams() });
            if (path === OBSERVE_PATH + '/interests') return send(res, 200, await observer.interests());
        }
        if (req.method === 'DELETE' && path === OBSERVE_PATH + '/log') {
            const id = url.searchParams.get('id');
            const all = url.searchParams.get('all') === '1';
            if (url.searchParams.size !== 1 || !(id || day || all)) throw observeError(400, '请选择要删除的观察记录。');
            return send(res, 200, await observer.remove({ id, day, all }));
        }
        send(res, 404, { error: '没有此接口。' });
    }

    async function status(showMemory) {
        try {
            instance ??= (async () => {
                const me = await request('/v1/identity/me');
                return { id: me.instanceId ?? (await request('/v1/sessions', {})).instanceId, entry: me.entry };
            })();
            const { id: instanceId, entry } = await instance;
            const state = await request('/v1/characters/' + encodeURIComponent(instanceId) + '/state');
            if (state.character.id !== binding.templateId) throw new Error('Kernel character changed.');
            return { connected: true, character: state.character,
                ...(showMemory ? { instanceId, memories: state.memories, namedLife: Boolean(binding.entry && entry === binding.entry) } : {}) };
        } catch {
            instance = null;
            return { connected: false };
        }
    }

    async function chat(req, res) {
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: '需要 JSON 消息。' });
        let body;
        try { body = await readBody(req); } catch (error) { return send(res, 400, { error: error.message }); }
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text || text.length > 4000) return send(res, 400, { error: '请输入 1 到 4000 字的消息。' });
        const shareAs = body.shareAs;
        if (shareAs !== undefined && (!binding.entry || shareAs !== (shop ? 'promise' : 'marker') || !(await status(true)).namedLife)) {
            return send(res, 400, { error: '当前入口无法登记这种跨入口记录。' });
        }
        const id = randomUUID();
        const record = { id, userText: text, assistantText: '', status: 'pending', createdAt: Date.now(), source: 'relay' };
        store.save(record);
        function writeEvent(event) {
            if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
            res.write('data: ' + JSON.stringify(event) + '\n\n');
        }
        observer?.chatStarted();
        try {
            if (game) {
                const { scene, mode, receipts } = await tradeAccess();
                const projection = scene.ready && scene.bound && scene.runId
                    ? { runId: scene.runId, capturedAt: scene.capturedAt, cash: scene.cash, mode, receipts: receipts.slice(-12) }
                    : { runId: null, capturedAt: null, cash: null, mode };
                await request('/v1/companion/scene', projection, undefined, readerToken);
            }
            const screen = observer && await observer.screenContext(body.observing === true).catch(() => null);
            const lookable = credential && binding.entry === 'desktop' && screen?.on && await observer.canLook().catch(() => false);
            const message = { text, ...(shareAs && { shareAs }), ...(screen && { screen }),
                ...(lookable && { lookable: true }), ...(lookable && body.stream === true && { stream: true }) };
            const stream = lookable && body.stream === true && req.headers.accept?.includes('text/event-stream');
            const onDelta = stream ? text => writeEvent({ type: 'delta', text }) : undefined;
            const controller = lookable ? new AbortController() : null;
            if (controller) {
                if (res.destroyed) controller.abort();
                else res.once('close', () => { if (!res.writableEnded) controller.abort(); });
            }
            let result = await request('/v1/messages', message, id, relayToken, controller?.signal, onDelta);
            if (lookable && typeof result.look?.ticket === 'string') {
                const { ticket } = result.look;
                const observed = await observer.requestLook(controller.signal);
                controller.signal.throwIfAborted();
                result = await request('/v1/messages', { ...message, look: { ticket, ...observed } }, id, relayToken, controller.signal, onDelta);
            }
            if (typeof result.reply !== 'string' || !result.reply.trim()) throw new Error('Missing reply.');
            store.save({ ...record, assistantText: result.reply, status: 'complete' });
            const reply = { reply: result.reply, state: result.state, replySource: result.replySource,
                ...(binding.entry && { sources: result.sources, sharedItem: result.sharedItem }) };
            if (stream) {
                writeEvent({ type: 'end', ...reply });
                return res.end();
            }
            return send(res, 200, reply);
        } catch {
            store.save({ ...record, status: 'error' });
            if (res.destroyed) return;
            const error = '这条消息没有收到回复。请检查模型连接后重试。';
            if (res.headersSent) {
                writeEvent({ type: 'error', text: error });
                return res.end();
            }
            return send(res, 502, { error });
        } finally {
            observer?.chatFinished();
        }
    }

    async function lifeAction(path, req, res) {
        if (path === '/api/life' && req.method === 'GET') {
            const { items } = await request('/v1/companion/items');
            return send(res, 200, { items, ...(game && { game: await game.inspect() }) });
        }
        if (!game || req.method !== 'POST' || !['/api/life/bind', '/api/life/receipt'].includes(path)) return send(res, 404, { error: '没有此接口。' });
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: '需要 JSON 消息。' });
        let body;
        try { body = await readBody(req); } catch (error) { return send(res, 400, { error: error.message }); }
        if (path === '/api/life/bind') return send(res, 200, { game: await game.bind(body.runId) });
        if (typeof body.eventId !== 'string' || !body.eventId || body.eventId.length > 160) return send(res, 400, { error: '请选择游戏确认的成交。' });
        const receipt = await game.receipt(body.eventId);
        const { item } = await request('/v1/companion/receipt', receipt, undefined, readerToken);
        const shared = await request('/v1/companion/share', { id: item.id });
        return send(res, 200, { item: shared.item });
    }

    const server = createServer(async (req, res) => {
        const host = req.headers.host;
        if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, { error: '只接受本机访问。' });
        const url = new URL(req.url, 'http://' + host);
        const observationRoute = url.pathname === OBSERVE_PATH || url.pathname.startsWith(OBSERVE_PATH + '/');
        if (observationRoute && (!credential || !observer)) return send(res, 404, { error: '没有此接口。' });
        if (req.headers.origin && req.headers.origin !== 'http://' + host) return send(res, 403, { error: '请从本机浮窗使用此接口。' });
        const supplied = req.headers['x-companion-binding'];
        const bound = supplied === bindingKey;
        const lifeRoute = url.pathname === '/api/life' || url.pathname.startsWith('/api/life/');
        const needsBinding = url.pathname === '/history' || url.pathname === '/api/chat' || lifeRoute
            || (observationRoute && !SHELL_OBSERVE_PATHS.has(url.pathname));
        if (!bound && (supplied !== undefined || needsBinding)) return send(res, 409, { code: 'binding-switched', error: '当前角色已切换，请重新打开浮窗。' });
        try {
            if (observationRoute) return await observeRoute(url, req, res);
            if (req.method === 'GET' && url.pathname === '/events') {
                if (url.searchParams.get('binding') !== bindingKey) return send(res, 409, { code: 'binding-switched', error: '当前角色已切换。' });
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
                res.write('retry: 2000\n\n');
                streams.add(res);
                res.on('close', () => streams.delete(res));
                return;
            }
            if (lifeRoute && binding.entry && (await status(true)).namedLife) return await lifeAction(url.pathname, req, res);
            if (req.method === 'GET') {
                if (url.pathname === '/companion' || url.pathname === '/') return send(res, 200, companion, 'text/html; charset=utf-8');
                // Legacy panel, kept for JINGJING_LEGACY_OVERLAY=1.
                if (url.pathname === '/overlay') return send(res, 200, page, 'text/html; charset=utf-8');
                if (COMPANION_MODULES.has(url.pathname)) {
                    return send(res, 200, await readFile(new URL('.' + url.pathname, import.meta.url)), 'text/javascript; charset=utf-8');
                }
                if (sprites && (SPRITE_MODULES.has(url.pathname) || url.pathname.startsWith('/assets/jingjing/')) && await servePresentation(req, res)) return;
                if (url.pathname === '/portrait' && portrait) return send(res, 200, portrait.bytes, portrait.mime);
                if (url.pathname === '/history') return send(res, 200, { conversations: store.list(url.searchParams.get('q') ?? '') });
                if (url.pathname === '/api/status') return send(res, 200, {
                    relayPid: process.pid, binding, cl: await status(bound), asr: { ready: false, disabled: true },
                    model: bound ? model : { mode: model.mode, ready: model.ready },
                });
            }
            if (req.method === 'POST' && url.pathname === '/api/chat') return await chat(req, res);
            return send(res, 404, { error: '没有此接口。' });
        } catch (error) {
            if (observationRoute && (error instanceof RangeError || [400, 401, 403, 404, 409, 413, 415].includes(error.status))) {
                return send(res, error.status ?? 400, { error: error.message });
            }
            if (lifeRoute && [400, 403, 404, 409, 422].includes(error.status)) {
                return send(res, error.status, { error: error.message.startsWith('CL HTTP') ? '当前人生不能使用这条记录。' : error.message });
            }
            return send(res, 500, { error: '本地服务暂时不可用。' });
        }
    });
    server.listen(port, '127.0.0.1', () => {
        // PORT=0 lets the OS pick a free port; the host check and trade grant use the bound one.
        port = server.address().port;
        process.env.PORT = String(port);
        console.log(`Desktop companion ready at http://127.0.0.1:${port}/companion`);
    });
    const poll = trader && setInterval(() => { void trader.poll().catch(error => console.error('Trade poll:', error.message)); }, 2000);
    poll?.unref?.();
    server.on('close', () => { clearInterval(poll); observer?.close(); journal?.close(); store.close(); });
}
