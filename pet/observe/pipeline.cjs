const { createHash, randomUUID } = require('node:crypto');
const { createCapture, difference, grayscale, encodeJpeg } = require('./capture.cjs');
const { gateSample, isPaused, redactOcr } = require('./privacy.cjs');
const { recognizeText } = require('./ocr.cjs');

const REPORT_INTERVAL = 20_000;
const DWELL_MS = 10_000;
const SKIP_REPORT_INTERVAL = 5_000;
const RETRY_MS = 10_000;
const DIFF_INTERVAL = 60_000;
const FRAME_TTL = 10_000;
const MAX_REQUESTED_CAPTURES = 20;
const HOUR_MS = 60 * 60_000;
// Her own window and the owner console are part of the conversation, not something she observes.
const OWN_SKIP = '伙伴或主人后台';

function digest(value) {
    return createHash('sha256').update(value).digest('hex');
}

function localOrigin(origin) {
    try {
        const url = new URL(origin);
        if (['http:', 'https:'].includes(url.protocol) && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
            && url.origin === origin) return url.origin;
    } catch { /* An invalid relay disables observation. */ }
    return null;
}

function createObservePipeline({
    nativeImage, worker, relayOrigin, getSettings, getToken, onLooking = () => {},
    capture = createCapture({ nativeImage, worker }),
    recognize = (png, options) => recognizeText(png, { ...options, worker }),
    fetchImpl = globalThis.fetch, now = Date.now
}) {
    const origin = localOrigin(relayOrigin);
    let current = null;
    let appName = null;
    let appSince = 0;
    let dwellPending = false;
    let previousGray = null;
    let lastSkipReason = null;
    const pendingSkips = new Map();
    const requestedCaptures = new Set();
    let lastReport = -Infinity;
    let lastSkipReport = -Infinity;
    let lastCapture = -Infinity;
    let retryAt = -Infinity;
    let lookingTimer = null;

    function stopLooking() {
        if (lookingTimer === null) return;
        clearTimeout(lookingTimer);
        lookingTimer = null;
        onLooking(false);
    }

    function reset() {
        current?.controller.abort();
        current = null;
        previousGray = null;
        appName = null;
        lastSkipReason = null;
        lastCapture = -Infinity;
        retryAt = -Infinity;
        pendingSkips.clear();
        stopLooking();
    }

    function glance(requested = false) {
        if (!requested && !getSettings().vision) return;
        stopLooking();
        onLooking(true);
        lookingTimer = setTimeout(stopLooking, 1500);
    }

    function queueSkip(gate) {
        if (pendingSkips.has(gate.skipped)) return;
        pendingSkips.set(gate.skipped, { v: 1, id: randomUUID(), at: new Date(now()).toISOString(), ...gate });
    }

    function valid(context) {
        return current === context && !context.controller.signal.aborted && now() - context.seen <= 4500
            && getToken() === context.token
            && JSON.stringify(getSettings()) === context.policy;
    }

    // Bracket each OCR/image capture with foreground samples. A changed window,
    // title, password field, display, policy, or missing sample cancels the task.
    function confirm(context, signal = context.controller.signal) {
        if (!valid(context) || signal.aborted) return Promise.resolve(false);
        return new Promise(resolve => {
            const done = matches => {
                clearTimeout(timer);
                signal.removeEventListener('abort', cancel);
                context.confirm.delete(confirmSample);
                resolve(matches && valid(context));
            };
            const confirmSample = () => done(true);
            const cancel = () => done(false);
            const timer = setTimeout(cancel, 4500);
            signal.addEventListener('abort', cancel, { once: true });
            context.confirm.add(confirmSample);
        });
    }

    async function snapshot(context, small) {
        if (!valid(context)) return null;
        let image;
        try {
            image = await capture(context.target, small, context.controller.signal);
        } catch { return null; }
        if (image?.password) {
            // Checked by the worker right before copying the screen; nothing was captured.
            queueSkip({ app: null, category: 'private', skipped: '密码输入框' });
            retryAt = now() + REPORT_INTERVAL;
        }
        return image;
    }

    async function postJson(route, data, token, signal) {
        const response = await fetchImpl(origin + route, {
            method: 'POST', redirect: 'error', headers: {
                Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'
            },
            body: JSON.stringify(data), signal
        });
        return response.ok ? response.json() : null;
    }

    function post(context, route, data, timeout = 5000) {
        if (!valid(context) || timeout <= 0) return null;
        return postJson(route, data, context.token, AbortSignal.any([context.controller.signal, AbortSignal.timeout(timeout)]));
    }

    async function inspect(png, context, signal = context.controller.signal) {
        // A missing language pack is a supported window-only observation.
        return redactOcr(await recognize(png, { signal }));
    }

    async function sendFrame(context, id, checkedHash) {
        const deadline = now() + FRAME_TTL;
        const image = await snapshot(context, false);
        if (!image || image.password || !await confirm(context)) return;
        const png = image.toPNG({ scaleFactor: 1 });
        if (digest(png) !== checkedHash) {
            const remaining = deadline - now();
            if (remaining <= 0) return;
            const signal = AbortSignal.any([context.controller.signal, AbortSignal.timeout(remaining)]);
            const fresh = await inspect(png, context, signal);
            if (signal.aborted || fresh.sensitive) return;
        }
        if (!valid(context) || now() >= deadline) return;
        const jpeg = encodeJpeg(image);
        if (!jpeg || now() >= deadline) return;
        const payload = { v: 1, id, image: 'data:image/jpeg;base64,' + jpeg.toString('base64') };
        glance();
        await post(context, '/api/observe/frame', payload, deadline - now());
    }

    function observationPayload(context, id, at, ocr, visionAllowed, requested) {
        const payload = {
            v: 1, id, at: new Date(at).toISOString(), ...context.gate, ocr,
            tier: ocr ? 'ocr' : context.hasDiff ? 'diff' : 'window',
            change: context.change, dwellSec: Math.floor((at - appSince) / 1000), visionAllowed,
            ...(requested && { requested }),
        };
        // JSON escaping can expand text. Keep the contract's byte limit even
        // for titles or OCR consisting entirely of control characters.
        payload.title = payload.title?.slice(0, 768) || null;
        if (Buffer.byteLength(JSON.stringify(payload)) > 16 * 1024) payload.title = null;
        return Buffer.byteLength(JSON.stringify(payload)) <= 16 * 1024 ? payload : null;
    }

    async function report(context) {
        const { gate } = context;
        // Keep the start of even a short private run when it lands inside the
        // rate limit. The finite reason set bounds this queue without retaining
        // private titles, window handles or OCR.
        if (pendingSkips.size && now() - lastSkipReport >= SKIP_REPORT_INTERVAL) {
            const [reason, payload] = pendingSkips.entries().next().value;
            lastSkipReport = now();
            const ack = await post(context, '/api/observe', payload);
            if (ack?.ok === true && pendingSkips.get(reason) === payload) pendingSkips.delete(reason);
        }
        if (gate.skipped || !valid(context)) return;
        // Fullscreen, games and meetings get window-level notes only: no screen copies while they run.
        const quiet = Object.values(gate.quiet ?? {}).some(Boolean);

        if (!quiet && previousGray && now() - lastCapture >= DIFF_INTERVAL) {
            lastCapture = now();
            const thumbnail = await snapshot(context, true);
            if (!valid(context)) return;
            const gray = thumbnail && !thumbnail.password && grayscale(thumbnail);
            if (gray) {
                context.change = difference(previousGray, gray);
                context.hasDiff = previousGray !== null;
                context.diffPending ||= context.change > 0.25;
                previousGray = gray;
            }
        }

        const dwellDue = dwellPending && now() - appSince >= DWELL_MS;
        if ((!dwellDue && !context.diffPending) || now() - lastReport < REPORT_INTERVAL || now() < retryAt) return;
        // One attempt per window of time: a failed capture or OCR waits instead of retrying on every sample.
        retryAt = now() + RETRY_MS;
        let checkedHash = null;
        let ocr = null;
        let sensitive = false;
        const image = quiet ? null : await snapshot(context, false);
        if (!valid(context) || image?.password) return;
        if (image) {
            if (!await confirm(context)) return;
            glance();
            const png = image.toPNG({ scaleFactor: 1 });
            // The full frame doubles as the L1 baseline, so no extra thumbnail is taken for it.
            previousGray = grayscale(image) ?? previousGray;
            lastCapture = now();
            const result = await inspect(png, context);
            if (!valid(context)) return;
            checkedHash = digest(png);
            ({ ocr, sensitive } = result);
        }
        const visionAllowed = gate.visionAllowed && !sensitive && !quiet;
        const id = randomUUID();
        const at = now();
        const payload = observationPayload(context, id, at, ocr, visionAllowed);
        if (!valid(context) || !payload) return;
        lastReport = at;
        const ack = await post(context, '/api/observe', payload);
        if (!valid(context) || ack?.ok !== true) return;
        dwellPending = false;
        context.diffPending = false;
        if (visionAllowed && ack.wantImage === true) await sendFrame(context, id, checkedHash);
    }

    async function lookNow(requested) {
        const settings = getSettings();
        const token = getToken();
        if (!origin || !token) return;
        if (typeof requested !== 'string' || !requested.trim() || [...requested].length > 64
            || /[\u0000-\u001f\u007f]|data\s*:|;base64,/i.test(requested)) return;
        const id = randomUUID();
        const skip = async (reason, category = 'skipped') => {
            if (getToken() !== token) return;
            // A context change cancels image/OCR transport. A reason-only packet can still release its waiter.
            const payload = { v: 1, id, at: new Date(now()).toISOString(), requested, app: null, category, skipped: reason };
            try { await postJson('/api/observe', payload, token, AbortSignal.timeout(2000)); }
            catch { /* The relay also expires disconnected requests. */ }
        };
        if (!settings.enabled || !settings.consented || isPaused(settings.pausedUntil, now())) {
            if (requested !== 'hotkey') await skip('观察已暂停或关闭');
            return;
        }
        glance(true);
        const context = current;
        if (!context || !valid(context)) return skip('前台信息不可用');
        const { gate } = context;
        if (gate.skipped) return skip(gate.skipped, gate.category);
        if (Object.values(gate.quiet).some(Boolean)) return skip('全屏、会议或游戏中');
        if (requested !== 'hotkey' && !settings.vision) return skip('已关闭发图');
        // Reserve before yielding to the worker. Only an actual screen copy consumes the slot.
        const reservation = { at: now() };
        for (const entry of requestedCaptures) {
            if (reservation.at - entry.at >= HOUR_MS) requestedCaptures.delete(entry);
        }
        if (requestedCaptures.size >= MAX_REQUESTED_CAPTURES) return skip('本小时主动看已达上限');
        requestedCaptures.add(reservation);
        let captured = false;
        const signal = AbortSignal.any([context.controller.signal, AbortSignal.timeout(7000)]);
        try {
            const image = await capture({ ...context.target, foreground: context.foreground }, false, signal);
            if (image?.password) return skip('密码输入框', 'private');
            if (image?.focusUnknown) return skip('无法确认焦点是否在密码输入框', 'private');
            if (!image) return skip('未能截取前台画面');
            captured = true;
            if (!await confirm(context, signal)) return skip('前台或观察设置已变化');
            const { ocr, sensitive } = await inspect(image.toPNG({ scaleFactor: 1 }), context, signal);
            if (signal.aborted || !valid(context)) return skip('前台或观察设置已变化');
            const visionAllowed = context.gate.visionAllowed && !sensitive;
            const payload = observationPayload(context, id, now(), ocr, visionAllowed, requested);
            if (!payload) return skip('观察内容过长');
            const ack = await postJson('/api/observe', payload, token, signal);
            if (ack?.ok !== true) return skip('观察上报失败');
            if (ack.wantImage !== true || !visionAllowed) return;
            if (!valid(context) || signal.aborted) return skip('前台或观察设置已变化');
            // Encode exactly the pixels approved by OCR. No second capture or persistent frame cache.
            const jpeg = encodeJpeg(image);
            if (!jpeg) return skip('未能生成画面');
            const frame = { v: 1, id, image: 'data:image/jpeg;base64,' + jpeg.toString('base64') };
            const sent = await postJson('/api/observe/frame', frame, token, signal);
            if (sent?.ok !== true) return skip('画面发送失败');
        } catch {
            await skip('未能完成这次观察');
        } finally {
            if (!captured) requestedCaptures.delete(reservation);
        }
    }

    async function sample(raw) {
        const settings = getSettings();
        const token = getToken();
        const gate = origin && token && raw && gateSample(raw, settings, { ownPid: process.pid, now: now() });
        if (!gate) { reset(); return; }
        const policy = JSON.stringify(settings);
        if (current && (current.token !== token || current.policy !== policy)) reset();
        // A skipped run needs no window handle or fingerprint of its private title. A title change alone
        // (tabs, playback time, unsaved markers) keeps the observation going; the gate still sees every title.
        const key = gate.skipped ? JSON.stringify(gate) : digest(JSON.stringify([raw.windowId, raw.processId, raw.processName, raw.className,
            raw.monitor, raw.isPassword, raw.behindOwn === true, gate.category, gate.visionAllowed, gate.quiet]));
        if (current?.key !== key) {
            current?.controller.abort();
            current = {
                key, token, policy, gate,
                target: gate.skipped ? null : { windowId: raw.windowId, monitor: raw.monitor, behindOwn: raw.behindOwn === true },
                controller: new AbortController(), busy: false, confirm: new Set(),
                change: 0, hasDiff: false, diffPending: false
            };
        }
        current.seen = now();
        // Reports carry the latest sanitized title of the same window.
        current.gate = gate;
        // Invalidate previous captures on our own window, but preserve the passive dwell across it.
        if (gate.skipped === OWN_SKIP) return;
        if (!gate.skipped) current.foreground = { titleHash: digest(raw.title), bounds: raw.bounds };
        if (gate.skipped && lastSkipReason !== gate.skipped) queueSkip(gate);
        lastSkipReason = gate.skipped ?? null;
        const nextApp = gate.skipped ? null : raw.processName.toLowerCase();
        if (nextApp !== appName) {
            appName = nextApp;
            appSince = now();
            dwellPending = true;
            previousGray = null;
            lastCapture = -Infinity;
            retryAt = -Infinity;
        }
        for (const confirmed of current.confirm) confirmed();
        if (current.busy) return;
        const context = current;
        context.busy = true;
        try { await report(context); }
        catch { /* Capture/transport failures are retried on subsequent eligible samples. */ }
        finally { context.busy = false; }
    }

    return { sample, lookNow, reset };
}

module.exports = { createObservePipeline, localOrigin };
