// Window geometry for the companion page. The character stands in the window's bottom corner on `side`; an optional
// transparent gutter (outer side and bottom) lets her right-click ring open around the cursor even at her edge.
// Anchors always name the character's outer bottom corner, so they stay valid when the gutter changes.
const NO_GUTTER = Object.freeze({ x: 0, y: 0 });

function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

function clampBounds(bounds, area) {
    const width = clamp(bounds.width, 240, Math.min(1600, area.width));
    const height = clamp(bounds.height, 240, Math.min(1200, area.height));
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

module.exports = { anchor, fromAnchor, characterStrip, clampBounds, layout, normalGutter };
