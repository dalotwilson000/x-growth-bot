#!/usr/bin/env python3
"""Render original social graphics for a set of posts.

Design goals:
  - look like something a real political account publishes (bold quote card,
    clean type, flag palette), NOT like an API bot
  - 100% original artwork generated locally with Pillow (no scraped/copyrighted
    images, no synthetic photos of real people)
  - 1600x900 JPEG/PNG under 5 MB for X media upload
"""
import json
import os
import random
import textwrap
from datetime import datetime
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[1]
os.environ.setdefault("TZ", "America/Los_Angeles")
from zoneinfo import ZoneInfo  # noqa: E402

DAY = os.environ.get("CONTENT_DAY") or datetime.now(
    ZoneInfo(os.environ.get("TIMEZONE", "America/Los_Angeles"))).strftime("%Y-%m-%d")

CONTENT = ROOT / "data" / "daily" / f"content-{DAY}.json"
OUTDIR = ROOT / "data" / "media" / DAY
OUTDIR.mkdir(parents=True, exist_ok=True)

FONT_DIR = Path("/System/Library/Fonts/Supplemental")
FONT_SERIF = FONT_DIR / "Georgia Bold.ttf"
FONT_SERIF_REG = FONT_DIR / "Georgia.ttf"
FONT_SANS = FONT_DIR / "Arial Bold.ttf"
FONT_SANS_REG = FONT_DIR / "Arial.ttf"

W, H = 1600, 900

PALETTES = [
    {"bg": (8, 24, 56), "accent": (196, 30, 58), "text": (245, 246, 250), "sub": (168, 186, 214)},
    {"bg": (18, 18, 20), "accent": (178, 32, 52), "text": (248, 248, 248), "sub": (168, 168, 176)},
    {"bg": (30, 12, 16), "accent": (214, 160, 62), "text": (248, 242, 232), "sub": (198, 170, 140)},
    {"bg": (10, 30, 28), "accent": (200, 46, 46), "text": (242, 248, 246), "sub": (160, 190, 182)},
]


def font(path, size):
    try:
        return ImageFont.truetype(str(path), size)
    except Exception:
        return ImageFont.load_default()


def gradient(size, top, bottom):
    img = Image.new("RGB", (1, size[1]))
    for y in range(size[1]):
        t = y / max(1, size[1] - 1)
        img.putpixel((0, y), tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))
    return img.resize(size, Image.BILINEAR)


def wrap(draw, text, fnt, max_width):
    words = text.split()
    lines, line = [], ""
    for word in words:
        trial = (line + " " + word).strip()
        if draw.textlength(trial, font=fnt) <= max_width:
            line = trial
        else:
            if line:
                lines.append(line)
            line = word
    if line:
        lines.append(line)
    return lines


def pick_headline(text, category):
    """Choose a punchy 6-12 word pull-quote from the post body."""
    clean = text.replace("\u201c", "").replace("\u201d", "").replace("\u2019", "'")
    sentences = [s.strip() for s in clean.replace("!", ".").replace("?", ".").split(".") if s.strip()]
    if not sentences:
        return clean[:120]
    best = None
    for s in sentences:
        words = s.split()
        if not (5 <= len(words) <= 16):
            continue
        score = len(words) + (3 if any(w.isupper() for w in words) else 0)
        if category == "faith":
            score += 2
        if best is None or score > best[0]:
            best = (score, s)
    return best[1] if best else sentences[0]


def render(post, index, out_path):
    rnd = random.Random(f"{post.get('text','')[:40]}{index}")
    pal = PALETTES[index % len(PALETTES)]

    bg = gradient((W, H), pal["bg"], tuple(max(0, c - 12) for c in pal["bg"]))

    # soft glow
    glow = Image.new("RGB", (W, H), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gx, gy = rnd.randint(200, W - 200), rnd.randint(120, H - 120)
    gd.ellipse([gx - 320, gy - 320, gx + 320, gy + 320], fill=tuple(min(255, c + 22) for c in pal["accent"]))
    glow = glow.filter(ImageFilter.GaussianBlur(190))
    img = Image.blend(bg, glow, 0.22)

    d = ImageDraw.Draw(img)

    # top accent bar
    d.rectangle([0, 0, W, 14], fill=pal["accent"])
    # faint flag stripes in the corner
    for i in range(7):
        y = H - 150 + i * 14
        d.rectangle([W - 330, y, W, y + 7], fill=(120, 20, 35) if i % 2 == 0 else (235, 235, 240))

    headline = pick_headline(post.get("text", ""), post.get("category", ""))
    fnt = font(FONT_SERIF, 74)
    lines = wrap(d, headline, fnt, W - 300)
    if len(lines) > 6:
        lines = lines[:6]
        lines[-1] = lines[-1].rstrip(",.;:") + "\u2026"

    line_h = 96
    total_h = len(lines) * line_h
    y = (H - total_h) // 2 - 30

    # opening quote mark
    qf = font(FONT_SERIF, 190)
    d.text((120, y - 150), "\u201c", font=qf, fill=tuple(min(255, c + 30) for c in pal["accent"]))

    for line in lines:
        d.text((150, y), line, font=fnt, fill=pal["text"])
        y += line_h

    # signature bar
    d.rectangle([150, H - 185, 150 + 92, H - 179], fill=pal["accent"])
    d.text((150, H - 160), "THOMPSONLAID", font=font(FONT_SANS, 34), fill=pal["sub"])
    d.text((150, H - 120), "Faith \u00b7 Family \u00b7 Country", font=font(FONT_SANS_REG, 26), fill=pal["sub"])

    img.save(out_path, "JPEG", quality=88, optimize=True)
    return out_path


def main():
    content = json.loads(CONTENT.read_text())
    policy = json.loads((ROOT / "config" / "policy.json").read_text())
    target = policy["publishing"]["media"]["attachImagesToPostsPerDay"]

    originals = content.get("originals", [])
    # attach to a spread of posts: every Nth original, skipping the first (just posted)
    if not originals:
        print("no originals to illustrate")
        return
    step = max(1, len(originals) // target)
    chosen = list(range(step - 1, len(originals), step))[:target]

    made = []
    for i in chosen:
        post = originals[i]
        path = OUTDIR / f"{i:02d}.jpg"
        render(post, i, path)
        size = path.stat().st_size
        made.append({"index": i, "file": str(path.relative_to(ROOT)), "bytes": size,
                     "text": post.get("text", "")[:60]})

    (ROOT / "data" / "media" / f"manifest-{DAY}.json").write_text(json.dumps({
        "date": DAY, "count": len(made), "items": made}, indent=2))
    print(f"rendered {len(made)} graphics for {DAY} -> {OUTDIR}")
    for m in made:
        print(f"  {m['file']}  {m['bytes']//1024} KB  {m['text']}...")


if __name__ == "__main__":
    main()
