# Archived creature pixels

The two Regular and two NG+ Daily releases from December 21 and 22, 2026 were flattened with the original creature bodies. Moving a sprite reveals what was behind it. The mask alone cannot distinguish air from walls.

Each entry in index.json matches one published tile index, render ID and world extent. For each original marker, the CPU baker rendered the terrain underneath the original frame on a 64-pixel grid with the publication's seed and calendar. The reference layer used the single-body sheet from be43abc6. The corrected layer used the same terrain without that body. Both were reduced independently with reduceRgba2. Unchanged pixels were discarded. The foreground marker supplies the new pose.

The gzip files contain little-endian 32-bit words. The first word is the tile count. Each record has a tile key (level, column, row), payload length in words, then horizontal runs. Each run stores its tile-local start (y in the upper 16 bits, x in the lower 16), pixel count and pairs of previous and restored RGBA values. Both tiles sharing a two-pixel overlap carry those corrections. Levels 17 through 11 are included.

These are temporary compatibility assets. They can be removed with the corresponding catalog rows and tests as those publications retire. New bakes include the complete sprites directly.

## World wands and placed spell cards

The `wand` entries cover the December 24 and 25 Regular and NG+ publications for seeds 1117888533 and 1783089203. They use the same format and identify each world by its exact tile index, render ID and extent. The CPU baker replayed each publication's seed, clock and calendar on the original 64-pixel grid. All 4,587 procedural pickups matched the archived positions and sprites. The two passes used identical terrain and marker order. The reference pass centered each wand five pixels above its spawn. The corrected pass places the grip at the neutral hover height.

The same entries also place 533 cards at their resting heights in the Eye Room, biome shops, both instrument rooms, the hourglass side cavern, the special sky and end shops, and the rainbow cloud. The two passes use the same roll, marker order and 20×20 card with its (10,19) hotspot. No loose sky or end spawns, chest contents or boss drops are moved by this repair.

The paired pixels include nearby items and the pedestal beneath a wand. Opaque colours must match exactly. Translucent edges allow for canvas premultiplication at the same alpha. The revised sprites are part of the replacement raster, so no extra foreground sprite is needed. Maps baked with the updated positions require no archive.
