import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { claimNamedLifeOwner } from './named-life-owner.mjs';
import { desktopOwnerSubject } from './desktop-character.mjs';
import { checkedCapability, checkedTradeReply, isCapabilityQuestion, isTradeHistory, playerTradeMention, selectActions } from './trade-reply.mjs';
import { actionSentence, capabilityText, ownerKey, receiptAction, tradePermission, TRADE_RULE, TradeJournal } from './trade-context.mjs';

const STATE_KEY = 'companion.named-life.v1';
const SHOP = 'probably-stolen';
const MAX_SCENE_AGE_MS = 15_000;
const MAX_HISTORY = 12;
const MAX_BODY_BYTES = 16_384;
const ALL = Number.MAX_SAFE_INTEGER;

function fail(status, message) {
    throw Object.assign(new Error(message), { status });
}

function field(value, limit = 160) {
    if (typeof value !== 'string' || !value.trim() || value.length > limit) fail(400, '资料格式有误。');
    return value.trim();
}

const TRANSACTION_VERB = /转[个一]?单|转账|下单|付[了款钱]|操作游戏|成交|买|卖|支付|收款/u;
const DIRECT_REQUEST = /请(?:你)?|帮我|替我|给我|直接|现在|能否|能不能/u;
const UNSUPPORTED_REPLY = '我没法确认这笔操作是我完成的。';
const ABOUT_A_TRANSACTION = /(?:举例|引用|怎么说|解释|翻译|这句话|怎么[买卖]|怎么操作|说说|谈谈|看看|看一下|查一下|上回|上次|以前|昨天|回忆|划算|值不值|值多少|多少钱|报价如何|价格如何|合适吗|合算|建议|估价|该不该)/u;

async function readBody(req, limit = MAX_BODY_BYTES) {
    let length = 0;
    const parts = [];
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) fail(415, '需要 JSON。');
    for await (const part of req) {
        length += part.length;
        if (length > limit) fail(413, '内容过长。');
        parts.push(part);
    }
    let value;
    try { value = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { fail(400, '需要 JSON 对象。'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, '需要 JSON 对象。');
    return value;
}

function receiptFrom(body) {
    const runId = field(body.runId);
    const readerSession = field(body.readerSession);
    const readerSeq = body.readerSeq;
    const eventId = field(body.eventId, 225);
    if (!Number.isSafeInteger(readerSeq) || readerSeq < 1 || eventId !== 'ps-event:' + readerSession + ':' + readerSeq ||
        !['item_bought', 'item_sold'].includes(body.type) || !Number.isSafeInteger(body.amount) || body.amount < 0) {
        fail(400, '需要属于本局的有效游戏成交回调。');
    }
    return { runId, eventId, readerSession, readerSeq, type: body.type, itemName: field(body.itemName), amount: body.amount,
        ...(body.commandId && { commandId: field(body.commandId, 64), itemId: field(body.itemId, 64) }),
        ...(body.operator === 'external' && { operator: 'external' }) };
}

function resolveOwner(runtime, subject) {
    const owner = runtime.identityService.resolveOrCreate(subject.platform, subject.platformUserId).instance;
    return { life: runtime.runtimeManager.get(owner.id) };
}

function initialState(workspace) {
    // Existing named desktop lives had one verified principal and no game reader.
    const items = workspace.memory.list({ limit: ALL }).map(memory => ({
        id: memory.id, kind: 'memory', sourceRef: memory.sourceRef || memory.id, sourceWorld: 'desktop', shared: false,
    }));
    for (const promise of workspace.motivation.commitments()) {
        const candidates = items.filter(row => {
            const memory = workspace.memory.get(row.id);
            return row.kind === 'memory' && memory.tags.includes('promise') && memory.content === promise.text &&
                (promise.sourceRef ? row.sourceRef === promise.sourceRef : memory.createdAtSim === promise.madeAtSim);
        });
        const item = candidates.length === 1 ? candidates[0] : null;
        if (item) Object.assign(item, { kind: 'promise', promiseId: promise.id });
        else items.push({ id: promise.id, promiseId: promise.id, kind: 'promise', sourceWorld: 'desktop',
            sourceRef: promise.sourceRef || promise.id, shared: false });
    }
    return { items, turns: { desktop: [], [SHOP]: [] }, runId: null };
}

export function createNamedLifeHost({ core, runtime, pack, binding, relayToken, readerToken, bridgeToken, port, guard, seedText = '' }) {
    const entry = binding.entry;
    if (!['desktop', SHOP].includes(entry) || (entry === SHOP && binding.characterId !== 'jingjing') || !binding.saveId ||
        !relayToken || (entry === SHOP && (!readerToken || readerToken === relayToken))) throw new Error('命名人生入口配置不完整。');
    if (runtime.db.filePath !== ':memory:' && !guard) fail(409, '请先验证此人生的权威存档登记。');
    if (guard && guard.saveId !== binding.saveId) fail(409, '人生登记与所选人生不符。');
    const subject = desktopOwnerSubject(binding.saveId);
    if (!guard) core.inspectSaveOwner(runtime.db, subject);
    const { life, nonce } = guard ? claimNamedLifeOwner(guard, runtime, () => resolveOwner(runtime, subject)) : resolveOwner(runtime, subject);
    const { workspace, instanceId } = life;
    const principal = ownerKey(binding.saveId, nonce, instanceId);
    const generic = binding.characterId !== 'jingjing';
    const bridgeIdentity = generic && guard && bridgeToken && entry === 'desktop' ? {
        characterId: binding.characterId, saveId: binding.saveId, instanceId, templateId: pack.template.id,
        templateVersion: pack.template.version, templateHash: pack.template.contentHash, fileId: runtime.db.fileId,
        platform: subject.platform, platformUserId: subject.platformUserId, worldId: subject.worldId,
        modelId: core.packModelId(pack.manifest), entry: 'dsh-cl',
    } : null;
    const journal = guard && !generic ? new TradeJournal(join(dirname(guard.dbPath), 'trade-actions.sqlite')) : null;
    let liveTrade = null;
    const manager = runtime.runtimeManager;
    const thread = 'companion/' + entry + '/' + binding.saveId;
    const desktopSessionId = manager.ensureSession(life, thread);
    let state = workspace.extensionState(STATE_KEY);
    if (!state) {
        state = initialState(workspace);
        workspace.setExtensionState(STATE_KEY, state);
        manager.saveSnapshot(life);
    }
    function worldObservation(text, ref, facts, events = []) {
        const percept = workspace.observation.append({ source: 'world', from: 'ps_reader', atSim: runtime.clock.nowSim(), ref, text, facts, events });
        workspace.situation.apply(percept);
    }
    let healthy = true;
    const commit = change => {
        try {
            return runtime.db.transaction(() => {
                const result = change();
                workspace.setExtensionState(STATE_KEY, state);
                manager.saveSnapshot(life);
                return result;
            });
        } catch (error) {
            // A rollback restores SQLite; a partially changed workspace must be reopened.
            healthy = false;
            throw error;
        }
    };
    function view(row) {
        const memory = workspace.memory.get(row.id);
        const promise = row.promiseId && workspace.motivation.get(row.promiseId);
        if ((!memory || memory.deletedAtSim !== null) && !promise) return null;
        const frozen = row.action?.commandId && row.action.principal === principal && row.action.runId === row.receipt?.runId
            && row.action.eventId === row.receipt.eventId && row.action.commandId === row.receipt.commandId;
        const action = row.receipt && (frozen ? row.action : receiptAction(row.receipt, journal, principal));
        if (!frozen && action?.commandId) {
            // A result can arrive after the first observation. Retain the verified attribution in the life snapshot.
            commit(() => { row.action = action; });
        }
        return { id: row.id, kind: row.kind, sourceWorld: row.sourceWorld, sourceRef: row.sourceRef,
            shared: row.shared, text: action ? actionSentence(action) : promise?.text ?? memory.content, ...(promise && { status: promise.status }),
            ...(action && { runId: row.receipt.runId, action }) };
    }
    const visible = (channel = entry) => state.items.filter(row => row.shared || row.sourceWorld === channel).map(view).filter(Boolean);
    const status = () => ({ character: { id: pack.template.id, name: pack.template.profile.name },
        memories: visible().filter(item => workspace.memory.get(item.id)?.deletedAtSim === null).length, instanceId });
    function storeItem({ kind, text, sourceRef, shared = false, receipt, promiseId, input, channel = entry }) {
        const title = { receipt: '游戏成交', promise: '玩家约定', marker: '玩家留下的标记', memory: '聊天记录' }[kind];
        const memory = workspace.writeMemory(input ?? { title, content: text, kind: 'episodic', status: 'fact',
            origin: receipt ? 'runtime_event' : 'user_message', salience: 0.8, tags: receipt ? ['world'] : [] },
            receipt || !input ? core.RUNTIME_ACTOR : core.CONVERSATION_ACTOR, sourceRef);
        if (!memory.written || !memory.entryId) return null;
        const row = { id: memory.entryId, sourceWorld: channel, sourceRef, kind, shared, ...(receipt && { receipt }), ...(promiseId && { promiseId }) };
        state.items.push(row);
        return row;
    }
    function checkRun(runId) {
        if (state.runId && state.runId !== runId) fail(409, '本局与所选人生的当铺绑定不符。');
    }
    function receive(body) {
        const receipt = receiptFrom(body);
        checkRun(receipt.runId);
        const prior = state.items.find(item => item.kind === 'receipt' && item.sourceRef === receipt.eventId);
        if (prior) {
            if (JSON.stringify(prior.receipt) !== JSON.stringify(receipt)) fail(409, '同一回执内容有冲突。');
            const item = view(prior);
            if (!item) fail(409, '这笔经历已从记忆中移除。');
            return { item };
        }
        return commit(() => {
            state.runId ??= receipt.runId;
            const text = receipt.type === 'item_bought' ? '游戏成交：买入' + receipt.itemName + '，支付 ' + receipt.amount
                : '游戏成交：卖出' + receipt.itemName + '，收款 ' + receipt.amount;
            worldObservation(text, receipt.eventId, [{ key: 'runId', value: receipt.runId }], [receipt.type]);
            const action = receiptAction(receipt, journal, principal);
            const row = storeItem({ kind: 'receipt', text, sourceRef: receipt.eventId, receipt });
            if (!row) fail(409, '这笔经历未能登记。');
            row.action = action;
            return { item: view(row) };
        });
    }
    function updateScene(body) {
        liveTrade = null;
        worldObservation('当铺现场未知', null, [{ key: 'reset', value: true }, { key: 'ready', value: false }]);
        if (body.runId === null && body.capturedAt === null && body.cash === null) {
            liveTrade = { mode: body.mode === 'unbound' ? 'unbound' : 'disconnected', at: Date.now(), actions: [] };
            return { scene: null };
        }
        const runId = field(body.runId);
        checkRun(runId);
        const age = Date.now() - body.capturedAt;
        if (!Number.isSafeInteger(body.capturedAt) || age < 0 || age > MAX_SCENE_AGE_MS || !Number.isFinite(body.cash)) {
            fail(422, '读档现场未知或已失效。');
        }
        if (!state.runId) commit(() => { state.runId = runId; });
        const scene = { runId, capturedAt: body.capturedAt, cash: body.cash };
        const receipts = (body.receipts ?? []).slice(-12).map(receiptFrom);
        if (receipts.some(receipt => receipt.runId !== runId)) fail(409, '回执不属于当前局。');
        const actions = receipts.map(receipt => receiptAction(receipt, journal, principal));
        const unfinished = journal?.recent(principal, runId).filter(row => row.source === 'auto' && ['pending', 'failed'].includes(row.status)) ?? [];
        liveTrade = { at: body.capturedAt, mode: ['auto', 'off', 'unverified', 'noModel'].includes(body.mode) ? body.mode : 'off',
            actions: [...actions, ...unfinished].slice(-20) };
        worldObservation('读取器更新当铺账面', runId + ':' + body.capturedAt,
            [{ key: 'ready', value: true }, ...Object.entries(scene).map(([key, value]) => ({ key, value }))]);
        return { scene };
    }
    function share(body) {
        const row = state.items.find(item => item.id === field(body.id) && item.sourceWorld === entry);
        if (!row || !view(row)) fail(404, '当前入口没有这条经历。');
        if (!row.shared) commit(() => { row.shared = true; });
        return { item: view(row) };
    }
    function dialoguePlan(text, items, signals, mode, lines, capabilityOnly, channel) {
        const capabilities = generic ? (channel === 'dsh-cl' ? '当前在 DSH 聊天，只有玩家同意分享的桌面记录可用。' : '当前在桌面聊天。') : entry === SHOP
            ? '当铺当前能力：' + capabilityText(mode) + ' 当前数字只看本轮现场。'
            : '你在桌面闲聊，只能聊天与回忆获准带回的资料。无法转单、买卖、控制游戏或查看实时库存与余额。';
        const behavior = workspace.behaviorContext();
        // Activity labels can contain private text from another application, including old saves.
        const decision = core.decideForMessage(signals, { ...behavior, dynamic: { ...behavior.dynamic,
            activity: { ...behavior.dynamic.activity, busyUntilSim: null, label: '' } } });
        let system = core.buildSystemPrompt({ profile: pack.template.profile, decision,
            capabilityNote: core.CAPABILITY_NOTE + '\n' + capabilities + (generic ? '' : '\n' + TRADE_RULE
                + ' 回答某一笔的经手人、结果或理由时，从宿主核对的交易陈述中选择对应句子原样作答。没有对应记录就说明未知。'), memoryCapture: 'relaxed' });
        if (capabilityOnly) {
            system += '\n本轮只问当前交易能力。JSON 的 reply 填写本轮能力说明，不举历史交易、余额或旧聊天为例。';
        } else if (isTradeHistory(text) && lines.length) {
            system += '\n本轮是核对账单。按前面的 JSON 格式回答；reply 只选资料中能回答问题的完整交易陈述，逐字复制，保留主语、金额和原始判断。不加开场白、推测或个人评语。';
        }
        const nowSim = runtime.clock.nowSim();
        const memories = items.map(item => {
            const stored = workspace.memory.get(item.id);
            return { ...(stored ?? { id: item.id, title: '约定', kind: 'episodic', trust: 'trusted', status: 'fact', createdAtSim: nowSim }),
                content: item.text + (item.status ? '（约定状态 ' + item.status + '）' : '') + '〔' + item.sourceWorld + ' · ' + item.sourceRef + '〕' };
        });
        const history = capabilityOnly ? [] : (state.turns[channel] ?? []).flatMap(turn => [{ role: 'user', content: turn.text }, { role: 'assistant', content: turn.reply }]);
        const data = [];
        if (lines.length) data.push('核对的交易陈述（每行一笔）\n' + lines.join('\n'));
        if (seedText) data.push('本次人生的初始人格倾向：' + seedText);
        if (capabilityOnly) data.push('本轮能力说明：' + capabilityText(mode));
        else if (entry === SHOP) {
            const facts = workspace.situation.current().facts;
            const age = Date.now() - facts.capturedAt;
            data.push(facts.ready && facts.runId === state.runId && age >= 0 && age <= MAX_SCENE_AGE_MS
                ? '当前读档现场：' + JSON.stringify({ runId: facts.runId, capturedAt: facts.capturedAt, cash: facts.cash }) : '当前游戏现场未知。');
        }
        const query = data.length ? text + '\n\n【宿主核对资料】\n' + data.join('\n') : text;
        const terms = core.tokenize(text);
        const ranked = memories.toReversed().sort((a, b) =>
            core.lexicalOverlap(terms, core.tokenize(b.content)) - core.lexicalOverlap(terms, core.tokenize(a.content)));
        const plan = new core.ContextManager({ memoryLimit: 12, memoryBudgetChars: 3000 }).plan({
            protectedSystem: system, memories: ranked, history, userText: query, nowSim,
        });
        if (!plan.fits) fail(422, '当前资料超出回复预算，请缩短消息。');
        return plan;
    }
    async function chat(body, requestId, channel = entry) {
        const text = field(body.text, 4000);
        const kind = body.shareAs ?? null;
        if (kind !== null && kind !== (entry === SHOP ? 'promise' : 'marker')) fail(400, '当前入口不支持这项登记。');
        const id = field(requestId ?? randomUUID(), 128);
        const fingerprint = createHash('sha256').update(JSON.stringify([text, kind])).digest('hex');
        const sourceRef = 'chat:' + channel + ':' + id;
        const seen = (state.turns[channel] ?? []).find(turn => turn.id === id);
        if (seen && seen.fingerprint !== fingerprint) fail(409, '同一消息编号的内容有冲突。');
        if (seen) return { reply: seen.reply, replySource: seen.replySource, sessionId: seen.sessionId, instanceId, sources: seen.sources, state: status(),
            ...(seen.sharedId && { sharedItem: view(state.items.find(row => row.id === seen.sharedId)) }) };
        const existing = state.items.find(row => row.sourceRef === sourceRef);
        if (existing) fail(409, '这条消息已经登记，早期回合已归档。');
        const items = visible(channel);
        const sessionId = channel === entry ? desktopSessionId : manager.ensureSession(life, 'companion/' + channel + '/' + binding.saveId);
        const signals = core.analyzeMessage(text, pack.template.profile);
        let reply;
        let replySource = 'host';
        let writes = [];
        let proposals = [];
        const historical = !generic && isTradeHistory(text);
        const capabilityOnly = !generic && isCapabilityQuestion(text) && !historical;
        const asksToAct = !generic && ((DIRECT_REQUEST.test(text) && TRANSACTION_VERB.test(text) && !ABOUT_A_TRANSACTION.test(text)
            && !historical && !capabilityOnly) ||
            /^(?:转单|转个单|替我成交)[吧。！! ]*$/u.test(text));
        let blocked = signals.contentBoundaryRisk !== 'none' || asksToAct;
        if (kind && (blocked || signals.injectionMarkers.length || signals.mentionsSystemAuthority ||
            (kind === 'promise' && signals.intents.includes('reported_history')))) fail(422, '这条消息不适合登记，请明确写下自己的约定或标记。');
        let sources = [];
        if (signals.contentBoundaryRisk !== 'none') reply = '这个话题我想停一下，我们换个话题吧。';
        else if (asksToAct) reply = entry === SHOP ? capabilityText(currentMode()) + ' 我没法从聊天里下单。' : '我在桌面只能和你聊，没法替你转单或操作游戏。';
        else {
            const live = entry === SHOP && currentMode() !== 'disconnected' ? liveTrade?.actions ?? [] : [];
            const local = entry === SHOP ? journal?.history(principal, state.runId, text) ?? [] : [];
            const records = [...local, ...items.filter(item => item.action).map(item => item.action), ...live];
            const relevant = selectActions(records, text);
            const lines = [...new Set(relevant.map(actionSentence))];
            const mode = currentMode();
            const plan = dialoguePlan(text, capabilityOnly ? [] : items, signals, mode, capabilityOnly ? [] : lines, capabilityOnly, channel);
            const request = { system: plan.system, messages: plan.messages, temperature: historical || capabilityOnly ? 0 : 0.7, maxTokens: 0, jsonMode: true };
            let output = await runtime.provider.complete(request);
            if (!output.text?.trim()) {
                output = await runtime.provider.complete({ ...request, temperature: 0, system: request.system + '\n请输出含有非空 reply 字符串的 JSON 对象。' });
            }
            const parsed = core.parseEnvelope(output.text);
            reply = parsed.envelope?.reply?.trim() || (!parsed.error && parsed.fallbackText?.trim());
            replySource = 'model';
            if (!reply && capabilityOnly) { reply = capabilityText(mode); replySource = 'host'; }
            if (!reply) fail(502, '模型未返回可用回复。');
            const displayMode = mode === 'auto' && process.env.CL_TRADE_SETTINGS_PATH && !tradePermission(binding.saveId) ? 'off' : mode;
            const promptItems = items.filter(item => plan.promptMemoryIds.includes(item.id));
            const playerMention = historical && !relevant.length
                ? playerTradeMention(text, promptItems.filter(item => item.kind === 'marker').map(item => item.text)) : null;
            const verified = playerMention ?? (generic ? reply : capabilityOnly ? checkedCapability(reply, displayMode) : checkedTradeReply(reply, text, relevant, UNSUPPORTED_REPLY));
            if (playerMention || verified !== reply) {
                blocked = true;
                reply = verified;
                replySource = 'host';
                if (kind) fail(422, '回复未获执行回执，本次没有登记分享条目。');
            } else {
                writes = parsed.envelope?.memoryWrites ?? [];
                proposals = parsed.envelope?.proposals ?? [];
            }
            sources = promptItems.map(({ id, sourceRef, sourceWorld }) => ({ id, sourceRef, sourceWorld }));
        }
        return commit(() => {
            let sharedItem;
            workspace.observation.append({ source: 'user', from: channel, text, ref: sourceRef, atSim: runtime.clock.nowSim(),
                events: signals.intents.map(intent => 'intent:' + intent), facts: [] });
            if (!blocked) {
                const before = new Set(workspace.memory.list({ limit: ALL }).map(item => item.id));
                const promises = new Set(workspace.motivation.commitments().map(item => item.id));
                workspace.submitProposals(proposals, core.CONVERSATION_ACTOR, { source: sourceRef });
                workspace.decide(signals);
                const promiseText = kind === 'promise' ? signals.promiseText || text : kind === 'marker' ? null : signals.promiseText;
                workspace.observeTurn({ ...signals, promiseText }, text, sourceRef);
                const promise = workspace.motivation.commitments().find(item => !promises.has(item.id));
                for (const memory of workspace.memory.list({ limit: ALL })) {
                    if (before.has(memory.id)) continue;
                    const isPromise = promise && memory.sourceRef === sourceRef && memory.tags.includes('promise') && memory.content === promise.text;
                    const row = { id: memory.id, kind: isPromise ? 'promise' : 'memory', sourceWorld: channel, sourceRef,
                        shared: !!isPromise && kind === 'promise', ...(isPromise && { promiseId: promise.id }) };
                    state.items.push(row);
                    if (row.shared) sharedItem = view(row);
                }
                if (kind === 'promise' && !sharedItem) fail(409, '这项约定未能登记。');
            }
            if (kind === 'marker') {
                const row = storeItem({ kind, text, sourceRef, shared: true, channel });
                if (!row) fail(409, '标记未能登记。');
                sharedItem = view(row);
            }
            if (!blocked && !sharedItem && !signals.promiseText) {
                for (const write of writes.slice(0, 3)) {
                    if (write.title.length > 160 || write.content.length > 1200) continue;
                    storeItem({ kind: 'memory', text: write.content, sourceRef, channel, input: { ...write,
                        origin: write.kind === 'user' ? 'user_message' : 'character_message' } });
                }
            }
            const turns = state.turns[channel] ??= [];
            turns.push({ id, text, fingerprint, reply, replySource, sessionId, sources, sharedId: sharedItem?.id });
            if (turns.length > MAX_HISTORY) turns.shift();
            runtime.persistence.countTurns(sessionId);
            workspace.audit.append('turn', 'conversation', blocked ? '入口能力或内容边界已拦截' : '命名人生完成对话',
                { sourceRef, entry: channel, sessionId, sources: sources.map(item => item.id) });
            return { reply, replySource, sessionId, instanceId, sources, state: status(), ...(sharedItem && { sharedItem }) };
        });
    }
    function currentMode() {
        if (entry !== SHOP) return 'desktop';
        return liveTrade && Date.now() - liveTrade.at <= MAX_SCENE_AGE_MS ? liveTrade.mode : 'disconnected';
    }
    async function route(req) {
        const path = req.url;
        if (req.method === 'GET' && (path === '/healthz' || path === '/health')) return { ok: healthy, service: 'characterlife' };
        if (!healthy) fail(503, '请重新打开人生存档。');
        if (bridgeIdentity && req.headers.authorization === 'Bearer ' + bridgeToken) {
            if (core.inspectSaveFileId(guard.dbPath) !== bridgeIdentity.fileId) fail(409, '活动服务不再持有所选存档。');
            if (req.method === 'GET' && path === '/v1/identity/me') return bridgeIdentity;
            if (req.method === 'GET' && path === '/v1/models') return core.buildModelsResponse({ models: [{ id: bridgeIdentity.modelId }] });
            if (req.method !== 'POST' || path !== '/v1/chat/completions') fail(403, '聊天桥只可使用选定人生的聊天接口。');
            const body = await readBody(req, 256 * 1024);
            if (body.model !== bridgeIdentity.modelId) fail(409, '模型与绑定的角色模板不符。');
            const { userText } = core.extractFromChatRequest(body);
            const prefix = '带回桌面：';
            const share = userText.startsWith(prefix);
            const result = await manager.withLock(instanceId, () => {
                if (!healthy) fail(503, '请重新打开人生存档。');
                return chat({ text: share ? userText.slice(prefix.length) : userText, ...(share && { shareAs: 'marker' }) }, req.headers['x-request-id'], 'dsh-cl');
            });
            const completion = { model: bridgeIdentity.modelId, reply: result.reply };
            if (body.stream === true) return { chunks: core.buildSSEChunks(completion) };
            return core.buildChatCompletionResponse({ ...completion, promptTokens: 0, completionTokens: 0 });
        }
        const readerPath = ['/v1/companion/receipt', '/v1/companion/scene'].includes(path);
        if (readerPath && entry !== SHOP) fail(404, '当前入口没有此功能。');
        const credential = readerPath ? readerToken : relayToken;
        if (req.headers.authorization !== 'Bearer ' + credential) fail(401, '入口凭据无效。');
        if (req.method === 'GET') {
            if (path === '/v1/identity/me') return { instanceId, platform: subject.platform, platformUserId: subject.platformUserId,
                saveId: binding.saveId, entry, tradePrincipal: principal, templateId: pack.template.id, templateVersion: pack.template.version, templateHash: pack.template.contentHash };
            if (path === '/v1/models') return { object: 'list', data: [{ id: core.packModelId(pack.manifest), object: 'model' }] };
            if (path === '/v1/characters/' + instanceId + '/state') return status();
            if (path === '/v1/companion/items') return { items: visible() };
        }
        if (req.method === 'POST') {
            const body = await readBody(req);
            return manager.withLock(instanceId, () => {
                if (!healthy) fail(503, '请重新打开人生存档。');
                if (path === '/v1/companion/share') return share(body);
                if (path === '/v1/companion/receipt') return receive(body);
                if (path === '/v1/companion/scene') return updateScene(body);
                if (path === '/v1/messages') return chat(body, req.headers['x-request-id']);
                fail(404, '当前入口没有此功能。');
            });
        }
        fail(404, '当前入口没有此功能。');
    }
    const server = createServer(async (req, res) => {
        let code = 200;
        let payload;
        try { payload = await route(req); } catch (error) {
            code = error.status ?? 500;
            payload = { error: error.status ? error.message : '人生服务暂时不可用。' };
        }
        if (payload.chunks) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
            return res.end(payload.chunks.join(''));
        }
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(payload));
    });
    return {
        bridgeIdentity,
        ownerSections() {
            if (entry !== SHOP) return [];
            const recent = state.items.filter(item => item.receipt).slice(-12).reverse();
            return [{ kind: 'fields', title: '最近一次宿主核验', items: [
                { label: '当前局', value: state.runId || '尚未关联' },
                { label: '现场权限', value: liveTrade && Date.now() - liveTrade.at < MAX_SCENE_AGE_MS ? liveTrade.mode : '未知，请刷新现场' },
            ] }, { kind: 'table', title: '已核验的交易回执', columns: [
                { key: 'item', label: '物品' }, { key: 'action', label: '行动' }, { key: 'id', label: '回执编号' },
            ], rows: recent.map(row => ({ cells: { item: row.receipt.itemName, action: row.receipt.type, id: row.receipt.eventId } })) }];
        },
        listen: () => new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve({ url: 'http://127.0.0.1:' + server.address().port }); });
        }),
        close: () => new Promise((resolve, reject) => server.close(error => { journal?.close(); error ? reject(error) : resolve(); })),
    };
}
