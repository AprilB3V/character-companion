import { join } from 'node:path';
import { createRequestedLooks } from './requested-looks.mjs';
import { BUBBLE_HOLD_MS, dayKey } from '../companion/model.mjs';
import { applyFeedback, assessBudget, recordSpeech, recordThink, rollBudget } from './budget.mjs';
import { ObservationStore, cleanOcr } from './store.mjs';
import { observeError, readObservation, validFrameImage } from './input.mjs';

const FRAME_WINDOW_MS = 10_000;

export function createObserver({ dataDir, character, conversations, capabilities, think, publish,
    settingsFile = join(dataDir, 'observe-settings.json'), now = Date.now, random = Math.random }) {
    const store = new ObservationStore({ dataDir, now, random });
    let queue = Promise.resolve();
    let waiting, frameTimer, feedbackTimer, midnightTimer;
    let lastChatAt = conversations.list().find(row => row.userText)?.createdAt ?? null;
    let chatting = 0;
    let active;
    let quietNow = false;
    let quietRevision = 0;
    let closed = false;
    // The first look of a session should be noticeable: the host may let her speak on it.
    let firstLook = true;
    const hotkeys = new Set();
    const looks = createRequestedLooks({ settingsFile, store, budget, capabilities, serial, hotkey: beginHotkey, stopHotkeys, now });

    function stopHotkeys() {
        for (const task of hotkeys) task.controller.abort();
    }

    // Serialize budget reservations and journal mutations, leaving model I/O outside the queue.
    function serial(work) {
        const result = queue.then(work);
        queue = result.catch(() => {});
        return result;
    }
    function background(promise) {
        promise.catch(() => console.error('屏幕观察未能完成本地记录。'));
    }
    function cancelFrame() {
        clearTimeout(frameTimer);
        waiting = null;
    }
    async function budget() {
        return rollBudget(await store.loadBudget(), now());
    }
    function assess(state, observation) {
        // Toolbar fragments are not text: a window whose OCR is mostly noise still counts as sparse and may get a frame.
        return assessBudget(state, { ...observation, ocr: cleanOcr(observation.ocr), now: now(), replying: chatting > 0 || Boolean(active) || quietNow, lastChatAt });
    }
    async function feedback(turn, value) {
        const row = await store.get(turn);
        if (!row || row.decision !== 'spoke') throw observeError(404, '这条主动消息已移除。');
        if (row.feedback && (row.feedback !== 'ignored' || value === 'ignored')) return;
        if (row.requested !== 'hotkey') {
            const state = await budget();
            await store.saveBudget(applyFeedback(state, { now: now(), category: row.category, turn, value, previousValue: row.feedback }));
        }
        await store.update(turn, { feedback: value });
    }
    function armFeedback(pending) {
        clearTimeout(feedbackTimer);
        if (!pending || closed) return;
        feedbackTimer = setTimeout(() => background(serial(async () => {
            if ((await budget()).pending?.turn === pending.turn && await store.get(pending.turn)) {
                await feedback(pending.turn, 'ignored');
            }
        })), Math.max(0, pending.at + BUBBLE_HOLD_MS - now())).unref();
    }
    function armMidnight() {
        const midnight = new Date(now());
        midnight.setHours(24, 0, 0, 0);
        midnightTimer = setTimeout(() => {
            background(serial(async () => {
                await store.maintain();
                await store.saveBudget(await budget());
            }));
            armMidnight();
        }, Math.max(1, midnight.getTime() - now())).unref();
    }
    background(serial(async () => {
        await store.maintain();
        armFeedback((await budget()).pending);
    }));
    armMidnight();

    async function finish(task, result) {
        const { id, controller } = task;
        if (closed || controller.signal.aborted || !await store.get(id)) return;
        const description = safeModelText(result?.description);
        const reply = safeModelText(result?.reply);
        const manual = hotkeys.has(task);
        const spoke = Boolean(result?.silent === false && reply && (manual || (!quietNow && !chatting && lastChatAt === task.chatAtStart)));
        const row = await store.update(id, {
            ...(description && { tier: 'vision', summary: [...description].slice(0, 80).join('') }),
            ...(result?.reason === 'no-thinker' && { sentToModel: false }),
            decision: spoke ? 'spoke' : 'silent', utterance: spoke ? reply : null,
        });
        if (!spoke || !row) return;
        if (controller.signal.aborted || (manual && !looks.enabled(false))) {
            await store.update(id, { decision: 'silent', utterance: null });
            return;
        }
        const at = now();
        if (!manual) {
            const beforeSpeech = await budget();
            const state = recordSpeech(beforeSpeech, { now: at, random, character, turn: id, category: row.category });
            await store.saveBudget(state);
            if (controller.signal.aborted) {
                await store.update(id, { decision: 'silent', utterance: null });
                await store.saveBudget(beforeSpeech);
                return;
            }
            armFeedback(state.pending);
        }
        conversations.save({ id, userText: '', assistantText: reply, status: 'complete', createdAt: at, source: 'proactive' });
        publish({ type: 'start', turn: id, at, proactive: true });
        publish({ type: 'end', turn: id, at, proactive: true, text: reply });
    }
    async function beginHotkey(row, image) {
        const task = { id: row.id, day: dayKey(row.at), controller: new AbortController(), skipped: Boolean(row.skipped) };
        hotkeys.add(task);
        try {
            await store.update(row.id, { sentToModel: true });
            if (!looks.enabled(false) || task.controller.signal.aborted) {
                hotkeys.delete(task);
                await store.update(row.id, { sentToModel: false, tier: row.tier });
                return;
            }
            const text = row.skipped ? '没有看到画面（' + row.skipped + '）' : row.summary;
            const allowedImage = image && looks.enabled(true) ? image : undefined;
            const outcome = think({ text, first: true, requested: 'hotkey', ...(allowedImage && { image: allowedImage }) }, task.controller.signal);
            background(outcome.catch(() => null).then(result => serial(async () => {
                try { await finish(task, result); } finally { hotkeys.delete(task); }
            })));
            if (allowedImage) await store.update(row.id, { tier: 'vision' });
        } catch (error) {
            hotkeys.delete(task);
            throw error;
        }
    }
    async function begin(observation, image) {
        const state = await budget();
        const plan = assess(state, observation);
        if (!plan.canThink || (image && !plan.wantImage)) return false;
        const row = await store.get(observation.id);
        if (!row || row.sentToModel) return false;
        const interests = (await store.interests()).slice(0, 5).map(({ tag, weight }) => ({ label: tag, weight }));
        if (closed || quietNow || chatting || (lastChatAt != null && now() - lastChatAt < 120_000)) return false;
        const task = { id: row.id, day: dayKey(row.at), controller: new AbortController(), chatAtStart: lastChatAt };
        active = task;
        try {
            await store.saveBudget(recordThink(state, { now: now(), vision: Boolean(image) }));
            await store.update(row.id, { sentToModel: true, ...(image && { tier: 'vision' }) });
            if (task.controller.signal.aborted) {
                await store.saveBudget(state);
                await store.update(row.id, { sentToModel: false, tier: row.tier });
                active = null;
                return false;
            }
            const outcome = think({ text: row.summary, interests, ...(image && { image }), ...(firstLook && { first: true }) }, task.controller.signal);
            firstLook = false;
            background(outcome.catch(() => null).then(result => serial(async () => {
                try { await finish(task, result); } finally { active = null; }
            })));
        } catch (error) {
            active = null;
            throw error;
        }
        return true;
    }
    function observe(body) {
        let observation = readObservation(body);
        const quiet = Boolean(observation.skipped || Object.values(observation.quiet ?? {}).some(Boolean));
        if (quiet) {
            // A meeting or private window can arrive while an earlier turn is being persisted.
            quietRevision++;
            quietNow = true;
            looks.revokeFrames(observation);
            for (const task of hotkeys) {
                if (!task.skipped) task.controller.abort();
            }
            cancelFrame();
            active?.controller.abort();
        }
        const revision = quietRevision;
        return serial(async () => {
            const caps = await capabilities();
            if (!caps) throw observeError(404, '此入口没有屏幕观察。');
            const repeated = await store.get(observation.id);
            if (observation.requested) {
                quietNow = quiet || revision !== quietRevision;
                if (quietNow && !observation.skipped) {
                    observation = { v: 1, id: observation.id, at: observation.at, requested: observation.requested,
                        category: 'skipped', skipped: '前台进入隐私或静默状态' };
                }
                return looks.observe(observation, caps, repeated, () => revision !== quietRevision);
            }
            if (repeated) {
                if (waiting?.id !== observation.id) return { ok: true, wantImage: false };
                const sameFrame = !observation.skipped && observation.visionAllowed && !Object.values(observation.quiet).some(Boolean)
                    && ['app', 'title', 'ocr', 'category', 'at', 'tier'].every(key => observation[key] === waiting.observation[key]);
                if (!sameFrame || !caps.vision || !caps.think) cancelFrame();
                return { ok: true, wantImage: Boolean(waiting && waiting.until > now()) };
            }
            cancelFrame();
            quietNow = quiet || revision !== quietRevision;
            await store.append(observation);
            const plan = assess(await budget(), observation);
            if (!caps.think || !plan.canThink) return { ok: true, wantImage: false };
            if (caps.vision && plan.wantImage) {
                waiting = { id: observation.id, observation, until: now() + FRAME_WINDOW_MS };
                frameTimer = setTimeout(() => background(serial(async () => {
                    if (waiting?.id !== observation.id) return;
                    cancelFrame();
                    await begin(observation);
                })), FRAME_WINDOW_MS).unref();
                return { ok: true, wantImage: true };
            }
            await begin(observation);
            return { ok: true, wantImage: false };
        });
    }
    function frame(body) {
        return serial(async () => {
            const requested = await looks.frame(body);
            if (requested) return requested;
            if (!waiting || waiting.id !== body.id || waiting.until <= now()) throw observeError(409, '当前没有待接收的画面。');
            if (body.v !== 1 || !validFrameImage(body.image)) throw observeError(400, '画面需要为有效的 JPEG 缩略图。');
            const { observation } = waiting;
            cancelFrame();
            if (!await begin(observation, body.image)) throw observeError(409, '本次观察已结束。');
            return { ok: true };
        });
    }
    // What she may say about the screen in a chat turn: whether observation is on and her last few looks.
    async function screenContext(on) {
        if (!on) return { on: false, recent: [] };
        const since = now() - 15 * 60_000;
        const rows = (await store.list()).filter(row => Date.parse(row.at) >= since).slice(0, 3);
        const clock = at => new Date(at).toTimeString().slice(0, 5);
        return { on: true, recent: rows.map(row => clock(row.at) + ' ' + (row.skipped ? '（' + row.skipped + '，没有看）' : row.summary))
            .filter(line => line.length > 6) };
    }
    return {
        store, observe, frame, screenContext,
        canLook: looks.canLook, requestLook: looks.requestLook, subscribeRequests: looks.subscribeRequests,
        async interests() {
            const state = await budget();
            return { interests: await store.interests(), counts: { images: state.dailyImages, thinks: state.dailyThinks } };
        },
        feedback: (turn, value) => serial(() => feedback(turn, value)),
        remove: selector => serial(async () => {
            if (waiting && (selector.all || selector.id === waiting.id || selector.day === dayKey(waiting.observation.at))) cancelFrame();
            if (active && (selector.all || selector.id === active.id || selector.day === active.day)) active.controller.abort();
            looks.remove(selector);
            for (const task of hotkeys) {
                if (selector.all || selector.id === task.id || selector.day === task.day) task.controller.abort();
            }
            const removed = await store.remove(selector);
            const state = await budget();
            if (state.pending && !await store.get(state.pending.turn)) {
                clearTimeout(feedbackTimer);
                await store.saveBudget({ ...state, pending: null });
            }
            return { ok: true, removed };
        }),
        chatStarted() {
            chatting++;
            lastChatAt = now();
            cancelFrame();
            active?.controller.abort();
        },
        chatFinished() {
            chatting--;
            lastChatAt = now();
        },
        close() {
            closed = true;
            looks.close();
            stopHotkeys();
            active?.controller.abort();
            cancelFrame();
            clearTimeout(midnightTimer);
            clearTimeout(feedbackTimer);
        },
    };
}

function safeModelText(value) {
    return typeof value === 'string' && !/data\s*:|;base64,/i.test(value) ? value.trim() : '';
}
