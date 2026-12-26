Pushes and pull requests to `dynamic-map` run **Map checks**. One job builds
the candidate, runs the regression tests and counts tile and artwork downloads
in a fresh browser profile. Closing and reopening a tab preserves the profile.

Run **Map performance** manually from Actions for a timing comparison.
It builds the candidate, its first parent and the fixed reference once
in isolated local clones. Builds can run in parallel; the candidate type and
unit checks run once. The six browser jobs still use separate standard runners:
Chromium and Firefox, three paired trials each. Each runner measures all three
revisions sequentially with the existing cold/warm/reload, mod-navigation,
baked-Daily and pan/zoom checks. Thresholds and repeat counts are unchanged.

`package-versions.mjs` packages only the three public `dist` trees, the benchmark
scripts and the candidate's installed `playwright`/`playwright-core` packages.
Identical files are hard-linked before compression, so the shared archive stores
common assets once. Its paths are relative to its versions manifest and work
after extraction on another runner. The archive is capped at 256 MiB and kept
for one day; compact reports and build logs remain available for seven days.

The browser jobs use the [official Playwright image](https://playwright.dev/docs/docker)
whose version matches those installed packages. They do not check out source,
install the application's packages or rebuild the site. They use the standard
runner UID (1001), matching the mounted home directory required by Firefox.
Mesa/Xauth and browser executables are checked before measurement; a missing
dependency fails setup explicitly instead of starting another installation.
The existing Mesa renderer and pixel-readback checks remain mandatory.

Build commands have individual timeouts and progress messages. Job and step
limits also bound shared preparation, artifact transfer and measurement. Setup
outcomes are saved separately from measured results. The overall verdict stays
HOLD for failed preparation or missing trials, without presenting an installation
failure as a measured map slowdown. Ordinary timing warnings remain REVIEW
unless `enforceTiming` is enabled in `config.json`.

Packaging and report tests need no browser. Run them with:

```sh
npm test -- tests/performance-packaging.test.ts tests/performance-comparison.test.ts tests/performance-preflight.test.ts tests/performance-trials.test.ts tests/performance-report.test.ts
```

Actual runner-time savings and container graphics compatibility must be checked
in the next GitHub Actions run. A local unit test or successful Pages deployment
does not establish those results. Manual browser testing remains separate.

## Engine and mod comparisons

Build a clean base and candidate with the pinned submodules and production
assets. Supply their build directories in a versions file, using the actual
commit hashes for each build.

```json
[
  {"label": "previous", "root": "/path/to/base/dist", "commit": "<base SHA>"},
  {"label": "candidate", "root": "/path/to/candidate/dist", "commit": "<candidate SHA>"}
]
```

For a local comparison with no external requests, generate a solid WebP
underlay and run the same inputs on both builds. Run this command from a
source checkout with dependencies installed. The synthetic fixture reads
`src/data/tilesources.json` and uses `sharp`. The CI archive omits both.

```sh
node --input-type=module -e "import sharp from 'sharp'; await sharp({create:{width:516,height:516,channels:3,background:'#312744'}}).webp().toFile('/tmp/map-background.webp')"
node build_scripts/performance/run.mjs --versions=/path/to/versions.json \
  --baked=false --background-fixture=/tmp/map-background.webp --headless=true \
  --browser=chromium --graphics=vulkan --repeats=3 --mod-launch=true
```

The synthetic underlay isolates the local app, generator and dynamic drawing.
The runner crops edge tiles to the dimensions in the DZI descriptors before
starting the browser. Serving a full image at a cropped edge can force the
drawer to fall back to software for the remainder of a trial. Pass
`--fixture-version-hints=true` to replay the Regular background version hints.
Leave this flag off to exercise the generated background fallback. Use
`--release-notes-read=true` for returning-user interaction runs without a
release dialog covering the map. These settings appear in the run summary.
The browser uses the local fixture transport to keep its HTTP cache enabled.
For each document, `startup.assets` counts same-origin immutable resources in
the window's Resource Timing entries. This excludes worker-only requests.
`toolbarToUsableMs` begins when the dynamic seed input enters the document
and ends when all requested worlds, renderer and search are ready.

The fixture cannot establish network costs, static tile accuracy or the appearance of
a finished map. For published Daily checks, omit the fixture and baked
switches. The run records browser startup separately. The mod scenarios
replay the dynamic URL format from `noitamap-mod/noitamap/init.lua` using
synthetic flag values. They cover a fresh document, a closed tab reopened at
a different camera, and an existing tab. Measuring actual M-key latency also
requires the game, companion mod, OS launch and browser handoff.

- Use `--graphics=vulkan` for a supported hardware Vulkan Chromium setup.
  The runner checks the reported renderer. The existing software modes are
  `swiftshader` and `mesa`. Use `--browser=firefox` for Firefox.
- Use `--drawer=resident` to opt the candidate into the experimental local
  drawer. Reproduce it interactively with `?map-engine=resident` on localhost.
  The regular drawing path remains the default. Run
  `node tests/map-drawer.browser.mjs` and
  `PROBE_BROWSER=firefox node tests/map-drawer.browser.mjs` for WebGL checks.
- `--profile=phone` and `--profile=tablet` use touch-enabled desktop browser
  contexts at 390 × 832 and 1024 × 768 CSS pixels with device scale factor 2.
  The phone uses the app's default light mode. Test on physical devices as
  well before drawing conclusions about their graphics or memory limits.

The Daily capture includes the JSON used by older map versions along with
any compact generation and tile index files advertised in each manifest.
The probe verifies their digests before starting the timed replays.
The reload test uses the page's reload action. It checks that the browser
kept the navigation type so the camera can use its original history entry.

Each phase records first paint, search state, renderer readiness where the
build exposes it, selected worlds, longest frame and p95 frame gaps.
`usableMs` records the first qualifying sample after the requested seed,
search, world data and visible layers are ready and the loading strip begins
fading. The candidate must have a displayed sky and fully drawn static
tiles at the current camera. A Daily also needs all selected baked worlds
and a nonblank canvas. `durationMs` still includes the end of that fade. The
`inputToSecondFrameP95Ms` value estimates scheduling latency from an input
event through two animation callbacks. It cannot measure when the physical
display scanned out the pixels. Disk transaction timing is reported
separately. Check search and marker interactions, visual continuity and
newly visible detail directly before accepting a renderer.
