# Archived creature pixels

The two Regular and two NG+ Daily releases from December 21 and 22, 2026 were flattened with the original creature bodies. Moving a sprite reveals what was behind it. The mask alone cannot distinguish air from walls.

Each entry in index.json matches one published tile index, render ID and world extent. For each original marker, the CPU baker rendered the terrain underneath the original frame on a 64-pixel grid with the publication's seed and calendar. The reference layer used the single-body sheet from be43abc6. The corrected layer used the same terrain without that body. Both were reduced independently with reduceRgba2. Unchanged pixels were discarded. The foreground marker supplies the new pose.

The gzip files contain little-endian 32-bit words. The first word is the tile count. Each record has a tile key (level, column, row), payload length in words, then horizontal runs. Each run stores its tile-local start (y in the upper 16 bits, x in the lower 16), pixel count and pairs of previous and restored RGBA values. Both tiles sharing a two-pixel overlap carry those corrections. Levels 17 through 11 are included.

These are temporary compatibility assets. They can be removed with the corresponding catalog rows and tests as those publications retire. New bakes include the complete sprites directly.

## World wands and placed spell cards

The `wand` entries cover the December 24 and 25 Regular and NG+ publications for seeds 1117888533 and 1783089203. They use the same format and identify each world by its exact tile index, render ID and extent. The CPU baker replayed each publication's seed, clock and calendar on the original 64-pixel grid. All 4,587 procedural pickups matched the archived positions and sprites. The two passes used identical terrain and marker order. The reference pass centered each wand five pixels above its spawn. The corrected pass places the grip at the neutral hover height.

The same entries also place 533 cards at their resting heights in the Eye Room, biome shops, both instrument rooms, the hourglass side cavern, the special sky and end shops, and the rainbow cloud. The two passes use the same roll, marker order and 20×20 card with its (10,19) hotspot. No loose sky or end spawns, chest contents or boss drops are moved by this repair.

The paired pixels include nearby items and the pedestal beneath a wand. Opaque colours must match exactly. Translucent edges allow for canvas premultiplication at the same alpha. The revised sprites are part of the replacement raster, so no extra foreground sprite is needed. Maps baked with the updated positions require no archive.

## Sky and Hell

The same twelve publications contain 9,456 loose Sky and Hell cards. The landing calculation moves 9,221 of them. Levels 11 and 12 share the existing overview files. Levels 13 through 17 load one plane of one world when a tile intersects its coverage mask. The mask has one bit per 512-pixel tile, with rows of 16 bits beginning at the listed column and row. The lookup uses the original publication check before selecting the short filename.

Each gzip stream in `spells/` contains little-endian 32-bit words. The shared `cards.bin` holds 111 visible 16×16 RGBA card faces. A plane record begins with its 64-pixel block coordinates (row in the upper half), record length in words and stamp count. Each stamp stores local X and Y biased by 16, a 15-bit face index and a high bit indicating the new position. The stamps follow paint order.

The rest of the record is a quadtree in row-major child order. A colour at a leaf supplies the terrain under the card. An unchanged quadrant stores its premultiplied box-filter result once. Word 1 splits a quadrant and word 2 introduces the explicit old and new pixels for an overlap. Both reserved words have zero alpha with nonzero RGB. Reducing both passes independently preserves neighbouring terrain at each level, including shared tile borders.

## Lukki at solid rock boundaries

The December 24 and 25 files also correct 45 spider poses in the same twelve regions. The CPU baker used the archived seed, calendar and draw order. It replayed the original fractional positions in the original 2,048-pixel decoration cells and drew each corrected pose at its whole-pixel collision anchor. Both passes used identical terrain. The separate rock backdrop shows through where a leg previously crossed into an empty part of the terrain layer.

The 45,619 changed samples span levels 11 through 17, including duplicate pixels at tile boundaries. None touched the 540,179 earlier correction entries. The existing publication check selects these files, so new bakes use their own sprites directly.

## Coal and TNT powder

The December 29 Regular middle world was published before powder settling. Its `powders` entry uses the exact source check and the original scene and marker layers. It applies independently of inventory loading and follows the publication to the Previous Daily slot. Retire it when that publication has left both slots.

For seed 1152407443 the CPU baker reproduced the original four central tiles byte for byte in decoded RGBA. The replacement used the corrected wood boundaries and the same grain movements as the generated view over the measured area, with 609 coal cells and 104 TNT cells moved. The two renders were reduced independently with `reduceRgba2`. All replaced pixels were checked against the published tiles, including both sides of overlaps. The resulting 21 tile records cover levels 8 through 17.
