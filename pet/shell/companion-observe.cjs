const fs = require('node:fs');
const { defaultSettings, loadSettings, saveSettings, isPaused } = require('../observe/settings.cjs');

const POLICY_FIELDS = Object.keys(defaultSettings());

function observationPolicy(settings) {
    // Shared relay budget updates must not invalidate a pending frame request.
    return Object.fromEntries(POLICY_FIELDS.map(key => [key, settings[key]]));
}

function createObserveControls({ file, available, onChange, requestConsent, openPath, lookNow }) {
    let settings = defaultSettings();
    let pending = false;
    let looking = false;
    let writeFailed = false;
    let resumeTimer;

    function state() {
        const enabled = available && !writeFailed && (pending || (settings.enabled && settings.consented));
        const paused = enabled && isPaused(settings.pausedUntil);
        return {
            enabled, consented: settings.consented, paused, pausedUntil: paused ? settings.pausedUntil : null,
            vision: settings.vision, looking: looking && enabled && !paused,
        };
    }

    function scheduleResume() {
        clearTimeout(resumeTimer);
        const until = settings.pausedUntil;
        if (!state().paused || until === 'forever') return;
        const end = typeof until === 'number' ? until : Date.parse(until);
        if (Number.isFinite(end)) {
            resumeTimer = setTimeout(() => {
                reload();
                scheduleResume();
                onChange();
            }, Math.min(Math.max(1, end - Date.now()), 2147483647));
            resumeTimer.unref?.();
        }
    }

    function reload() {
        let next;
        try { next = observationPolicy(loadSettings(file)); } catch { next = defaultSettings(); }
        if (JSON.stringify(next) === JSON.stringify(settings)) return;
        settings = next;
        if (settings.consented) pending = false;
        scheduleResume();
        onChange();
    }

    function update(patch) {
        try {
            settings = observationPolicy(saveSettings(file, patch));
            writeFailed = false;
        } catch {
            // A failed pause or revocation must also take effect in memory.
            writeFailed = true;
        }
        pending = false;
        scheduleResume();
        onChange();
    }

    function enable(value) {
        if (!available || typeof value !== 'boolean') return;
        reload();
        if (value && !settings.consented) {
            pending = true;
            writeFailed = false;
            onChange();
            requestConsent();
        } else {
            update({ enabled: value, pausedUntil: null });
        }
    }

    function consent(value) {
        if (pending && typeof value === 'boolean') update({ consented: value, enabled: value, pausedUntil: null });
    }

    function pause(until) {
        reload();
        if (state().enabled && settings.consented) update({ pausedUntil: until });
    }

    function togglePause() {
        reload();
        pause(state().paused ? null : 'forever');
    }

    function open() {
        reload();
        void openPath(file);
    }

    function menu() {
        const current = state();
        const active = current.enabled && current.consented;
        return { label: '屏幕观察', submenu: [
            { label: '开启屏幕观察', type: 'checkbox', checked: current.enabled, enabled: available, click: item => enable(item.checked) },
            { label: '让她看一眼', enabled: active && !current.paused, click: lookNow },
            { label: '允许她看截图（发给模型）', type: 'checkbox', checked: current.vision, enabled: active,
                click: item => { if (state().enabled && settings.consented && typeof item.checked === 'boolean') update({ vision: item.checked }); } },
            { type: 'separator' },
            { label: '暂停 30 分钟', enabled: active, click: () => pause(Date.now() + 30 * 60_000) },
            { label: '暂停到明天', enabled: active, click: () => {
                const midnight = new Date();
                midnight.setHours(24, 0, 0, 0);
                pause(midnight.getTime());
            } },
            { label: '暂停直到我恢复', enabled: active, click: () => pause('forever') },
            { label: '恢复观察', enabled: active && current.paused, click: () => pause(null) },
            { type: 'separator' },
            { label: '编辑名单…', click: open },
        ] };
    }

    return {
        state, menu, consent, open, togglePause,
        isPending: () => pending,
        settings() {
            // Read again at capture/upload boundaries, including between file-watch notifications.
            reload();
            return { ...settings, enabled: state().enabled && !pending };
        },
        setLooking(value) { looking = value; },
        requestIfPending() { if (pending) requestConsent(); },
        start() {
            reload();
            fs.watchFile(file, { interval: 1000, persistent: false }, reload);
        },
        stop() {
            fs.unwatchFile(file, reload);
            clearTimeout(resumeTimer);
        },
    };
}

module.exports = { createObserveControls };
