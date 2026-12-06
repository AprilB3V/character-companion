const { createHash, randomUUID } = require('node:crypto');
const { createCapture, difference, grayscale, encodeJpeg } = require('./capture.cjs');
const { gateSample, redactOcr } = require('./privacy.cjs');
const { recognizeText } = require('./ocr.cjs');

const REPORT_INTERVAL = 20_000;
const DIFF_INTERVAL = 60_000;
const FRAME_TTL = 10_000;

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
    desktopCapturer, screen, nativeImage, relayOrigin, getSettings, getToken, onLooking = () => {},
    capture = createCapture({ desktopCapturer, screen, nativeImage }), recognize = recognizeText,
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
    let lastReport = -Infinity;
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
        pendingSkips.clear();
        stopLooking();
    }

    function valid(context) {
        return current === context && !context.controller.signal.aborted && now() - context.seen <= 4500
            && getToken() === context.token
            && JSON.stringify(getSettings()) === context.policy;
    }

    // Bracket each OCR/image capture with foreground samples. A changed window,
    // title, password field, display, policy, or missing sample cancels the task.
    function confirm(context) {
        if (!valid(context)) return Promise.resolve(false);
        return new Promise(resolve => {
            const signal = context.controller.signal;
            const done = matches => {
                clearTimeout(timer);
                signal.removeEventListener('abort', cancel);
                context.confirm = null;
                resolve(matches && valid(context));
            };
            const cancel = () => done(false);
            const timer = setTimeout(cancel, 4500);
            signal.addEventListener('abort', cancel, { once: true });
            context.confirm = () => done(true);
        });
    }

    async function snapshot(context, small) {
        if (!valid(context)) return null;
        try {
            return await capture(context.target, small, context.controller.signal);
        } catch { return null; }
    }

    async function post(context, route, data, timeout = 5000) {
        if (!valid(context) || timeout <= 0) return null;
        const response = await fetchImpl(origin + route, {
            method: 'POST', redirect: 'error', headers: {
                Authorization: 'Bearer ' + context.token, 'Content-Type': 'application/json'
            },
            body: JSON.stringify(data),
            signal: AbortSignal.any([context.controller.signal, AbortSignal.timeout(timeout)])
        });
        return response.ok ? response.json() : null;
    }

    async function inspect(png, context, signal = context.controller.signal) {
        // A missing language pack is a supported window-only observation.
        return redactOcr(await recognize(png, { signal }));
    }

    async function sendFrame(context, id, checkedHash) {
        const deadline = now() + FRAME_TTL;
        const image = await snapshot(context, false);
        if (!image || !await confirm(context)) return;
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
        stopLooking();
        onLooking(true);
        lookingTimer = setTimeout(stopLooking, 1500);
        await post(context, '/api/observe/frame', payload, deadline - now());
    }

    async function report(context) {
        const { gate } = context;
        // Keep the start of even a short private run when it lands inside the
        // rate limit. The finite reason set bounds this queue without retaining
        // private titles, window handles or OCR.
        if (pendingSkips.size && now() - lastReport >= REPORT_INTERVAL) {
            const [reason, payload] = pendingSkips.entries().next().value;
            lastReport = now();
            const ack = await post(context, '/api/observe', payload);
            if (ack?.ok === true && pendingSkips.get(reason) === payload) pendingSkips.delete(reason);
        }
        if (gate.skipped || !valid(context)) return;

        if (now() - context.lastCapture >= DIFF_INTERVAL) {
            context.lastCapture = now();
            const thumbnail = await snapshot(context, true);
            if (!valid(context)) return;
            const gray = thumbnail && grayscale(thumbnail);
            if (gray) {
                context.change = difference(previousGray, gray);
                context.hasDiff = previousGray !== null;
                context.diffPending ||= context.change > 0.25;
                previousGray = gray;
            }
        }

        const dwellDue = dwellPending && now() - appSince >= REPORT_INTERVAL;
        if ((!dwellDue && !context.diffPending) || now() - lastReport < REPORT_INTERVAL) return;
        let checkedHash = null;
        let ocr = null;
        let sensitive = false;
        const image = await snapshot(context, false);
        if (!valid(context)) return;
        if (image) {
            if (!await confirm(context)) return;
            const png = image.toPNG({ scaleFactor: 1 });
            const result = await inspect(png, context);
            if (!valid(context)) return;
            checkedHash = digest(png);
            ({ ocr, sensitive } = result);
        }
        const visionAllowed = gate.visionAllowed && !sensitive;
        const id = randomUUID();
        const at = now();
        const payload = {
            v: 1, id, at: new Date(at).toISOString(), ...gate, ocr,
            tier: ocr ? 'ocr' : context.hasDiff ? 'diff' : 'window',
            change: context.change, dwellSec: Math.floor((at - appSince) / 1000), visionAllowed
        };
        // JSON escaping can expand text. Keep the contract's byte limit even
        // for titles or OCR consisting entirely of control characters.
        payload.title = payload.title?.slice(0, 768) || null;
        if (Buffer.byteLength(JSON.stringify(payload)) > 16 * 1024) payload.title = null;
        if (!valid(context) || Buffer.byteLength(JSON.stringify(payload)) > 16 * 1024) return;
        lastReport = at;
        const ack = await post(context, '/api/observe', payload);
        if (!valid(context) || ack?.ok !== true) return;
        dwellPending = false;
        context.diffPending = false;
        if (visionAllowed && ack.wantImage === true) await sendFrame(context, id, checkedHash);
    }

    async function sample(raw) {
        const settings = getSettings();
        const token = getToken();
        const gate = origin && token && raw && gateSample(raw, settings, { ownPid: process.pid, now: now() });
        if (!gate) { reset(); return; }
        const policy = JSON.stringify(settings);
        if (current && (current.token !== token || current.policy !== policy)) reset();
        // A skipped run needs no window handle or fingerprint of its private title.
        const key = gate.skipped ? JSON.stringify(gate) : digest(JSON.stringify([raw.windowId, raw.processId, raw.processName, raw.className,
            raw.title, raw.bounds, raw.monitor, raw.isPassword, gate]));
        if (current?.key !== key) {
            current?.controller.abort();
            current = {
                key, token, policy, gate,
                target: gate.skipped ? null : { windowId: raw.windowId, monitor: raw.monitor, titleHash: digest(raw.title) },
                controller: new AbortController(), busy: false, confirm: null,
                lastCapture: -Infinity, change: 0, hasDiff: false, diffPending: false
            };
        }
        current.seen = now();
        if (gate.skipped && lastSkipReason !== gate.skipped && !pendingSkips.has(gate.skipped)) {
            pendingSkips.set(gate.skipped, { v: 1, id: randomUUID(), at: new Date(now()).toISOString(), ...gate });
        }
        lastSkipReason = gate.skipped ?? null;
        const nextApp = gate.skipped ? null : raw.processName.toLowerCase();
        if (nextApp !== appName) {
            appName = nextApp;
            appSince = now();
            dwellPending = true;
            previousGray = null;
        }
        current.confirm?.();
        if (current.busy) return;
        const context = current;
        context.busy = true;
        try { await report(context); }
        catch { /* Capture/transport failures are retried on subsequent eligible samples. */ }
        finally { context.busy = false; }
    }

    return { sample, reset };
}

module.exports = { createObservePipeline, localOrigin };
