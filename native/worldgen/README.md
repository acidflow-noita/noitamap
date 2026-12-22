# Map generation in WebAssembly

The browser build ships `src/telescope/worldgen.wasm`. Regular JS builds and
tests use that file directly. The Rust crate has no external dependencies and
requires the `wasm32-unknown-unknown` target to rebuild it.

Run these commands from the repository root after changing the crate.

```sh
cargo test --locked --offline --manifest-path native/worldgen/Cargo.toml
npm run build:worldgen
npm run check:worldgen
npm test -- tests/world-kernel.test.ts tests/wang-region.test.ts
```

Commit the sources, the generated module and `generated.json` together. The
check verifies source and binary hashes, module version and the absence of
host imports. The tests compare computed results with the pinned reference.

The layout worker registers decoded templates once and transfers each accepted
region to JS. The terrain worker consumes one borrowed material plane at a time.
For new Regular seeds on eligible desktops, the terrain worker first plans
the rows covered by the fork's chunk claims. Rust copies each clipped claim
from the current RGB region into the same compact planes. Later claims retain
priority. The compiler produces the cache runs, stripe colors and stripe
indices in one scan. JS expands the indices into the original GPU texture.
Liquids and Pyramid plants sample the compact rows, including the original
wrap and fractional chunk boundaries. The fallback uses the existing dense
builder and checks unclaimed cells before compressing them. Compare both paths
with `npm test -- tests/compiled-material-grid.test.ts tests/native-material-grid.test.ts tests/terrain-upload-cache.test.ts`.

The spawn worker uses the active Telescope fork's weighted tables for ordinary
small and big enemies. It preserves the order of the tables and the rounding
of each random draw. Near a chunk edge, Rust checks every color the scan point
can reach, including diagonal neighbors. JS resolves changes of biome color,
mixed groups, seasonal tables, special biomes and Nightmare. The worker
can transfer the offsets without building a temporary object for each enemy.
Run the placement comparison for both
forks with `npm test -- tests/enemy-placement.test.ts tests/native-spawn-projection.test.ts`.

Each worker has its own instance. Callers acquire a new memory view after each
call that can grow memory and copy any results they need to keep. The renderer
can still use the JavaScript implementation when compilation is unavailable,
an input is outside the supported range or the network is slow.

The marker worker groups wall-trap frames by biome and active material bands.
Each 256-byte input record contains the top-left world coordinates, accent
pixel, exact 20×20 stencil and a 7×7 Wang window. The worker can prepare
these while room masks are loading. It applies the result only after matching
the world inventory. A biome boundary, room overlap or unavailable kernel
keeps the original per-pixel resolver. Test both paths with
`npm test -- tests/trap-batch.test.ts tests/trap-coverage.test.ts tests/trap-mounts.test.ts`.
