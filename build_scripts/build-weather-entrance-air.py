"""Find authored tutorial scenery and the photographed player in the nine sky captures."""
import argparse
import gzip
import io
import json
import struct
import zlib
from pathlib import Path
from zipfile import ZipFile

from PIL import Image

from weather_capture_source import capture

ROOT = Path(__file__).resolve().parents[1]
SKY = ROOT / "src/sky"
SIDE, ENTRANCE = 512, 0x208080
MODES = {"regular": "", "ng-plus": "-ng-plus", "nightmare": "-nightmare"}
# Captured player, staff and loadout sprites. These bounds only select the
# reviewed entity. Its actual silhouette, material and underlay are checked below.
PLAYER = {
    "regular": (223, -97, 231, -76),
    "ng-plus": (216, -103, 234, -76),
    "nightmare": (223, -90, 237, -76),
}


def original_matte(mode):
    directory = gzip.decompress((SKY / f"{mode}-matte.bin").read_bytes())
    fine = gzip.decompress((SKY / f"{mode}-matte-fine.bin").read_bytes())
    left, top, cols, rows = struct.unpack_from("<iiII", directory, 4)

    def chunk(x, y):
        cell = (y - top) // SIDE * cols + (x - left) // SIDE
        record, = struct.unpack_from("<H", directory, 24 + cell * 2)
        if record < 2:
            return bytes([255 if record else 0]) * (SIDE * SIDE // 8)
        lo, hi = struct.unpack_from("<II", directory, 24 + cols * rows * 2 + 4 * (record - 2))
        return zlib.decompress(fine[lo:hi])

    return chunk


def rectangles(points):
    """Combine equal runs on successive rows into rectangles of native pixels."""
    output, active = [], {}
    rows = {}
    for x, y in points:
        rows.setdefault(y, []).append(x)
    for y in sorted(rows):
        xs = sorted(rows[y])
        start = end = xs[0]
        next_row = {}
        for x in xs[1:] + [SIDE + 1]:
            if x != end + 1:
                key = (start, end)
                rect = active.get(key)
                if rect and rect[1] + rect[3] == y:
                    rect[3] += 1
                else:
                    rect = [start, y, end - start + 1, 1]
                    output.append(rect)
                next_row[key] = rect
                start = x
            end = x
        active = next_row
    return output


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("capture_cache", type=Path)
    cache = args.parse_args().capture_cache
    sources = json.loads((ROOT / "src/data/tilesources.json").read_text())
    modes, footprints = {}, {}
    with ZipFile(ROOT / "public/data.zip") as z:
        def png(name):
            path = "data/biome_impl/mountain/left_entrance" + name + ".png"
            return Image.open(io.BytesIO(z.read(path))).convert("RGBA")

        material, visual, background = png(""), png("_visual"), png("_background")
    # The generic stencil already handles exposed background above the first
    # solid. Add only missed native pixels so downsampling adds coverage once.
    existing = set()
    for biome, dx, dy, runs in json.loads((SKY / "weather-backdrops.json").read_text()):
        if biome == ENTRANCE and dx == dy == 0:
            for x, y, w, h in runs:
                existing.update((u, v) for v in range(y, y + h) for u in range(x, x + w))
    backdrop = {}
    for y in range(SIDE):
        for x in range(SIDE):
            if (x, y) in existing or material.getpixel((x, y)) != (0, 0, 66, 255) or visual.getpixel((x, y))[3]:
                continue
            r, g, b, a = background.getpixel((x, y))
            if a == 255:
                backdrop[x, y] = (r, g, b)

    for mode, suffix in MODES.items():
        meta = json.loads((ROOT / f"src/liquids/holy-mountain-water{suffix}.json").read_text())["capture"]
        width, worlds = meta["worldWidth"], meta["parallelWorlds"]
        assert worlds == [-1, 0, 1]
        images = {pw: next(v[0] for source in sources[meta["mapKey"]]
                           if (v := capture(cache, source, pw * width, -SIDE))) for pw in worlds}
        matte = original_matte(mode)
        footprints[mode] = []
        for pw, image in images.items():
            pixels = {point for point, rgb in backdrop.items() if image.getpixel(point) == rgb}
            if pw == 0:
                x0, y0, x1, y1 = PLAYER[mode]
                for y in range(y0 + SIDE, y1 + SIDE):
                    for x in range(x0, x1):
                        point = (x, y)
                        if material.getpixel(point) != (0, 0, 66, 255) or visual.getpixel(point)[3] or background.getpixel(point)[3]:
                            continue
                        # A clean parallel capture verifies the empty underlay.
                        # The photographed puddles differ between worlds. Keep
                        # their visible water, including the darker water edge.
                        if all(images[side].getpixel(point) != (0, 0, 0) for side in (-1, 1)):
                            continue
                        color = image.getpixel(point)
                        if color not in {(0, 0, 0), (35, 61, 56), (34, 60, 55), (8, 15, 14)}:
                            pixels.add(point)
            opaque = matte(pw * width, -SIDE)
            points = {(x, y) for x, y in pixels if not opaque[(y * SIDE + x) >> 3] & (1 << (x & 7))}
            footprints[mode].append(points)
        modes[mode] = [width // SIDE]
    common = set.intersection(*(points for worlds in footprints.values() for points in worlds))
    extra = []
    for mode, worlds in footprints.items():
        for points in worlds:
            runs = rectangles(points - common)
            if runs not in extra:
                extra.append(runs)
            modes[mode].append(extra.index(runs))
    data = {"modes": modes, "common": rectangles(common), "extra": extra}
    (SKY / "weather-entrance-air.json").write_text(json.dumps(data, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
