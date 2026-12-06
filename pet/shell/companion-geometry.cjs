// Window geometry for the companion page. The character stands in the window's bottom corner on `side`; an optional
// transparent gutter (outer side and bottom) lets her right-click ring open around the cursor even at her edge.
// Anchors always name the character's outer bottom corner, so they stay valid when the gutter changes.
const NO_GUTTER = Object.freeze({ x: 0, y: 0 });
const MINI_SIZE = Object.freeze({ mode: 'mini', width: 72, height: 72 });
const MINI_BUBBLE_SIZE = Object.freeze({ ...MINI_SIZE, width: 352 });
const SNAP_DISTANCE = 24;
const EDGE_GAP = 4;

function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

function clampBounds(bounds, area, mode = bounds.mode) {
    const minimum = mode === 'mini' ? MINI_SIZE.width : 240;
    const width = clamp(bounds.width, minimum, Math.min(1600, area.width));
    const height = clamp(bounds.height, minimum, Math.min(1200, area.height));
    return {
        x: clamp(bounds.x, area.x, area.x + area.width - width),
        y: clamp(bounds.y, area.y, area.y + area.height - height),
        width, height,
    };
}

function normalGutter(gutter) {
    const pick = value => Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
    return { x: pick(gutter?.x), y: pick(gutter?.y) };
}

function anchor(bounds, side, gutter = NO_GUTTER) {
    const { x, y } = normalGutter(gutter);
    return { side, anchorX: bounds.x + (side === 'right' ? bounds.width - x : x), anchorY: bounds.y + bounds.height - y };
}

function fromAnchor({ side, anchorX, anchorY }, size, area, gutter = NO_GUTTER) {
    if (size.mode === 'mini') {
        // Place the whale first. A preview can use only the remaining space on its inward side.
        const whale = clampBounds({
            ...MINI_SIZE, x: anchorX - (side === 'right' ? MINI_SIZE.width : 0), y: anchorY - MINI_SIZE.height,
        }, area);
        const right = whale.x + whale.width;
        const available = side === 'right' ? right - area.x : area.x + area.width - whale.x;
        const width = clamp(size.width, whale.width, available);
        return { ...whale, x: side === 'right' ? right - width : whale.x, width };
    }
    const g = normalGutter(gutter);
    // Clamp the window without its gutter to the work area; the gutter may hang off screen.
    const inner = { width: size.width - g.x, height: size.height - g.y };
    const { width, height } = clampBounds({ ...inner, x: area.x, y: area.y }, area);
    const placed = clampBounds({ width, height, x: anchorX - (side === 'right' ? width : 0), y: anchorY - height }, area);
    return { x: placed.x - (side === 'right' ? 0 : g.x), y: placed.y, width: placed.width + g.x, height: placed.height + g.y };
}

function characterStrip(bounds, side, characterWidth, gutter = NO_GUTTER) {
    const { x } = normalGutter(gutter);
    const width = clamp(characterWidth, 1, Math.max(1, bounds.width - x));
    return { ...bounds, x: bounds.x + (side === 'right' ? bounds.width - x - width : x), width };
}

function layout(bounds, previousSide, characterWidth, size, area, previousGutter = NO_GUTTER, gutter = previousGutter) {
    const strip = characterStrip(bounds, previousSide, characterWidth, previousGutter);
    const side = strip.x + strip.width / 2 >= area.x + area.width / 2 ? 'right' : 'left';
    const corner = { side, anchorX: strip.x + (side === 'right' ? strip.width : 0), anchorY: bounds.y + bounds.height - normalGutter(previousGutter).y };
    return { side, bounds: fromAnchor(corner, size, area, gutter) };
}

function snapCoordinate(start, length, areaStart, areaLength) {
    const last = areaStart + areaLength - length;
    const firstGap = start - areaStart;
    const lastGap = last - start;
    if (Math.min(firstGap, lastGap) > SNAP_DISTANCE) return start;
    const gap = Math.min(EDGE_GAP, last - areaStart);
    return firstGap <= lastGap ? areaStart + gap : last - gap;
}

function snapMini(bounds, side, area) {
    const whale = characterStrip(bounds, side, MINI_SIZE.width);
    const x = snapCoordinate(whale.x, whale.width, area.x, area.width);
    const y = snapCoordinate(whale.y, whale.height, area.y, area.height);
    const corner = anchor({ ...whale, x, y }, side);
    return fromAnchor(corner, { ...MINI_SIZE, width: bounds.width }, area);
}

module.exports = { anchor, fromAnchor, characterStrip, clampBounds, layout, normalGutter, MINI_SIZE, MINI_BUBBLE_SIZE, snapMini };
