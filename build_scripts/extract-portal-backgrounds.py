#!/usr/bin/env python3
"""Extract interior-only, portal-free room patches from unpacked data.wak.
Read-only inputs; never execute game scripts or publish the full game archive.
Usage: NOITA_DATA_DIR=/path/to/unpacked/data python3 build_scripts/extract-portal-backgrounds.py
"""
import hashlib
import json
import os
import xml.etree.ElementTree as ET
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
DATA = Path(os.environ['NOITA_DATA_DIR'])
OUT = ROOT / 'src/portals/assets/backgrounds'
ROOMS = [
    ('eye-room', 'snowcastle/hourglass_chamber', 'snowcastle_hourglass_chamber', 'teleport_hourglass_return', False),
    ('meditation-chamber', 'excavationsite/cube_chamber', 'excavationsite_cube_chamber', 'teleport_meditation_cube_return', True),
]
OUT.mkdir(parents=True, exist_ok=True)
manifest = []
for name, scene, script, entity, has_visual in ROOMS:
    material_path = DATA / f'biome_impl/{scene}.png'
    background_path = DATA / f'biome_impl/{scene}_background.png'
    script_path = DATA / f'scripts/biomes/{script}.lua'
    material = Image.open(material_path).convert('RGBA')
    background = Image.open(background_path).convert('RGBA')
    if material.size != (512, 512) or background.size != material.size:
        raise ValueError(f'Unexpected room dimensions: {scene}')
    # Never use RGB from the material/spawn template as art, or punch holes at
    # its spawn colors. Authored background + foreground alpha defines coverage.
    # Hourglass intentionally has NO _visual (its Lua passes an empty filename).
    inputs = [material_path, background_path, script_path]
    visual_path = DATA / f'biome_impl/{scene}_visual.png'
    patch = background.copy()
    if has_visual:
        visual = Image.open(visual_path).convert('RGBA')
        if visual.size != material.size:
            raise ValueError(f'Unexpected visual dimensions: {scene}')
        patch = Image.alpha_composite(patch, visual)
        inputs.append(visual_path)
    spawn_colors = {(54, 97, 120), (0, 255, 0), (85, 175, 140), (80, 160, 240)}
    protected = []
    spawn_points = [(i % 512, i // 512) for i, pixel in enumerate(material.getdata()) if pixel[:3] in spawn_colors]
    # The eye's purple BACKGROUND extends behind its steel_static material
    # outline (#404041). There is no missing foreground PNG: preserve the
    # already-rendered metal, and replace air + ALL spawn positions only.
    if name == 'eye-room':
        for i, pixel in enumerate(material.getdata()):
            x, y = i % 512, i // 512
            if pixel[:3] not in spawn_colors | {(0, 0, 66)}:
                patch.putpixel((x, y), (*patch.getpixel((x, y))[:3], 0))
            if pixel[:3] == (64, 64, 65):
                protected.append((x, y))
    # Preserve captured blood, including spawn markers embedded INSIDE it.
    # The source palette interrupts blood at a skull-spawn pixel (194,355).
    # Painting background art at that single point punches a dark dot into the
    # captured triangle. Flood only the non-liquid exterior to distinguish that
    # enclosed marker from the other skull markers above the blood surface.
    liquid = Image.new('L', material.size)
    liquid.putdata([255 if pixel[:3] == (131, 0, 0) else 0 for pixel in material.getdata()])
    exterior = liquid.copy()
    ImageDraw.floodfill(exterior, (0, 0), 128)
    liquid_spawn_points = [point for point in spawn_points if exterior.getpixel(point) == 0]
    for point in liquid_spawn_points:
        liquid.putpixel(point, 255)
    liquid_points = [(i % 512, i // 512) for i, alpha in enumerate(liquid.getdata()) if alpha]
    for point in liquid_points:
        patch.putpixel(point, (*patch.getpixel(point)[:3], 0))
    marker = [(i % 512, i // 512) for i, pixel in enumerate(material.getdata()) if pixel[:3] == (54, 97, 120)]
    covered_spawn_points = [point for point in spawn_points if point not in liquid_spawn_points]
    if len(marker) != 1 or any(patch.getpixel(point)[3] != 255 for point in covered_spawn_points):
        raise ValueError(f'Spawn marker not covered with opaque clean art: {scene}')
    if any(patch.getpixel(point)[3] != 0 for point in liquid_points):
        raise ValueError(f'Captured liquid overwritten by patch art: {scene}')
    if any(pixel[:3] in spawn_colors and pixel[3] for pixel in patch.getdata()):
        raise ValueError(f'Spawn colors leaked into the patch: {scene}')
    mask = patch.getchannel('A')
    patch.save(OUT / f'{name}-interior.png')
    manifest.append(dict(name=name, scene=scene, entity=entity, size=list(material.size),
        portalMarker=list(marker[0]), coveredSpawnPoints=covered_spawn_points, maskBounds=list(mask.getbbox()),
        preservedLiquidPixels=len(liquid_points), preservedLiquidSpawnPoints=liquid_spawn_points,
        preservedLiquidSamples=liquid_points[::max(1, len(liquid_points)//16)],
        preservedMetalPixels=len(protected), preservedMetalSamples=protected[::max(1, len(protected)//16)],
        opaquePixels=sum(1 for p in mask.getdata() if p == 255),
        alphaValues=sorted(set(mask.getdata())),
        inputs={str(p.relative_to(DATA)): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in inputs},
        patchSHA256=hashlib.sha256((OUT / f'{name}-interior.png').read_bytes()).hexdigest()))
(OUT / 'sources.json').write_text(json.dumps(manifest, indent=2) + '\n')

# The Lake captures include the return portals. Their halos touch a transparent
# porthole, so restore the ordinary Lake texture there at its world phase.
# A 48-pixel crop keeps a clean border around both captured particle footprints.
scenes = ET.parse(DATA / 'biome/_pixel_scenes.xml')
# Only Topology is needed. Later nonstandard decorative comments in the
# game's XML contain repeated hyphens that a strict XML parser rejects.
header = (DATA / 'biome/lake.xml').read_text().split('</Topology>', 1)[0]
texture = ET.fromstring(header + '</Topology></Biome>').find('Topology').get('background_image')
lake = Image.open(DATA / texture.removeprefix('data/')).convert('RGBA')
for name in ('bunker', 'bunker2'):
    scene, = [node for node in scenes.iter('PixelScene')
              if node.get('material_filename') == 'data/biome_impl/' + name + '.png']
    origin = (int(scene.get('pos_x')), int(scene.get('pos_y')))
    material = Image.open(DATA / scene.get('material_filename').removeprefix('data/')).convert('RGBA')
    marker, = [(x, y) for y in range(material.height) for x in range(material.width)
               if material.getpixel((x, y)) == (0x66, 0x76, 0, 255)]
    background = Image.open(DATA / scene.get('background_filename').removeprefix('data/')).convert('RGBA')
    x, y = marker[0] - 24, marker[1] - 24
    interior = background.crop((x, y, x + 48, y + 48))
    for j in range(48):
        for i in range(48):
            if not interior.getpixel((i, j))[3]:
                point = ((origin[0] + x + i) % lake.width, (origin[1] + y + j) % lake.height)
                interior.putpixel((i, j), lake.getpixel(point))
    interior.save(OUT / (name + '-interior.png'))

# Use a frame from the return portal's own Dust sprite sequence for its card.
(OUT.parent / 'icons/green_portal.png').write_bytes((DATA / 'particles/greenwhirl_04.png').read_bytes())
print(f'Extracted {len(manifest)} room backgrounds and two Lake portal crops to {OUT}')
