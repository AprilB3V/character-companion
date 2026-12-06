// Windows OCR misreads UI text once a high-DPI frame is scaled down; it reads the physical pixels up to this edge.
const OCR_EDGE = 4096;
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

function createCapture({ nativeImage, worker, ownPid = process.pid }) {
    // The worker returns blocked focus checks separately from other capture failures.
    return async (target, small, signal) => {
        const { monitor, windowId } = target ?? {};
        if (signal?.aborted || !monitor || !windowId || !worker) return null;
        const width = monitor.right - monitor.left;
        const height = monitor.bottom - monitor.top;
        if (width <= 0 || height <= 0) return null;
        const size = fitSize(width, height, small ? GRAY_SIZE.width : OCR_EDGE, small ? GRAY_SIZE.height : OCR_EDGE);
        const reply = await worker.request('capture', {
            windowId, left: monitor.left, top: monitor.top, right: monitor.right, bottom: monitor.bottom, ...size,
            ...(target.foreground && { foreground: target.foreground }),
            ownPid, ...(target.behindOwn === true && { behindOwn: true }),
        }, { signal, timeoutMs: 5000 });
        if (signal?.aborted || !reply) return null;
        if (reply.reason === 'password') return { password: true };
        if (target.foreground && reply.reason === 'focus-unknown') return { focusUnknown: true };
        if (typeof reply.png !== 'string' || !reply.png) return null;
        const image = nativeImage.createFromBuffer(Buffer.from(reply.png, 'base64'));
        return image.isEmpty() ? null : image;
    };
}

module.exports = { createCapture, difference, grayscale, encodeJpeg };
