# Generate the 16:9 Workshop cover (preview.png) from the Jingjing sprite.
# Usage: python make_cover.py  (run from any directory)
import math
import random
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

WIDTH, HEIGHT = 1280, 720
HERE = Path(__file__).resolve().parent
REPO = HERE.parents[3]
SPRITE_PATH = REPO / "pet" / "assets" / "jingjing" / "smug_closed.png"
OUT_PATH = HERE.parent / "preview.png"
FONT_DIR = Path("C:/Windows/Fonts")
FONT_CJK_BOLD = str(FONT_DIR / "msyhbd.ttc")
FONT_CJK = str(FONT_DIR / "msyh.ttc")
FONT_LATIN = str(FONT_DIR / "bahnschrift.ttf")


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def draw_background():
    img = Image.new("RGB", (WIDTH, HEIGHT))
    top, bottom = (8, 12, 32), (18, 22, 58)
    px = img.load()
    for y in range(HEIGHT):
        row = lerp(top, bottom, y / HEIGHT)
        for x in range(WIDTH):
            px[x, y] = row
    # Nebula glows
    glow = Image.new("RGB", (WIDTH, HEIGHT), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse((700, 40, 1300, 700), fill=(40, 80, 190))
    gd.ellipse((-200, 420, 520, 900), fill=(70, 30, 120))
    gd.ellipse((380, -180, 820, 200), fill=(20, 70, 120))
    glow = glow.filter(ImageFilter.GaussianBlur(140))
    img = add(img, glow)
    # Stars
    rnd = random.Random(20261113)
    sd = ImageDraw.Draw(img)
    for _ in range(260):
        x, y = rnd.randrange(WIDTH), rnd.randrange(HEIGHT)
        b = rnd.randint(110, 255)
        r = rnd.choice([0, 0, 0, 1])
        sd.ellipse((x - r, y - r, x + r, y + r), fill=(b, b, min(255, b + 20)))
    for _ in range(7):
        x, y = rnd.randrange(40, 620), rnd.randrange(30, HEIGHT - 30)
        sparkle(sd, x, y, rnd.randint(5, 9))
    return img


def add(a, b):
    from PIL import ImageChops
    return ImageChops.add(a, b)


def sparkle(d, x, y, s):
    c = (200, 225, 255)
    d.polygon([(x, y - s), (x + s * 0.22, y), (x, y + s), (x - s * 0.22, y)], fill=c)
    d.polygon([(x - s, y), (x, y + s * 0.22), (x + s, y), (x, y - s * 0.22)], fill=c)


def draw_planet(img):
    # Large planet arc at the bottom right, behind the character
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    cx, cy, r = 980, 1180, 640
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(22, 34, 84, 255))
    d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=(110, 170, 255, 200), width=4)
    rim = layer.filter(ImageFilter.GaussianBlur(10))
    img.paste(rim, (0, 0), rim)
    img.paste(layer, (0, 0), layer)


def paste_sprite(img):
    sprite = Image.open(SPRITE_PATH).convert("RGBA")
    sprite = sprite.crop(sprite.getchannel("A").getbbox())
    target_h = 700
    scale = target_h / sprite.height
    sprite = sprite.resize((int(sprite.width * scale), target_h), Image.LANCZOS)
    x = WIDTH - sprite.width - 40
    y = HEIGHT - sprite.height + 10
    # Soft blue halo behind the sprite
    alpha = sprite.getchannel("A")
    halo = Image.new("RGBA", sprite.size, (120, 180, 255, 0))
    halo.putalpha(alpha.point(lambda v: 150 if v > 0 else 0))
    halo = halo.filter(ImageFilter.GaussianBlur(22))
    img.paste(halo, (x, y), halo)
    img.paste(sprite, (x, y), sprite)


def text_with_glow(img, pos, text, font, fill, glow=(80, 150, 255), radius=10, stroke=0, stroke_fill=None):
    layer = Image.new("RGBA", img.size, (0, 0, 0, 0))
    ImageDraw.Draw(layer).text(pos, text, font=font, fill=glow + (220,), stroke_width=stroke + 4, stroke_fill=glow + (220,))
    layer = layer.filter(ImageFilter.GaussianBlur(radius))
    img.paste(layer, (0, 0), layer)
    ImageDraw.Draw(img).text(pos, text, font=font, fill=fill, stroke_width=stroke, stroke_fill=stroke_fill)


def draw_texts(img):
    d = ImageDraw.Draw(img)
    left = 72
    # Small label
    label_font = ImageFont.truetype(FONT_CJK_BOLD, 40)
    d.text((left, 118), "深空当铺：", font=label_font, fill=(150, 195, 255))
    # Main title
    title_font = ImageFont.truetype(FONT_CJK_BOLD, 118)
    text_with_glow(img, (left - 4, 170), "可能有人陪", title_font, (255, 255, 255), stroke=2, stroke_fill=(30, 50, 120))
    # English subtitle
    en_font = ImageFont.truetype(FONT_LATIN, 50)
    en_font.set_variation_by_name("Bold")
    d = ImageDraw.Draw(img)
    d.text((left, 330), "Probably AI Companion", font=en_font, fill=(255, 214, 110))
    # Divider
    d.line((left, 410, left + 520, 410), fill=(110, 160, 255), width=3)
    # Tagline
    tag_font = ImageFont.truetype(FONT_CJK, 32)
    d.text((left, 436), "看店 · 出门 · 来客，鲸鲸都在旁边", font=tag_font, fill=(215, 228, 255))
    d.text((left, 484), "一位嘴毒但靠谱的 AI 搭档", font=tag_font, fill=(215, 228, 255))
    # Pill
    pill_font = ImageFont.truetype(FONT_CJK_BOLD, 26)
    pill = "读取模组 · 需配合桌面伴侣"
    tw = d.textlength(pill, font=pill_font)
    d.rounded_rectangle((left, 566, left + tw + 40, 614), radius=24, fill=(40, 70, 160), outline=(120, 175, 255), width=2)
    d.text((left + 20, 573), pill, font=pill_font, fill=(235, 242, 255))


def main():
    img = draw_background().convert("RGBA")
    draw_planet(img)
    paste_sprite(img)
    draw_texts(img)
    img.convert("RGB").save(OUT_PATH, optimize=True)
    print(OUT_PATH, img.size, OUT_PATH.stat().st_size)


if __name__ == "__main__":
    main()
