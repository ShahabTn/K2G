# Rebuilds the app icon from build/logo.png:  python3 build/make-icon.py  (needs Pillow)
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw

root = Path(__file__).resolve().parent.parent
S = 1024

logo = Image.open(root / 'build/logo.png').convert('RGB')
TILE = logo.getpixel((0, 0))  # the logo's own background colour
# Crop to the mark: everything that differs clearly from the background.
diff = ImageChops.difference(logo, Image.new('RGB', logo.size, TILE)).convert('L')
mark = logo.crop(diff.point(lambda v: 255 if v > 30 else 0).getbbox())
mark = mark.resize((640, round(mark.height * 640 / mark.width)), Image.LANCZOS).convert('RGBA')

tile = Image.new('RGBA', (S * 4, S * 4), (0, 0, 0, 0))
ImageDraw.Draw(tile).rounded_rectangle([400, 400, S * 4 - 400, S * 4 - 400], radius=740, fill=TILE)
icon = tile.resize((S, S), Image.LANCZOS)
icon.alpha_composite(mark, ((S - mark.width) // 2, (S - mark.height) // 2))

icon.save(root / 'build/icon.png')
icon.resize((128, 128), Image.LANCZOS).save(root / 'src/renderer/logo.png')
