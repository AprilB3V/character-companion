// OCR runs in the shared observe worker (Windows.Media.Ocr, offline). Returns text or null.
async function recognizeText(pngBuffer, { signal, worker, platform = process.platform } = {}) {
    if (platform !== 'win32' || !worker || signal?.aborted || !Buffer.isBuffer(pngBuffer) || !pngBuffer.length) return null;
    const reply = await worker.request('ocr', { png: pngBuffer.toString('base64') }, { signal, timeoutMs: 9000 });
    return typeof reply?.text === 'string' ? reply.text : null;
}

module.exports = { recognizeText };
