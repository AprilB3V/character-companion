const { execFile } = require('node:child_process');
const path = require('node:path');
const { workerEnvironment } = require('./sampler-env.cjs');

function recognizeText(pngBuffer, { signal, platform = process.platform, run = execFile } = {}) {
    if (platform !== 'win32' || signal?.aborted || !Buffer.isBuffer(pngBuffer) || !pngBuffer.length) {
        return Promise.resolve(null);
    }
    return new Promise(resolve => {
        try {
            const child = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
                '-File', path.join(__dirname, 'ocr.ps1')], {
                windowsHide: true, timeout: 9000, maxBuffer: 1024 * 1024, encoding: 'utf8', signal,
                env: workerEnvironment(),
            }, (error, output) => {
                if (error || signal?.aborted) return resolve(null);
                try {
                    const result = JSON.parse(output);
                    resolve(typeof result?.text === 'string' ? result.text : null);
                } catch { resolve(null); }
            });
            // An unavailable OCR engine can exit before consuming the pipe.
            child.stdin.on('error', () => {});
            child.stdin.end(pngBuffer);
        } catch { resolve(null); }
    });
}

module.exports = { recognizeText };
