const { spawn } = require('node:child_process');
const path = require('node:path');
const { createInterface } = require('node:readline');

const DESKTOP_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']);

function validRect(rect) {
    return rect && [rect.left, rect.top, rect.right, rect.bottom].every(Number.isInteger)
        && rect.right > rect.left && rect.bottom > rect.top;
}

// null means no observation. Clicking our own tray or window should not end a fullscreen session.
function parseFullscreenSample(line, ownProcessId) {
    let sample;
    try { sample = JSON.parse(line); } catch { return null; }
    if (!Number.isInteger(sample?.processId) || sample.processId <= 0 || sample.processId === ownProcessId
        || typeof sample.className !== 'string' || !sample.className) return null;
    if (DESKTOP_CLASSES.has(sample.className)) return false;
    const { bounds, monitor } = sample;
    if (!validRect(bounds) || !validRect(monitor)) return null;
    return bounds.left <= monitor.left && bounds.top <= monitor.top
        && bounds.right >= monitor.right && bounds.bottom >= monitor.bottom;
}

function watchFullscreen(onChange, { platform = process.platform, spawnProcess = spawn, initiallyActive = false } = {}) {
    // A restarted automatic mini must still restore if the foreground sampler is unavailable.
    function unavailable() {
        if (initiallyActive) onChange(false);
        return () => {};
    }
    if (platform !== 'win32') return unavailable();
    let child;
    try {
        child = spawnProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
            '-File', path.join(__dirname, 'companion-fullscreen.ps1')], {
            windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
        });
    } catch { return unavailable(); }

    let active = initiallyActive;
    let stopped = false;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
        const next = parseFullscreenSample(line, process.pid);
        if (stopped || next === null || next === active) return;
        active = next;
        onChange(active);
    });
    const disconnected = () => {
        if (stopped) return;
        stopped = true;
        lines.close();
        if (active) onChange(false);
    };
    child.on('error', disconnected);
    child.once('close', disconnected);
    lines.once('error', () => { disconnected(); child.kill(); });
    return () => {
        if (stopped) return;
        stopped = true;
        lines.close();
        child.kill();
    };
}

module.exports = { parseFullscreenSample, watchFullscreen };
