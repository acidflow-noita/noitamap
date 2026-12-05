"""Extract native contact material IDs for the three published regular Mountain entrances."""
import argparse
from array import array
import base64
import gzip
import io
import json
import re
import struct
import zlib
from functools import cache
from pathlib import Path
from zipfile import ZipFile

from PIL import Image
from weather_capture_source import capture

ROOT = Path(__file__).resolve().parents[1]
CHUNK, TILE = 512, 64
BIOME = 0x208080


def image(archive, path):
    return Image.open(io.BytesIO(archive.read(path))).convert("RGBA")


def captured_air(layout, origin_x, origin_y):
    # Use the same one-bit native collision matte and background-only openings
    # as the weather worker. The map's regular matte is already built from the
    # unmodified 2025 captures with their DZI overlap removed.
    sky = ROOT / "src/sky"
    directory = gzip.decompress((sky / "regular-matte.bin").read_bytes())
    left, top, cols, rows = struct.unpack_from("<iiII", directory, 4)
    key = (origin_y - top) // CHUNK * cols + (origin_x - left) // CHUNK
    record = struct.unpack_from("<H", directory, 24 + 2 * key)[0]
    if record < 2:
        air = bytearray([255 if record else 0]) * (CHUNK * CHUNK // 8)
    else:
        lo, hi = struct.unpack_from("<II", directory, 24 + cols * rows * 2 + 4 * (record - 2))
        fine = gzip.decompress((sky / "regular-matte-fine.bin").read_bytes())
        air = bytearray(zlib.decompress(fine[lo:hi]))

    def reveal(runs, ox=0, oy=0):
        for x, y, width, height in runs:
            x, y = x + ox, y + oy
            for row in range(max(0, y), min(CHUNK, y + height)):
                for col in range(max(0, x), min(CHUNK, x + width)):
                    bit = row * CHUNK + col
                    air[bit >> 3] |= 1 << (bit & 7)

    templates = json.loads((sky / "weather-backdrops.json").read_text())
    for cy in range(-1, 2):
        for cx in range(-1, 2):
            bx = (origin_x // CHUNK + layout.width // 2 + cx) % layout.width
            by = origin_y // CHUNK + 14 + cy
            color = int.from_bytes(bytes(layout.getpixel((bx, by))[:3]), "big")
            for biome, dx, dy, runs in templates:
                if biome == color:
                    reveal(runs, cx * CHUNK + dx, cy * CHUNK + dy)
    world_width = layout.width * CHUNK
    if origin_y == -CHUNK and origin_x in (-world_width, 0, world_width):
        entrance = json.loads((sky / "weather-entrance-air.json").read_text())
        shapes = entrance["modes"]["regular"]
        assert shapes[0] == layout.width
        reveal(entrance["common"])
        reveal(entrance["extra"][shapes[origin_x // world_width + 2]])
    return air


def f32(x):
    return struct.unpack("<f", struct.pack("<f", x))[0]


@cache
def wet_colors(original):
    # CLiquidCell 0x70ce40. Water on the captured entrance can have already
    # applied this exact operation. Compare all three channels from the same
    # contact count, retaining independent integer rounding at each step.
    target = tuple(int(f32(f32(f32(c / 255) * f32(.7)) * 255)) for c in original)
    weight = f32(.1)
    inverse = f32(1 - weight)
    colors, color = set(), original
    while color not in colors:
        colors.add(color)
        if color == target:
            break
        color = tuple(int(f32(a * weight)) + int(f32(b * inverse)) for a, b in zip(target, color))
    return colors


def contact_tiles(scene, visual, capture_image, palette, origin_x, origin_y, air, samples):
    def is_open(x, y):
        bit = (y % CHUNK) * CHUNK + x % CHUNK
        return air[x // CHUNK, y // CHUNK][bit >> 3] & 1 << (bit & 7)

    # The physical scene supplies the ID. The exact native dry or wet texel
    # verifies that this material is visible in the captured frame. Check the
    # complete contact perimeter across neighboring chunk seams.
    verified = array("H", [0]) * (CHUNK * CHUNK)
    for y in range(CHUNK):
        for x in range(CHUNK):
            if is_open(x, y) or not (is_open(x - 1, y) or is_open(x + 1, y)
                                    or is_open(x, y - 1) or is_open(x, y + 1)):
                continue
            r, g, b, a = scene.getpixel((x, y))
            entry = palette.get(r << 16 | g << 8 | b)
            if not a or not entry or visual.getpixel((x, y))[3]:
                continue
            material_id, texture = entry
            texel = texture.getpixel(((origin_x + x) % texture.width, (origin_y + y) % texture.height))
            display = capture_image.getpixel((x, y))
            if texel[3] == 255 and display in wet_colors(texel[:3]):
                key = material_id, int.from_bytes(bytes(texel[:3]), "big"), int.from_bytes(bytes(display), "big")
                verified[y * CHUNK + x] = samples.setdefault(key, len(samples) + 1)

    blocks = {}
    for ty in range(CHUNK // TILE):
        for tx in range(CHUNK // TILE):
            runs = bytearray()
            for row in range(TILE):
                y = ty * TILE + row
                last, start = 0, 0
                for col in range(TILE + 1):
                    x = tx * TILE + col
                    i = y * CHUNK + x
                    tag = verified[i] if col < TILE else 0
                    if tag != last:
                        if last:
                            # Start offset needs twelve bits and length is at most one tile row.
                            offset = row * TILE + start
                            runs.extend(struct.pack("<HBH", offset, col - start, last))
                        start, last = col, tag
            if runs:
                blocks[str(ty * (CHUNK // TILE) + tx)] = base64.b64encode(runs).decode()
    return blocks


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture_cache", type=Path)
    args = parser.parse_args()
    materials = json.loads((ROOT / "public/assets/full_materials.json").read_text())
    sources = json.loads((ROOT / "src/data/tilesources.json").read_text())["dynamic-main-branch"]
    with ZipFile(ROOT / "public/data.zip") as archive:
        scene = image(archive, "data/biome_impl/mountain/left_entrance.png")
        visual = image(archive, "data/biome_impl/mountain/left_entrance_visual.png")
        layout = image(archive, "data/biome_impl/biome_map.png")
        assert scene.size == visual.size == (CHUNK, CHUNK)
        biome_rgb = tuple(BIOME.to_bytes(3, "big"))
        locations = [(x, y) for y in range(layout.height) for x in range(layout.width)
                     if layout.getpixel((x, y))[:3] == biome_rgb]
        assert locations == [(layout.width // 2, 13)]
        script = archive.read("data/scripts/biomes/mountain/mountain_left_entrance.lua").decode()
        markers = {int(v, 16) & 0xffffff for v in re.findall(r"RegisterSpawnFunction\(\s*0x([\da-fA-F]+)", script)}
        colors = {r << 16 | g << 8 | b for _, (r, g, b, a) in scene.getcolors(CHUNK * CHUNK)
                  if a and (r != g or g != b)}
        palette = {}
        for color in sorted(colors - markers):
            matches = [(i, m) for i, m in enumerate(materials) if m.get("wang_color")
                       and (int(m["wang_color"], 16) & 0xffffff) == color]
            if len(matches) != 1:
                continue
            i, mat = matches[0]
            texture = mat["graphics"]["texture_file"]
            if not i or not texture:
                continue
            palette[color] = (i, image(archive, texture))
        worlds, hashes, samples = {}, {}, {}
        for pw in (-1, 0, 1):
            x, y = pw * layout.width * CHUNK, -CHUNK
            tile, digest = next(found for source in sources if (found := capture(args.capture_cache, source, x, y)))
            air = {(dx, dy): captured_air(layout, x + dx * CHUNK, y + dy * CHUNK)
                   for dx, dy in ((0, 0), (-1, 0), (1, 0), (0, -1), (0, 1))}
            worlds[str(pw)] = contact_tiles(scene, visual, tile, palette, x, y, air, samples)
            hashes[str(pw)] = digest
    data = {"width": layout.width, "biome": BIOME, "samples": list(samples), "captureSha256": hashes, "worlds": worlds}
    (ROOT / "src/sky/weather-entrance-materials.json").write_text(json.dumps(data, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
