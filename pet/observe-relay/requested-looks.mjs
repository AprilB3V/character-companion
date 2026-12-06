import { randomUUID } from 'node:crypto';
import { dayKey } from '../companion/model.mjs';
import settings from '../observe/settings.cjs';
import { observeError, validFrameImage } from './input.mjs';

const LOOK_WINDOW_MS = 8000;
const HOUR_MS = 60 * 60_000;
const HOURLY_LIMIT = 20;

export function createRequestedLooks({ settingsFile, store, budget, capabilities, serial, hotkey, stopHotkeys, now }) {
    const listeners = new Set();
    const requests = new Map();
    const frames = new Map();
    let closed = false;

    function enabled(vision) {
        try {
            const policy = settings.readSettings(settingsFile);
            return !closed && policy.enabled && policy.consented && !settings.isPaused(policy.pausedUntil, now())
                && (!vision || policy.vision);
        } catch {
            return false;
        }
    }
    function recentLooks(state) {
        return (state.requestedLooks ?? []).filter(time => time > now() - HOUR_MS);
    }
    function hasRoom(state) {
        const reserved = [...requests.values()].filter(request => request.listener && !request.observed).length;
        return recentLooks(state).length + reserved < HOURLY_LIMIT;
    }
    async function canLook() {
        if (!enabled(true)) return false;
        const [caps, state] = await Promise.all([capabilities(), budget()]);
        return Boolean(caps?.vision && enabled(true) && hasRoom(state));
    }
    function dropFrame(id) {
        clearTimeout(frames.get(id)?.timer);
        frames.delete(id);
    }
    function requestLook(signal) {
        const ticket = randomUUID();
        const { promise, resolve } = Promise.withResolvers();
        const abort = () => finish({ skipped: '请求已取消' });
        const timer = setTimeout(() => finish({ skipped: '等待屏幕观察超时' }), LOOK_WINDOW_MS);
        function finish(value) {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            const request = requests.get(ticket);
            if (request?.id) dropFrame(request.id);
            requests.delete(ticket);
            resolve(value);
        }
        const request = { finish, listener: null, observed: false };
        requests.set(ticket, request);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        else serial(async () => {
            if (!await canLook()) return finish({ skipped: '当前无法主动观察屏幕' });
            if (!requests.has(ticket)) return;
            const listener = [...listeners].at(-1);
            if (!listener) return finish({ skipped: '观察窗口未连接' });
            request.listener = listener;
            listener({ ticket });
        }).catch(() => finish({ skipped: '无法请求观察窗口' }));
        return promise;
    }
    function subscribeRequests(listener) {
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
            if (!listeners.size && !enabled(false)) stopHotkeys();
            for (const request of requests.values()) {
                if (request.listener === listener || !listeners.size) request.finish({ skipped: '观察窗口已断开' });
            }
        };
    }
    async function deliver(row, image) {
        const manual = row.requested === 'hotkey';
        const request = requests.get(row.requested);
        if (!manual && !request) return;
        if (row.skipped && request) {
            request.finish({ skipped: row.skipped });
            return;
        }
        if (!enabled(false)) {
            request?.finish({ skipped: '观察已暂停或关闭' });
            return;
        }
        if (manual) {
            await hotkey(row, image);
            return;
        }
        await store.update(row.id, { sentToModel: true });
        if (requests.has(row.requested) && enabled(false)) {
            const allowedImage = image && enabled(true) ? image : undefined;
            request.finish({ summary: row.summary, ...(allowedImage && { image: allowedImage }) });
            if (allowedImage) await store.update(row.id, { tier: 'vision' });
        } else {
            request.finish({ skipped: '观察已暂停或关闭' });
            await store.update(row.id, { sentToModel: false, tier: row.tier });
        }
    }
    async function observe(observation, caps, existing, privacyChanged) {
        const { requested, id } = observation;
        const manual = requested === 'hotkey';
        const request = requests.get(requested);
        const pending = frames.get(id);
        if (existing) {
            if (existing.requested !== requested) return { ok: true, wantImage: false };
            if (observation.skipped && !existing.skipped && !existing.sentToModel) {
                dropFrame(id);
                const row = await store.update(id, { skipped: observation.skipped, category: observation.category });
                if (pending) await deliver(row);
                return { ok: true, wantImage: false };
            }
            if (!pending) return { ok: true, wantImage: false };
            const unchanged = ['app', 'title', 'ocr', 'category', 'at', 'tier'].every(key => pending.observation[key] === observation[key]);
            if (unchanged && observation.visionAllowed && caps.vision && enabled(true) && pending.until > now()) {
                return { ok: true, wantImage: true };
            }
            dropFrame(id);
            await deliver(existing);
            return { ok: true, wantImage: false };
        }

        const state = await budget();
        const overLimit = manual && !hasRoom(state);
        const row = await store.append(overLimit ? { ...observation, category: 'skipped', skipped: '已达到每小时主动看上限' } : observation);
        if (!manual && (!request?.listener || request.observed)) return { ok: true, wantImage: false };
        if (!enabled(false) || overLimit) {
            await deliver(row);
            return { ok: true, wantImage: false };
        }
        if (request) {
            request.observed = true;
            request.id = id;
        }
        await store.saveBudget({ ...state, requestedLooks: [...recentLooks(state), now()] });
        if ((!manual && !requests.has(requested)) || closed) return { ok: true, wantImage: false };
        if (privacyChanged() && !row.skipped) {
            await deliver(await store.update(id, { category: 'skipped', skipped: '前台进入隐私或静默状态' }));
            return { ok: true, wantImage: false };
        }
        if (!observation.skipped && observation.visionAllowed && caps.vision && enabled(true)) {
            const frame = { row, observation, until: now() + LOOK_WINDOW_MS };
            // Tool requests have a deadline measured from dispatch. Hotkeys start here.
            if (manual) frame.timer = setTimeout(() => {
                serial(async () => {
                    if (frames.get(id) !== frame) return;
                    dropFrame(id);
                    if (await capabilities()) await deliver(row);
                }).catch(() => console.error('主动观察未能完成本地记录。'));
            }, LOOK_WINDOW_MS).unref();
            frames.set(id, frame);
            return { ok: true, wantImage: true };
        }
        await deliver(row);
        return { ok: true, wantImage: false };
    }
    async function frame(body) {
        const pending = frames.get(body.id);
        if (!pending) return null;
        if (pending.until <= now()) throw observeError(409, '本次主动观察已结束。');
        if (body.v !== 1 || !validFrameImage(body.image)) throw observeError(400, '画面需要为有效的 JPEG 缩略图。');
        const caps = await capabilities();
        if (frames.get(body.id) !== pending) throw observeError(409, '本次主动观察已结束。');
        if (!caps) {
            dropFrame(body.id);
            requests.get(pending.row.requested)?.finish({ skipped: '观察入口已更换' });
            throw observeError(409, '观察入口已更换。');
        }
        try {
            await deliver(pending.row, caps?.vision && enabled(true) ? body.image : undefined);
            return { ok: true };
        } finally {
            dropFrame(body.id);
        }
    }
    function cancelFrames(reason, matches = () => true) {
        for (const [id, pending] of frames) {
            if (!matches(pending.row)) continue;
            dropFrame(id);
            requests.get(pending.row.requested)?.finish({ skipped: reason });
        }
    }
    function revokeFrames(observation) {
        for (const [id, pending] of frames) {
            const ownSkip = id === observation.id && observation.skipped;
            const skipped = ownSkip || '前台进入隐私或静默状态';
            dropFrame(id);
            requests.get(pending.row.requested)?.finish({ skipped });
            serial(async () => {
                const row = await store.update(id, { skipped, category: ownSkip ? observation.category : 'skipped' });
                if (row?.requested === 'hotkey') await deliver(row);
            }).catch(() => console.error('主动观察未能完成本地记录。'));
        }
    }
    function remove(selector) {
        cancelFrames('这条观察已移除', row => selector.all || selector.id === row.id || selector.day === dayKey(row.at));
    }
    function close() {
        closed = true;
        listeners.clear();
        cancelFrames('观察已关闭');
        for (const request of requests.values()) request.finish({ skipped: '观察已关闭' });
    }
    return { enabled, canLook, requestLook, subscribeRequests, observe, frame, revokeFrames, remove, close };
}
