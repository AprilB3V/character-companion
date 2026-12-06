const { execFile } = require('node:child_process');
const path = require('node:path');
const { workerEnvironment } = require('./sampler-env.cjs');

const OCR_EDGE = 1280;
const JPEG_LIMIT = 600 * 1024;
const GRAY_SIZE = { width: 64, height: 36 };

function grayscale(image) {
    // Windows NativeImage bitmaps have premultiplied BGRA pixels.
    const bitmap = image.resize(GRAY_SIZE).toBitmap({ scaleFactor: 1 });
    if (bitmap.length !== GRAY_SIZE.width * GRAY_SIZE.height * 4) return null;
    const gray = new Uint8Array(bitmap.length / 4);
    for (let i = 0; i < gray.length; i++) {
        const p = i * 4;
        gray[i] = (29 * bitmap[p] + 150 * bitmap[p + 1] + 77 * bitmap[p + 2]) >> 8;
    }
    return gray;
}

function difference(previous, current) {
    if (!previous || !current || !current.length || previous.length !== current.length) return 0;
    let changed = 0;
    for (let i = 0; i < current.length; i++) {
        if (Math.abs(previous[i] - current[i]) >= 16) changed++;
    }
    return changed / current.length;
}

function fitSize(width, height, maxWidth, maxHeight) {
    const scale = Math.min(1, maxWidth / width, maxHeight / height);
    return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function encodeJpeg(image) {
    const { width, height } = image.getSize(1);
    if (!width || !height) return null;
    const size = fitSize(width, height, 1280, 1280);
    const fitted = image.resize(size);
    for (const quality of [82, 62, 42, 24]) {
        const bytes = fitted.toJPEG(quality);
        if (bytes.length && bytes.length <= JPEG_LIMIT) return bytes;
    }
    return null;
}

function captureRegion({ windowId, monitor, titleHash }, size, signal) {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(__dirname, 'capture-monitor.ps1'), '-WindowId', windowId, '-TitleHash', titleHash,
        '-Left', monitor.left, '-Top', monitor.top, '-Right', monitor.right, '-Bottom', monitor.bottom,
        '-Width', size.width, '-Height', size.height].map(String);
    return new Promise(resolve => {
        execFile('powershell.exe', args, {
            windowsHide: true, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024,
            env: workerEnvironment(), timeout: 5000, signal
        }, (error, bytes) => resolve(error || !bytes?.length ? null : bytes));
    });
}

function displayForMonitor(screen, monitor) {
    const point = screen.screenToDipPoint({
        x: Math.floor((monitor.left + monitor.right) / 2),
        y: Math.floor((monitor.top + monitor.bottom) / 2)
    });
    const display = screen.getDisplayNearestPoint(point);
    const rect = screen.dipToScreenRect(null, display.bounds);
    // Fractional DPI conversions may round a physical edge by a pixel.
    const offsets = [rect.x - monitor.left, rect.y - monitor.top,
        rect.x + rect.width - monitor.right, rect.y + rect.height - monitor.bottom];
    return offsets.every(offset => Math.abs(offset) <= 1) ? display : null;
}

function createCapture({ desktopCapturer, screen, nativeImage, captureMonitor = captureRegion }) {
    return async (target, small, signal) => {
        const { monitor } = target;
        if (signal.aborted || !monitor) return null;
        const width = monitor.right - monitor.left;
        const height = monitor.bottom - monitor.top;
        if (width <= 0 || height <= 0) return null;
        const display = displayForMonitor(screen, monitor);
        if (!display) return null;
        const thumbnail = small && screen.getAllDisplays().length === 1;
        const size = fitSize(width, height, small ? 64 : OCR_EDGE, small ? 36 : OCR_EDGE);
        // Electron enumerates IDs only when multiple screens are present or
        // when OCR/L3 needs the immediate Win32 foreground and password checks.
        const sources = await desktopCapturer.getSources({
            types: ['screen'], thumbnailSize: thumbnail ? size : { width: 0, height: 0 }, fetchWindowIcons: false
        });
        if (signal.aborted) return null;
        const match = sources.find(source => source.display_id === String(display.id));
        if (!match || displayForMonitor(screen, monitor)?.id !== display.id) return null;
        if (thumbnail) return sources.length === 1 && !match.thumbnail.isEmpty() ? match.thumbnail : null;
        if (typeof target.titleHash !== 'string' || !/^[a-f0-9]{64}$/.test(target.titleHash)) return null;
        const bytes = await captureMonitor(target, size, signal);
        if (signal.aborted || !bytes) return null;
        const image = nativeImage.createFromBuffer(bytes);
        return image.isEmpty() ? null : image;
    };
}

module.exports = { createCapture, difference, grayscale, encodeJpeg };
