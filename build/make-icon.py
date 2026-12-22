# Rebuilds the app icon from build/logo.png:  python3 build/make-icon.py  (needs Pillow)
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw

root = Path(__file__).resolve().parent.parent
S = 1024

logo = Image.open(root / 'build/logo.png').convert('RGB')
# Tile and frame are the app family's colours (Ledger, Vira, SmarTag), not the logo file's grey.
INK, FRAME = (12, 14, 18), (58, 63, 73)
IVORY, GOLD = (244, 238, 223), (232, 185, 74)
BG = logo.getpixel((0, 0))  # the logo file's own background, only used to lift the mark off it
# Crop to the mark: everything that differs clearly from the background.
diff = ImageChops.difference(logo, Image.new('RGB', logo.size, BG)).convert('L')
box = diff.point(lambda v: 255 if v > 30 else 0).getbbox()
# Soft mask, so the edges blend into the new tile without a grey fringe.
alpha = diff.crop(box).point(lambda v: min(255, round(v * 255 / 150)))
# Repaint the mark in the family's ivory and gold. Gold has far more red than blue above the background.
mark = logo.crop(box).convert('RGBA')
mark.putdata([GOLD + (255,) if r - b > 0.35 * (r - BG[0]) and r - b > 6 else IVORY + (255,) for r, g, b, _ in mark.getdata()])
mark.putalpha(alpha)
mark = mark.resize((640, round(mark.height * 640 / mark.width)), Image.LANCZOS)

# Same tile as the family: 824 px on the 1024 canvas, corner radius 26/118, thin frame.
tile = Image.new('RGBA', (S * 4, S * 4), (0, 0, 0, 0))
ImageDraw.Draw(tile).rounded_rectangle([400, 400, S * 4 - 401, S * 4 - 401], radius=742, fill=INK, outline=FRAME, width=55)
icon = tile.resize((S, S), Image.LANCZOS)
icon.alpha_composite(mark, ((S - mark.width) // 2, (S - mark.height) // 2))

icon.save(root / 'build/icon.png')
icon.resize((128, 128), Image.LANCZOS).save(root / 'src/renderer/logo.png')
