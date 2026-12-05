"""Read a native 512-pixel chunk from a reviewed DZI capture without its tile overlap."""
import hashlib
import io
import json
from urllib.parse import urlparse

from PIL import Image


def capture(cache, source, x, y):
    dzi = json.loads(source["dziContent"])["Image"]
    ox, oy = int(dzi["TopLeft"]["X"]), int(dzi["TopLeft"]["Y"])
    width, height = int(dzi["Size"]["Width"]), int(dzi["Size"]["Height"])
    if not (ox <= x < ox + width and oy <= y < oy + height):
        return None
    size = int(dzi["TileSize"])
    assert size == 512 and (x - ox) % size == (y - oy) % size == 0
    tx, ty = (x - ox) // size, (y - oy) // size
    url = urlparse(source["url"])
    level = (max(width, height) - 1).bit_length()
    path = cache / url.netloc / (url.path[1:].removesuffix(".dzi") + "_files") / str(level) / f"{tx}_{ty}.webp"
    raw = path.read_bytes()
    left = int(dzi["Overlap"]) if tx else 0
    top = int(dzi["Overlap"]) if ty else 0
    tile = Image.open(io.BytesIO(raw)).convert("RGB")
    return tile.crop((left, top, left + size, top + size)), hashlib.sha256(raw).hexdigest()
