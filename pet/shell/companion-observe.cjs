const fs = require('node:fs');
const { defaultSettings, loadSettings, saveSettings, isPaused } = require('../observe/settings.cjs');

const POLICY_FIELDS = Object.keys(defaultSettings());

function observationPolicy(settings) {
    // Shared relay budget updates must not invalidate a pending frame request.
    return Object.fromEntries(POLICY_FIELDS.map(key => [key, settings[key]]));
}

// Why the switch is greyed out, keyed by the reason main.cjs reports.
const UNAVAILABLE = {
    'need-life': { title: '需要新开一段', detail: '在启动器的桌面闲聊里「新开一段」相处再进入，就能开启' },
    'need-entry': { title: '需要从世界进入', detail: '在启动器里选好世界和这段相处记录，再进入就能开启' },
    'legacy-life': { title: '旧记录还没升级', detail: '这段相处记录还在用旧服务。想用屏幕观察，请在桌面闲聊里「新开一段」' },
    reenter: { title: '需要重新进入', detail: '在启动器里先退出这个世界，再重新进入' },
};

function createObserveControls({ file, available, unavailableHint = null, onChange, requestConsent, openPath, lookNow }) {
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
        // Say why the switch is greyed out instead of leaving it silent.
        const reason = available ? null : UNAVAILABLE[unavailableHint] ?? UNAVAILABLE.reenter;
        const hint = available ? [] : [{ label: reason.detail, enabled: false }, { type: 'separator' }];
        return { label: available ? '屏幕观察' : `屏幕观察（${reason.title}）`, submenu: [
            ...hint,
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
