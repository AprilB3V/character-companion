import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { extname, join, relative, sep, isAbsolute } from 'node:path';
import { loadDesktopCharacter } from './desktop-character.mjs';
import { ConversationStore } from './history-store.mjs';
import { getModelStatus } from './model-status.mjs';

async function packPortrait(pack) {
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

async function readMessage(req) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 32 * 1024) throw new Error('消息过长。');
        chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('请求格式不正确。'); }
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 4000) throw new Error('请输入 1 到 4000 字的消息。');
    return text;
}

export async function startDesktopRelay() {
    const { pack, binding, bindingKey, dataDir, relayToken } = await loadDesktopCharacter();
    const model = getModelStatus();
    const store = new ConversationStore(model.mode === 'demo' ? ':memory:' : join(dataDir, 'conversations.sqlite'));
    const portrait = await packPortrait(pack);
    const replacements = {
        __CHARACTER_NAME__: pack.template.profile.name.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
        __BINDING__: bindingKey,
        __PORTRAIT__: portrait ? '<img class="portrait" src="/portrait" alt="">' : '',
    };
    const page = (await readFile(new URL('./desktop-overlay.html', import.meta.url), 'utf8'))
        .replace(/__(?:CHARACTER_NAME|BINDING|PORTRAIT)__/g, token => replacements[token]);
    const upstream = new URL(process.env.CL_URL ?? 'http://127.0.0.1:8787');
    const port = Number(process.env.PORT ?? 8790);
    let instance = null;

    async function request(path, body, requestId) {
        const headers = { Authorization: 'Bearer ' + relayToken, 'Content-Type': 'application/json' };
        if (requestId) headers['X-Request-ID'] = requestId;
        const response = await fetch(new URL(path, upstream), {
            method: body === undefined ? 'GET' : 'POST', headers,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(path === '/v1/messages' ? 150000 : 5000),
        });
        if (!response.ok) throw new Error(`CL HTTP ${response.status}`);
        return await response.json();
    }

    async function status(showMemory) {
        try {
            instance ??= (async () => {
                const me = await request('/v1/identity/me');
                return me.instanceId ?? (await request('/v1/sessions', {})).instanceId;
            })();
            const instanceId = await instance;
            const state = await request('/v1/characters/' + encodeURIComponent(instanceId) + '/state');
            if (state.character.id !== binding.templateId) throw new Error('Kernel character changed.');
            return { connected: true, character: state.character,
                ...(showMemory ? { instanceId, memories: state.memories } : {}) };
        } catch {
            instance = null;
            return { connected: false };
        }
    }

    async function chat(req, res) {
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: '需要 JSON 消息。' });
        let text;
        try { text = await readMessage(req); } catch (error) { return send(res, 400, { error: error.message }); }
        const id = randomUUID();
        const record = { id, userText: text, assistantText: '', status: 'pending', createdAt: Date.now(), source: 'relay' };
        store.save(record);
        try {
            const result = await request('/v1/messages', { text }, id);
            if (typeof result.reply !== 'string' || !result.reply.trim()) throw new Error('Missing reply.');
            store.save({ ...record, assistantText: result.reply, status: 'complete' });
            return send(res, 200, { reply: result.reply, state: result.state });
        } catch {
            store.save({ ...record, status: 'error' });
            return send(res, 502, { error: '这条消息没有收到回复。请检查模型连接后重试。' });
        }
    }

    const server = createServer(async (req, res) => {
        const host = req.headers.host;
        if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, { error: '只接受本机访问。' });
        if (req.headers.origin && req.headers.origin !== 'http://' + host) return send(res, 403, { error: '请从本机浮窗使用此接口。' });
        const url = new URL(req.url, 'http://' + host);
        const supplied = req.headers['x-companion-binding'];
        const bound = supplied === bindingKey;
        const needsBinding = url.pathname === '/history' || url.pathname === '/api/chat';
        if (!bound && (supplied !== undefined || needsBinding)) return send(res, 409, { error: '当前角色已切换，请重新打开浮窗。' });
        try {
            if (req.method === 'GET') {
                if (url.pathname === '/overlay' || url.pathname === '/') return send(res, 200, page, 'text/html; charset=utf-8');
                if (url.pathname === '/portrait' && portrait) return send(res, 200, portrait.bytes, portrait.mime);
                if (url.pathname === '/history') return send(res, 200, { conversations: store.list(url.searchParams.get('q') ?? '') });
                if (url.pathname === '/api/status') return send(res, 200, {
                    relayPid: process.pid, binding, cl: await status(bound), asr: { ready: false, disabled: true },
                    model: bound ? model : { mode: model.mode, ready: model.ready },
                });
            }
            if (req.method === 'POST' && url.pathname === '/api/chat') return await chat(req, res);
            return send(res, 404, { error: '没有此接口。' });
        } catch {
            return send(res, 500, { error: '本地服务暂时不可用。' });
        }
    });
    server.listen(port, '127.0.0.1', () => console.log(`Desktop overlay ready at http://127.0.0.1:${port}/overlay`));
    server.on('close', () => store.close());
}
