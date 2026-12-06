// Portrait stage for the companion page: drives the shared PortraitPainter every frame and answers
// "is the pointer over her?" from the painted canvas alpha (used for per-pixel click-through).
import { PortraitPainter } from '/presentation-painter.mjs';
import { normalizeConfig } from '/presentation-model.mjs';

const MOUTH_FLAP_MS = 120;
const ALPHA_HIT = 24;

export async function createStage(canvas, { assetBase = '/assets/jingjing', ambient = true } = {}) {
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const base = { assetBase, ambient, reducedMotion };
    const painter = new PortraitPainter(canvas, normalizeConfig(base));
    const view = { state: 'idle', emotion: 'neutral', mouth: 'closed', floatY: 0, lines: [], text: '', indicator: false, innerOS: '', yieldText: '' };
    const context = canvas.getContext('2d', { willReadFrequently: true });
    let talkingUntil = 0;
    let reactUntil = 0;
    let restingEmotion = 'neutral';
    let frameId = null;

    function layout() {
        const rect = canvas.getBoundingClientRect();
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        const width = Math.max(160, Math.round(rect.width));
        const height = Math.max(160, Math.round(rect.height));
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
        const size = Math.min(width, height) * 0.96;
        painter.config = normalizeConfig({ ...base, width, height, portraitWidth: size, portraitHeight: size, portraitX: (width - size) / 2, portraitY: height - size });
    }

    function frame(time) {
        const talking = time < talkingUntil;
        view.mouth = talking && Math.floor(time / MOUTH_FLAP_MS) % 2 === 0 ? 'open' : 'closed';
        if (view.state === 'speaking' && !talking) view.state = 'idle';
        if (reactUntil && time > reactUntil) { reactUntil = 0; view.emotion = restingEmotion; }
        view.indicator = view.state === 'listening' || view.state === 'thinking';
        view.time = time;
        painter.paint(view);
        frameId = requestAnimationFrame(frame);
    }

    layout();
    new ResizeObserver(layout).observe(canvas);
    await painter.loadAssets();
    frameId = requestAnimationFrame(frame);

    return {
        // A resident mini whale has no visible portrait to paint.
        setVisible(visible) {
            if (visible && frameId === null) frameId = requestAnimationFrame(frame);
            if (!visible) { cancelAnimationFrame(frameId); frameId = null; }
        },
        setState(state) { if (!(state === 'idle' && performance.now() < talkingUntil)) view.state = state; },
        setEmotion(emotion) { restingEmotion = emotion || 'neutral'; if (!reactUntil) view.emotion = restingEmotion; },
        // Keep the mouth moving while text is still arriving or being typed out.
        talk(ms) { view.state = 'speaking'; talkingUntil = Math.max(talkingUntil, performance.now() + ms); },
        // Short reaction (hop + temporary expression) without changing the resting emotion.
        react(emotion, ms = 900) { view.emotion = emotion; view.state = 'speaking'; talkingUntil = performance.now() + 300; reactUntil = performance.now() + ms; },
        /** True when (clientX, clientY) lands on a visibly painted pixel of the canvas. */
        hit(clientX, clientY) {
            const rect = canvas.getBoundingClientRect();
            if (clientX < rect.left || clientY < rect.top || clientX >= rect.right || clientY >= rect.bottom) return false;
            const x = Math.floor((clientX - rect.left) * canvas.width / rect.width);
            const y = Math.floor((clientY - rect.top) * canvas.height / rect.height);
            try { return context.getImageData(x, y, 1, 1).data[3] > ALPHA_HIT; } catch { return true; }
        },
    };
}
