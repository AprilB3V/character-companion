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

function anchor(bounds, side) {
    return { side, anchorX: bounds.x + (side === 'right' ? bounds.width : 0), anchorY: bounds.y + bounds.height };
}

function fromAnchor({ side, anchorX, anchorY }, size, area) {
    const { width, height } = clampBounds({ ...size, x: area.x, y: area.y }, area);
    return clampBounds({ width, height, x: anchorX - (side === 'right' ? width : 0), y: anchorY - height }, area);
}

function characterStrip(bounds, side, characterWidth) {
    const width = clamp(characterWidth, 1, bounds.width);
    return { ...bounds, x: bounds.x + (side === 'right' ? bounds.width - width : 0), width };
}

function layout(bounds, previousSide, characterWidth, size, area) {
    const strip = characterStrip(bounds, previousSide, characterWidth);
    const side = strip.x + strip.width / 2 >= area.x + area.width / 2 ? 'right' : 'left';
    return { side, bounds: fromAnchor(anchor(strip, side), size, area) };
}

module.exports = { anchor, fromAnchor, characterStrip, clampBounds, layout };
