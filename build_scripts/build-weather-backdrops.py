"""Extract exposed background art that has no matching material in mountain scenes."""
import io
import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path
from zipfile import ZipFile

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
SCENE = re.compile(r'LoadPixelScene\(\s*"([^"]+)"\s*,\s*"([^"]*)"\s*,\s*x\s*([+-]\s*\d+)?\s*,\s*y\s*([+-]\s*\d+)?\s*,\s*"([^"]+)"')


def pixels(archive, name):
    return Image.open(io.BytesIO(archive.read(name))).convert("RGBA")


def exposed_runs(archive, material, visual, background, markers):
    scene = pixels(archive, material)
    art = pixels(archive, visual) if visual else None
    bg = pixels(archive, background)
    width, height = min(scene.width, bg.width), min(scene.height, bg.height)
    rectangles = []
    previous = {}
    for x in range(width):
        runs = []
        start = None
        for y in range(height + 1):
            if y == height:
                stop = True
            else:
                r, g, b, a = scene.getpixel((x, y))
                rgb = (r << 16) | (g << 8) | b
                # Black is a no-op and 0x000042 explicitly writes air. A Lua
                # spawn marker also occupies no cell after its handler runs.
                stop = a and rgb not in {0, 0x42} and rgb not in markers
                if art and x < art.width and y < art.height and art.getpixel((x, y))[3]:
                    stop = True
            painted = not stop and bg.getpixel((x, y))[3] > 0
            if painted and start is None:
                start = y
            elif not painted and start is not None:
                runs.append((start, y))
                start = None
            if stop:
                break
        current = {}
        for lo, hi in runs:
            rect = previous.get((lo, hi))
            if rect is None:
                rect = [x, lo, 0, hi - lo]
                rectangles.append(rect)
            rect[2] += 1
            current[(lo, hi)] = rect
        previous = current
    return rectangles


def main():
    result = []
    with ZipFile(ROOT / "public/data.zip") as archive:
        files = set(archive.namelist())
        registry = ET.fromstring(archive.read("data/biome/_biomes_all.xml"))
        for biome in registry.iter("Biome"):
            name = biome.get("biome_filename", "")
            if not name.startswith("data/biome/mountain_"):
                continue
            # Some shipped XML contains decorative comments that do not parse
            # as XML. The file declares the biome script on its Topology tag.
            match = re.search(rb'<Topology\b[^>]*?\blua_script="([^"]+)"', archive.read(name))
            script = match.group(1).decode() if match else ""
            if not script.startswith("data/scripts/biomes/mountain/"):
                continue
            lua = re.sub(r"--[^\n]*", "", archive.read(script).decode())
            markers = {int(v, 16) & 0xffffff for v in re.findall(r'RegisterSpawnFunction\(\s*0x([\da-fA-F]+)', lua)}
            seen = set()
            for mat, art, dx, dy, bg in SCENE.findall(lua):
                # The public capture uses keyboard artwork. Both controller
                # choices share one physical material template.
                if "gamepad" in bg or (mat, dx, dy) in seen:
                    continue
                # The registry also names unused biome variants whose art
                # does not exist in the released game.
                if mat not in files or bg not in files or (art and art not in files):
                    continue
                seen.add((mat, dx, dy))
                runs = exposed_runs(archive, mat, art, bg, markers)
                if runs:
                    result.append([int(biome.attrib["color"],16) & 0xffffff,
                                   int(dx.replace(" ", "") or 0), int(dy.replace(" ", "") or 0), runs])
    path = ROOT / "src/sky/weather-backdrops.json"
    path.write_text(json.dumps(result, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
