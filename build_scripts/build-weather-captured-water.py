"""Extract ordinary-water contact cells from the reviewed captures and Holy Mountain masks."""
import argparse
import base64
from collections import defaultdict
import gzip
import hashlib
import json
import struct
from pathlib import Path

from weather_capture_source import capture

ROOT = Path(__file__).resolve().parents[1]
MODES = {"regular": "", "ng-plus": "-ng-plus", "nightmare": "-nightmare"}
# Material-name table and grid read from Noita's seed-786433191 save,
# world_-512_0.png_petri (SHA-256 74202bce591ece0971e3aed601ec89f873725feeb0afdda5997aac3218a50f4e).
# These are the actual water cells that are still visible in the capture.
NATIVE_WATER = [(-169, 182), (-123, 184), (-120, 184), (-131, 185), (-127, 185), (-29, 6)]


def pack(points):
    tiles = defaultdict(lambda: defaultdict(list))
    for x, y in sorted(points):
        tiles[(y // 64) * 8 + x // 64][y % 64].append(x % 64)
    result = {}
    for tile, rows in sorted(tiles.items()):
        runs = bytearray()
        for row, cols in sorted(rows.items()):
            start = end = cols[0]
            for col in cols[1:] + [65]:
                if col != end + 1:
                    runs.extend(struct.pack("<HB", row * 64 + start, end - start + 1))
                    start = col
                end = col
        result[str(tile)] = base64.b64encode(runs).decode()
    return result


def entrance_water(image, full):
    # Fractional coverage on the photographed waterline. The source color,
    # one connected body of liquid, and native material anchors must all
    # agree. Never search other regions of the capture for pixels of this color.
    coverage = {full, (34, 60, 55), (19, 34, 31), (8, 15, 14)}
    pixels = image.load()
    queue = [(x + 512, y) for x, y in NATIVE_WATER if pixels[x + 512, y] == full]
    water = set()
    while queue:
        x, y = queue.pop()
        if (x, y) in water or not (0 <= x < 512 and 0 <= y < 512) or pixels[x, y] not in coverage:
            continue
        water.add((x, y))
        queue.extend(((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)))
    return pack(water)


def holy_water(manifest, shapes):
    # Read the released water-only masks. The all-fluid sidecar and top-room
    # reservations also contain oil, lava and blood and cannot identify water.
    artifact = manifest["artifact"]
    packed = (ROOT / artifact["path"]).read_bytes()
    assert hashlib.sha256(packed).hexdigest() == artifact["sha256"] and manifest["material"] == "water"
    data = gzip.decompress(packed)
    magic, version, blocks = struct.unpack_from("<III", data)
    assert magic == 0x534d514c and version == 1
    regions = {(p["x"], p["y"]): p["key"] for p in manifest["pools"]}
    width = manifest["capture"]["worldWidth"] // 512
    rows = set()
    seen = defaultdict(set)
    off = 12
    for _ in range(blocks):
        x, y, w, h, count = struct.unpack_from("<iiHHI", data, off)
        off += 16
        name = regions[x, y].split("/")[-1]
        cx, cy = x // 512, y // 512
        assert name in ("altar", "altar_left") and x % 512 + w <= 512 and y % 512 + h <= 512
        pw = (cx + width // 2) // width
        assert cx - pw * width == (-1 if name == "altar" else -2)
        points = {(col + x % 512, row + y % 512)
                  for row, left, size in struct.iter_unpack("<HHH", data[off:off + count * 6])
                  for col in range(left, left + size)}
        off += count * 6
        shape = pack(points)
        assert shapes.setdefault(name, shape) == shape
        rows.add(cy)
        seen[cy].add((pw, name))
    assert off == len(data)
    assert all(len(instances) == 6 for instances in seen.values())
    return sorted(rows)


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("capture_cache", type=Path)
    cache = args.parse_args().capture_cache
    sources = json.loads((ROOT / "src/data/tilesources.json").read_text())
    materials = json.loads((ROOT / "public/assets/full_materials.json").read_text())
    water = next(i for i, mat in enumerate(materials) if mat["id"] == "water")
    argb = int(materials[water]["graphics"]["color"], 16)
    full = tuple(round((argb >> shift & 255) * (argb >> 24) / 255) for shift in (16, 8, 0))
    shapes, captures = {}, {}
    for mode, suffix in MODES.items():
        manifest = json.loads((ROOT / f"src/liquids/holy-mountain-water{suffix}.json").read_text())
        meta = manifest["capture"]
        width = meta["worldWidth"] // 512
        assert meta["parallelWorlds"] == [-1, 0, 1]
        entrance = {}
        for pw in meta["parallelWorlds"]:
            x = (pw * width - 1) * 512
            tile, digest = next(value for src in sources[meta["mapKey"]] if (value := capture(cache, src, x, 0)))
            cells = entrance_water(tile, full)
            if pw == 0:
                assert all(tile.getpixel((x + 512, y)) == full for x, y in NATIVE_WATER)
                entrance["0"] = cells
                main_digest = digest
            else:
                assert not cells, "Parallel-world entrance water needs its own native material evidence"
        captures[mode] = {"width": width, "rows": holy_water(manifest, shapes),
                          "entrance": entrance, "captureSha256": main_digest}
    output = {"water": water, "captures": captures, "holy": shapes}
    (ROOT / "src/sky/weather-captured-water.json").write_text(json.dumps(output, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
