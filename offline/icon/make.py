"""Makes the app's icon: Jan's waving hand with the "no connection" icon of
Windows 7 at its lower left. Needs Pillow; run it after changing a picture here.

hand.png is Jan's icon, network-*.png are the sizes Windows has the other one in.
That one is always half as large as the hand: 32 pixels on 64. Where there is no
picture of that size, the nearest one is stretched to it."""
import io
import struct
from pathlib import Path

from PIL import Image

HERE = Path(__file__).parent
ROOT = HERE.parent.parent
hand = Image.open(HERE / 'hand.png').convert('RGBA')


def network(size):
    nearest = min((16, 20, 24, 32), key=lambda there: abs(there - size))
    image = Image.open(HERE / f'network-{nearest}.png').convert('RGBA')
    return image if nearest == size else image.resize((size, size), Image.BILINEAR)


def icon(size):
    base = hand if size == hand.width else hand.resize((size, size), Image.LANCZOS)
    layer = Image.new('RGBA', base.size)
    layer.paste(network(size // 2), (round(size / 64), round(size * 30 / 64)))
    return Image.alpha_composite(base, layer)


def ico(path, sizes):
    images = []
    for size in sizes:
        image = icon(size)
        if size < 256:  # not every program takes a PNG for these
            data = struct.pack('<IiiHHIIiiII', 40, size, 2 * size, 1, 32, 0, 0, 0, 0, 0, 0)
            data += image.transpose(Image.FLIP_TOP_BOTTOM).tobytes('raw', 'BGRA')
            data += bytes((size + 31) // 32 * 4 * size)
        else:
            png = io.BytesIO()
            image.save(png, 'PNG', optimize=True)
            data = png.getvalue()
        images.append((size, data))
    offset = 6 + 16 * len(images)
    head = struct.pack('<HHH', 0, 1, len(images))
    for size, data in images:
        head += struct.pack('<BBBBHHII', size % 256, size % 256, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    path.write_bytes(head + b''.join(data for _, data in images))


if __name__ == '__main__':
    for name in ('src-tauri/app-icon.png', 'src-tauri/icons/icon.png', 'web-app/public/images/jan-logo.png'):
        icon(512).save(ROOT / name, optimize=True)
    # Tauri takes the first one for the window.
    ico(ROOT / 'src-tauri/app-icon.ico', (32, 16, 20, 24, 40, 48, 64, 128, 256))
    ico(ROOT / 'src-tauri/static/swagger-ui/favicon.ico', (16, 32, 48))
