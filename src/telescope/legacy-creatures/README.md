# Archived creature pixels

The two Regular and two NG+ Daily releases from December 21 and 22, 2026 were flattened with the original creature bodies. Moving a sprite reveals what was behind it. The mask alone cannot distinguish air from walls.

Each entry in index.json matches one published tile index, render ID and world extent. For each original marker, the CPU baker rendered the terrain underneath the original frame on a 64-pixel grid with the publication's seed and calendar. The reference layer used the single-body sheet from be43abc6. The corrected layer used the same terrain without that body. Both were reduced independently with reduceRgba2. Unchanged pixels were discarded. The foreground marker supplies the new pose.

The gzip files contain little-endian 32-bit words. The first word is the tile count. Each record has a tile key (level, column, row), payload length in words, then horizontal runs. Each run stores its tile-local start (y in the upper 16 bits, x in the lower 16), pixel count and pairs of previous and restored RGBA values. Both tiles sharing a two-pixel overlap carry those corrections. Levels 17 through 11 are included.

These are temporary compatibility assets. They can be removed with the corresponding catalog rows and tests as those publications retire. New bakes include the complete sprites directly.
