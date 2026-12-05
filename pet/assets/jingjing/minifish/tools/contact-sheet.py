# Build a comparison sheet of mini-whale candidates at 64px and 48px on light and dark desktops.
# Usage: python contact-sheet.py <raw-dir> <out-png>
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

PAPER = (251, 244, 228)
DARK = (30, 34, 48)
INK = (43, 45, 66)
SIZES = (64, 48)
CELL = 150


def trimmed(path: Path) -> Image.Image:
    image = Image.open(path).convert('RGBA')
    mask = image.getchannel('A').point(lambda v: 255 if v > 40 else 0)
    box = mask.getbbox() or (0, 0, *image.size)
    image = image.crop(box)
    side = max(image.size)
    square = Image.new('RGBA', (side, side), (0, 0, 0, 0))
    square.paste(image, ((side - image.width) // 2, (side - image.height) // 2))
    return square


def font(size: int):
    for name in ('msyh.ttc', 'simhei.ttf'):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def main() -> None:
    raw, out = Path(sys.argv[1]), Path(sys.argv[2])
    files = sorted(p for p in raw.glob('*.png') if not p.stem.endswith('_v1'))
    columns = ['原图', '64px 浅底', '48px 浅底', '64px 深底', '48px 深底', '48px 放大看像素']
    width, height = CELL * len(columns) + 160, CELL * len(files) + 50
    sheet = Image.new('RGB', (width, height), PAPER)
    draw = ImageDraw.Draw(sheet)
    label, small = font(22), font(16)
    for c, name in enumerate(columns):
        draw.text((160 + c * CELL + 10, 14), name, fill=INK, font=small)
    for r, path in enumerate(files):
        y = 50 + r * CELL
        art = trimmed(path)
        draw.text((12, y + CELL // 2 - 12), path.stem.split('_')[0], fill=INK, font=label)
        draw.text((12, y + CELL // 2 + 14), path.stem.split('_', 1)[-1][:14], fill=INK, font=small)
        cells = [
            (art.resize((130, 130), Image.LANCZOS), PAPER),
            (art.resize((64, 64), Image.LANCZOS), PAPER),
            (art.resize((48, 48), Image.LANCZOS), PAPER),
            (art.resize((64, 64), Image.LANCZOS), DARK),
            (art.resize((48, 48), Image.LANCZOS), DARK),
            (art.resize((48, 48), Image.LANCZOS).resize((130, 130), Image.NEAREST), DARK),
        ]
        for c, (tile, background) in enumerate(cells):
            x = 160 + c * CELL
            draw.rectangle((x, y, x + CELL - 10, y + CELL - 10), fill=background, outline=INK, width=2)
            sheet.paste(tile, (x + (CELL - 10 - tile.width) // 2, y + (CELL - 10 - tile.height) // 2), tile)
    sheet.save(out)
    print(out, sheet.size, [p.name for p in files])


if __name__ == '__main__':
    main()
