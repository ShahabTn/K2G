# Rebuilds the app icon from build/logo.png:  python3 build/make-icon.py  (needs Pillow)
from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parent.parent
TILE = (30, 35, 48, 255)  # dark background, so the cream mark stands out
S = 1024

logo = Image.open(root / 'build/logo.png').convert('RGBA')
# Crop to the visible mark, ignoring faint stray pixels.
mark = logo.crop(logo.getchannel('A').point(lambda a: 255 if a > 40 else 0).getbbox())
scale = 640 / mark.width
mark = mark.resize((640, round(mark.height * scale)), Image.LANCZOS)

tile = Image.new('RGBA', (S * 4, S * 4), (0, 0, 0, 0))
ImageDraw.Draw(tile).rounded_rectangle([400, 400, S * 4 - 400, S * 4 - 400], radius=740, fill=TILE)
icon = tile.resize((S, S), Image.LANCZOS)
icon.alpha_composite(mark, ((S - mark.width) // 2, (S - mark.height) // 2))

icon.save(root / 'build/icon.png')
icon.resize((128, 128), Image.LANCZOS).save(root / 'src/renderer/logo.png')
