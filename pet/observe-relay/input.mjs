const CATEGORIES = new Set(['coding', 'browsing', 'video', 'gaming', 'meeting', 'chat', 'office', 'other']);
const UUID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const IMAGE_PREFIX = 'data:image/jpeg;base64,';
const MAX_JPEG_BYTES = 600 * 1024;

export function observeError(status, message) {
    return Object.assign(new Error(message), { status });
}

function safeText(value) {
    return typeof value === 'string' && !/data\s*:[^,\s]{0,200},|data\s*:\s*image\//i.test(value);
}

export function readObservation(body) {
    const invalid = () => { throw observeError(400, '观察记录格式不正确。'); };
    if (body.v !== 1 || typeof body.id !== 'string' || !UUID.test(body.id) || !safeText(body.at)
        || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(body.at) || !Number.isFinite(Date.parse(body.at))) invalid();
    const { id, at, category, requested } = body;
    if (requested !== undefined && (!safeText(requested) || !requested.trim() || [...requested].length > 64
        || /[\u0000-\u001f\u007f]|data\s*:|;base64,/i.test(requested))) invalid();
    const requestField = requested === undefined ? {} : { requested };
    if (body.skipped != null || ['chat', 'private', 'skipped'].includes(category)) {
        if (![...CATEGORIES, 'private', 'skipped'].includes(category)
            || (body.skipped != null && (!safeText(body.skipped) || !body.skipped.trim()))) invalid();
        return { id, at, ...requestField, v: 1, app: null, category, skipped: body.skipped || (category === 'chat' ? '在聊天' : '隐私窗口') };
    }
    const { app, title, tier, ocr, change, dwellSec, quiet, visionAllowed } = body;
    if (!CATEGORIES.has(category) || !safeText(app) || !['window', 'diff', 'ocr'].includes(tier)
        || (title != null && !safeText(title)) || (ocr != null && (!safeText(ocr) || [...ocr].length > 1500))
        || !Number.isFinite(change) || change < 0 || change > 1 || !Number.isFinite(dwellSec) || dwellSec < 0
        || typeof visionAllowed !== 'boolean' || !quiet || typeof quiet !== 'object' || Array.isArray(quiet)
        || !['fullscreen', 'meeting', 'game'].every(key => typeof quiet[key] === 'boolean')
        || !Object.values(quiet).every(flag => typeof flag === 'boolean')) invalid();
    return { v: 1, id, at, ...requestField, app, category, title, tier, ocr, change, dwellSec, quiet, visionAllowed };
}

// Read the JPEG dimensions in memory without an image decoder or a temporary file.
export function validFrameImage(image) {
    if (typeof image !== 'string' || !image.startsWith(IMAGE_PREFIX)) return false;
    const encoded = image.slice(IMAGE_PREFIX.length);
    if (!encoded.length || encoded.length > Math.ceil(MAX_JPEG_BYTES / 3) * 4 || encoded.length % 4
        || !/^[a-z\d+/]+={0,2}$/i.test(encoded)) return false;
    const jpeg = Buffer.from(encoded, 'base64');
    if (jpeg.length < 14 || jpeg.length > MAX_JPEG_BYTES || jpeg.readUInt16BE(0) !== 0xffd8
        || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) return false;
    let offset = 2;
    while (offset + 4 < jpeg.length && jpeg[offset++] === 0xff) {
        while (jpeg[offset] === 0xff) offset++;
        const marker = jpeg[offset++];
        if (offset + 2 > jpeg.length || marker === 0xda || marker === 0xd9) return false;
        const length = jpeg.readUInt16BE(offset);
        if (length < 2 || offset + length > jpeg.length) return false;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
            if (length < 8) return false;
            const height = jpeg.readUInt16BE(offset + 3);
            const width = jpeg.readUInt16BE(offset + 5);
            return height > 0 && width > 0 && Math.max(height, width) <= 1280;
        }
        offset += length;
    }
    return false;
}
