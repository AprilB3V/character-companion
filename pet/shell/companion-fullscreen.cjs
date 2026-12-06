const { spawn } = require('node:child_process');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { workerEnvironment } = require('../observe/sampler-env.cjs');

const DESKTOP_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']);

function validRect(rect) {
    return rect && [rect.left, rect.top, rect.right, rect.bottom].every(Number.isInteger)
        && rect.right > rect.left && rect.bottom > rect.top;
}

// null means no observation. Clicking our own tray or window should not end a fullscreen session,
// including when the observe sampler reports the window behind ours.
function fullscreenOf(sample, ownProcessId) {
    if (sample?.behindOwn === true) return null;
    if (!Number.isInteger(sample?.processId) || sample.processId <= 0 || sample.processId === ownProcessId
        || typeof sample.className !== 'string' || !sample.className) return null;
    if (DESKTOP_CLASSES.has(sample.className)) return false;
    const { bounds, monitor } = sample;
    if (!validRect(bounds) || !validRect(monitor)) return null;
    return bounds.left <= monitor.left && bounds.top <= monitor.top
        && bounds.right >= monitor.right && bounds.bottom >= monitor.bottom;
}

function parseFullscreenSample(line, ownProcessId) {
    try { return fullscreenOf(JSON.parse(line), ownProcessId); } catch { return null; }
}

function observationOf(sample) {
    const fullscreen = fullscreenOf({ ...sample, behindOwn: false });
    if (fullscreen === null || !validRect(sample.bounds) || !validRect(sample.monitor)
        || typeof sample.windowId !== 'string' || !sample.windowId
        || typeof sample.processName !== 'string' || !sample.processName || typeof sample.title !== 'string'
        || !(sample.isPassword === null || typeof sample.isPassword === 'boolean')
        || !Array.isArray(sample.parentNames) || !sample.parentNames.every(name => typeof name === 'string')
        || !(sample.behindOwn === undefined || typeof sample.behindOwn === 'boolean')) return null;
    return { ...sample, behindOwn: sample.behindOwn === true, fullscreen };
}

function watchFullscreen(onChange, {
    platform = process.platform, spawnProcess = spawn, initiallyActive = false, onSample, sampleTimeoutMs = 4500,
    ownPid = process.pid,
} = {}) {
    // A restarted automatic mini must still restore if the foreground sampler is unavailable.
    function unavailable() {
        if (initiallyActive) onChange(false);
        onSample?.(null);
        return () => {};
    }
    if (platform !== 'win32') return unavailable();
    let child;
    try {
        child = spawnProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', path.join(__dirname, 'companion-fullscreen.ps1'),
            ...(onSample ? ['-Observe', '-OwnPid', String(ownPid)] : [])], {
            windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: workerEnvironment(),
        });
    } catch { return unavailable(); }

    let active = initiallyActive;
    let stopped = false;
    let sampleTimer;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
        if (stopped) return;
        let sample;
        try { sample = JSON.parse(line); } catch { sample = null; }
        if (onSample) {
            const observation = observationOf(sample);
            clearTimeout(sampleTimer);
            // A stalled worker must invalidate any pending capture or relay response.
            if (observation) sampleTimer = setTimeout(() => onSample(null), sampleTimeoutMs).unref();
            onSample(observation);
        }
        const next = fullscreenOf(sample, process.pid);
        if (next === null || next === active) return;
        active = next;
        onChange(active);
    });
    const disconnected = () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(sampleTimer);
        lines.close();
        onSample?.(null);
        if (active) onChange(false);
    };
    child.on('error', disconnected);
    child.once('close', disconnected);
    lines.once('error', () => { disconnected(); child.kill(); });
    return () => {
        if (stopped) return;
        stopped = true;
        clearTimeout(sampleTimer);
        lines.close();
        child.kill();
    };
}

module.exports = { parseFullscreenSample, watchFullscreen };
