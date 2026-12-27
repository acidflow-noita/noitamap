import { type Bounds, type Point, within } from "./rules";
import type { Pack } from "./rules";
import OpenSeadragon from "openseadragon";
import { PIXEL_MAP_DRAW_OPTIONS } from "../pixel-map-options";
import { referenceLayer } from "./reference-map";
import { constrainMapView, frameMap, frameMarkers, frameReplayMap } from "./map-framing";
import { bindAttribute, bindText } from "./i18n";
import { twitchColor } from './player-color';
import { connectionDiagnostic } from './connection-diagnostics';
import { gameShortcut } from './game-keyboard';
import { mapPose, mapView, type MapPose, type MapReplayAction } from './guess-map-replay';
import type { ReplayMotion } from './replay-motion';
import { MAP_PIN_PATH, MAP_PIN_TIP, ANSWER_PIN_CENTER, GUESS_PIN_COLOR, ANSWER_PIN_COLOR,
  GUESS_PIN_HEIGHT, ANSWER_PIN_HEIGHT, PLAYER_PIN_HEIGHT, HIGHLIGHT_PIN_HEIGHT } from './map-pin';

const SVG_NS = "http://www.w3.org/2000/svg";
export class MapBoard {
  readonly svg: SVGSVGElement;
  private marks: SVGGElement;
  private view: Bounds;
  private pointers = new Map<number, { x: number; y: number }>();
  private down?: { x: number; y: number; view: Bounds; moved: boolean };
  private pinch?: { distance: number; view: Bounds; anchor: Point };
  private point: Point | null = null;
  private locked = false;
  private resize: ResizeObserver;
  private tiles?: OpenSeadragon.Viewer;
  private tilesReady = false;
  private retryTiles?: HTMLButtonElement;
  private fittedMarkers: Point[] | null = null;
  // Retain the result after manual pan/zoom so reset can fit those points again.
  private resultMarkers: Point[] | null = null;
  private atHome = true;
  private homeFit: 'fill' | 'contain' = 'fill';
  private pinListeners = new Set<(placed: boolean) => void>();
  private playerMarks = new Map<string, SVGGElement>();
  private highlightedPlayer?: string;
  private cameraListener?: (pose: MapPose, action: MapReplayAction, at: number) => void;
  private initialCamera = false;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private pendingCamera?: { pose:MapPose; action:MapReplayAction; at:number };
  private gestureZoom?: number;
  private playbackView?: Bounds;
  private playbackPin?: Point;
  constructor(
    readonly element: HTMLElement,
    readonly bounds: Bounds,
    overview: string,
    readonly onGuess: (point: Point) => void,
    map?: Pack["map"],
  ) {
    this.view = { ...bounds };
    this.svg = document.createElementNS(SVG_NS, "svg");
    this.svg.setAttribute("role", "img");
    bindAttribute(this.svg,
      "aria-label",
      "World overview. Place your guess on this map.",
    );
    const image = document.createElementNS(SVG_NS, "image");
    for (const [key, value] of Object.entries({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      href: overview,
    }))
      image.setAttribute(key, String(value));
    image.setAttribute("preserveAspectRatio", "none");
    image.style.imageRendering = "pixelated";
    this.marks = document.createElementNS(SVG_NS, "g");
    this.svg.append(...(map ? [this.marks] : [image, this.marks]));
    element.replaceChildren();
    if (map) {
      const mount = document.createElement("div");
      mount.className = "map-tiles";
      element.append(mount);
      const tilesRoot = map.tiles.replace(/\/?$/, '/');
      const reference = referenceLayer(bounds, map, tilesRoot);
      const viewer = this.tiles = OpenSeadragon({
        element: mount,
        showNavigationControl: false,
        showNavigator: false,
        mouseNavEnabled: false,
        // The SVG and tile layer share one camera and one resize observer.
        // OSD's later automatic resize must not adjust their zoom independently.
        autoResize: false,
        preserveViewport: true,
        drawer: "canvas",
        crossOriginPolicy: reference ? "Anonymous" : false,
        // A high-density board can show 35 detail tiles at once.
        maxImageCacheCount: reference && element.clientWidth * OpenSeadragon.pixelDensityRatio > 1136 ? 64 : 32,
        // Allow a second attempt during a short round even when the first
        // connection stalls without returning a response.
        timeout: 5000,
        tileRetryMax: 1,
        tileRetryDelay: 500,
        maxZoomPixelRatio: 70,
        animationTime: 0,
        ...PIXEL_MAP_DRAW_OPTIONS,
        // Daily overviews are served by the pinned map alongside the detail tiles.
        immediateRender: !reference || !!reference.overview,
      });
      reference?.schedule(viewer);
      if (reference) viewer.addHandler('tile-invalidated', reference.sky);
      const failed = new Set<OpenSeadragon.Tile>();
      const retrying = new WeakSet<OpenSeadragon.Tile>();
      const pending = new WeakMap<OpenSeadragon.Tile, OpenSeadragon.ImageJob>();
      let drawn = false;
      viewer.addOnceHandler('tile-drawn', () => { drawn = true; });
      viewer.addHandler('tile-loaded', ({ tile, tiledImage, promise }) => {
        pending.delete(tile);
        if (!retrying.delete(tile)) return;
        // After a failed pass OSD can consider the empty viewport fully
        // loaded. Refresh its visible tile list once the retry is drawable.
        void promise.then(() => { if (this.tiles === viewer) tiledImage.update(true); });
      });
      viewer.addHandler('tile-load-failed', ({ tile, tiledImage, tries }) => {
        // OSD reports each attempt, including the first one before its retry.
        if (this.tiles !== viewer) return;
        // OSD 6.1.1 reuses ImageJob on timeout. Detach the old image so a
        // late event cannot complete or fail the next attempt on its behalf.
        const job = pending.get(tile);
        if (job) {
          pending.delete(tile);
          OpenSeadragon.TileSource.prototype.downloadTileAbort.call(job.source, job);
        }
        if (tries === 1) { retrying.add(tile); return; }
        failed.add(tile);
        if (this.retryTiles) return;
        connectionDiagnostic({ event: 'guess-map-failed', code: drawn ? 'after-draw' : 'before-draw' });
        const retry = this.retryTiles = bindText(document.createElement('button'), 'Retry image');
        retry.type = 'button';
        retry.className = 'guess-map-retry small secondary';
        for (const type of ['pointerdown', 'keydown']) retry.addEventListener(type, event => event.stopPropagation());
        retry.onclick = () => {
          if (this.tiles !== viewer) return;
          retry.remove();
          this.retryTiles = undefined;
          connectionDiagnostic({ event: 'guess-map-retry' });
          // Failed tiles stay marked absent across camera and round changes.
          // Requeue only these tiles. Preserve the current view, pins and clues.
          for (const item of failed) item.exists = true;
          failed.clear();
          tiledImage.update(true);
          viewer.forceRedraw();
        };
        this.element.append(retry);
      });
      viewer.addTiledImage({
        tileSource: {
          width: map.width,
          height: map.height,
          tileSize: map.tileSize,
          tileOverlap: map.overlap,
          minLevel: reference?.level ?? 0,
          maxLevel: map.maxLevel,
          ...reference?.sizes,
          getTileUrl: (level: number, x: number, y: number) =>
            reference?.overview && level === reference.level ? reference.overview : `${tilesRoot}${level}/${x}_${y}.webp`,
          downloadTileStart(job: OpenSeadragon.ImageJob) {
            // A cached HTTP error or undecodable image can outlive a reload.
            if (viewer.isDestroyed()) return job.fail('Guess map closed', null);
            if (reference?.decodedOverview && job.tile.level === reference.level && !retrying.has(job.tile))
              return job.finish(reference.decodedOverview, null, 'image');
            reference?.prepare(job.tile);
            if (retrying.has(job.tile)) job.src = job.tile.getUrl() + '?retry=' + Date.now();
            pending.set(job.tile, job);
            OpenSeadragon.TileSource.prototype.downloadTileStart.call(this, job);
          },
        },
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        success: () => {
          if (!this.tiles) return;
          this.tilesReady = true;
          this.updateView();
        },
      });
    }
    element.append(this.svg);
    element.tabIndex = 0;
    const help = "Guess map. Arrow keys pan, plus and minus zoom, Home resets the view. Focus the map and press Space to place a pin at the centre.";
    bindAttribute(element, "aria-label", help);
    element.setAttribute("aria-keyshortcuts", "ArrowUp ArrowDown ArrowLeft ArrowRight + - Home Space");
    const keyboardHelp = document.createElement('small');
    keyboardHelp.className = 'map-keyboard-help';
    keyboardHelp.setAttribute('aria-hidden', 'true');
    element.append(bindText(keyboardHelp, help));
    this.updateView();
    element.addEventListener("wheel", this.wheel, { passive: false });
    element.addEventListener("pointerdown", this.start);
    element.addEventListener("pointermove", this.move);
    element.addEventListener("pointerup", this.end);
    element.addEventListener("pointercancel", this.cancel);
    element.addEventListener("keydown", this.key);
    document.addEventListener('keydown', this.globalKey);
    this.resize = new ResizeObserver(() => this.updateView());
    this.resize.observe(element);
  }
  destroy(): void {
    this.flushCamera();
    this.cameraListener = undefined;
    this.pinListeners.clear();
    this.retryTiles?.remove();
    this.tiles?.destroy();
    this.tiles = undefined;
    this.tilesReady = false;
    this.resize.disconnect();
    this.element.removeEventListener("wheel", this.wheel);
    this.element.removeEventListener("pointerdown", this.start);
    this.element.removeEventListener("pointermove", this.move);
    this.element.removeEventListener("pointerup", this.end);
    this.element.removeEventListener("pointercancel", this.cancel);
    this.element.removeEventListener("keydown", this.key);
    document.removeEventListener('keydown', this.globalKey);
  }
  private world(x: number, y: number): Point {
    const point = this.svg.createSVGPoint();
    point.x = x;
    point.y = y;
    const transform = this.svg.getScreenCTM();
    return transform
      ? point.matrixTransform(transform.inverse())
      : { x: this.bounds.x, y: this.bounds.y };
  }
  private updateView(animatedFrame?: Bounds): void {
    const width = this.element.clientWidth,
      height = this.element.clientHeight;
    if (animatedFrame) this.view = animatedFrame;
    else if (this.playbackView) {
      this.view = frameReplayMap(this.playbackView, this.bounds, width, height, this.playbackPin);
    } else if (this.fittedMarkers) {
      this.view = frameMarkers(
        this.fittedMarkers,
        width,
        height,
        this.bounds,
      );
    } else {
      if (this.atHome) this.view = frameMap(this.bounds, width, height, this.homeFit);
      else if (width > 0 && height > 0) {
        const nextHeight = (this.view.width * height) / width;
        this.view.y += (this.view.height - nextHeight) / 2;
        this.view.height = nextHeight;
      }
      this.view = constrainMapView(this.view, this.bounds);
    }
    this.svg.setAttribute(
      "viewBox",
      `${this.view.x} ${this.view.y} ${this.view.width} ${this.view.height}`,
    );
    if (this.tilesReady && width > 0 && height > 0) {
      const viewport = this.tiles!.viewport;
      const size = viewport.getContainerSize();
      if (size.x !== width || size.y !== height)
        viewport.resize(new OpenSeadragon.Point(width, height), true);
      viewport.fitBounds(
        new OpenSeadragon.Rect(
          this.view.x,
          this.view.y,
          this.view.width,
          this.view.height,
        ),
        true,
      );
    }
    this.updateMarkers();
    if (this.initialCamera && width > 0 && height > 0) this.emitCamera('map-view');
  }
  recordViews(listener?: (pose: MapPose, action: MapReplayAction, at: number) => void): void {
    this.flushCamera();
    this.cameraListener = listener;
    this.initialCamera = !!listener;
    if (listener && this.element.clientWidth && this.element.clientHeight) this.emitCamera('map-view');
  }
  private emitCamera(action: MapReplayAction) {
    if (!this.cameraListener || !this.element.clientWidth || !this.element.clientHeight) return;
    this.initialCamera = false;
    this.cameraListener(mapPose(this.view, this.bounds), action, Date.now());
  }
  flushCamera(): void {
    clearTimeout(this.settleTimer);
    const last = this.pendingCamera;
    this.pendingCamera = undefined;
    if (last) this.cameraListener?.(last.pose, last.action, last.at);
  }
  private settleCamera(action: MapReplayAction) {
    if (!this.cameraListener) return;
    this.pendingCamera = {pose:mapPose(this.view, this.bounds), action, at:Date.now()};
    clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => this.flushCamera(), 180);
  }
  clearReplayPose(): void {
    if (!this.playbackView) return;
    this.playbackView = undefined;
    this.playbackPin = undefined;
    this.showEntireMap();
  }
  /** Move the tile viewport and SVG pins through the same world coordinates on each frame. */
  async setReplayPose(pose: MapPose, motion?: ReplayMotion, pin?: Point): Promise<void> {
    const recorded = mapView(pose, this.bounds);
    const from = this.view;
    const { clientWidth, clientHeight } = this.element;
    const to = frameReplayMap(recorded, this.bounds, clientWidth, clientHeight, pin);
    if (this.playbackView && motion && !motion.reduced && clientWidth && clientHeight &&
        (from.x !== to.x || from.y !== to.y || from.width !== to.width)) {
      this.playbackPin = undefined;
      const finished = await motion.sample(this.element, t => {
        const width = from.width * (to.width / from.width) ** t;
        const d = Math.abs(to.width - from.width) < 1e-6 ? t : (width - from.width) / (to.width - from.width);
        this.playbackView = { x: from.x + (to.x - from.x) * d, y: from.y + (to.y - from.y) * d,
          width, height: from.height + (to.height - from.height) * d };
        this.updateView(this.playbackView);
      });
      if (!finished) return;
    }
    this.playbackView = recorded;
    this.playbackPin = pin;
    this.updateView();
  }
  private updateMarkers(): void {
    const matrix = this.svg.getScreenCTM();
    const unit = matrix
      ? 1 / Math.max(0.00001, Math.hypot(matrix.a, matrix.b))
      : this.view.width / Math.max(300, this.element.clientWidth);
    this.marks.querySelectorAll<SVGGElement>('[data-pin-height]').forEach((pin) => {
      const scale = unit * Number(pin.dataset.pinHeight) / 64;
      const anchor = pin.dataset.pinKind === 'answer' ? ANSWER_PIN_CENTER : MAP_PIN_TIP;
      pin.setAttribute('transform', `translate(${pin.dataset.x} ${pin.dataset.y}) scale(${scale}) translate(${-anchor.x} ${-anchor.y})`);
    });
    this.marks.querySelectorAll("line").forEach((line) => {
      line.setAttribute("stroke-width", String(unit * 2));
      line.setAttribute("stroke-dasharray", `${unit * 5} ${unit * 4}`);
    });
  }
  zoom(
    factor: number,
    anchor: Point = {
      x: this.view.x + this.view.width / 2,
      y: this.view.y + this.view.height / 2,
    },
    input: 'control' | 'wheel' | 'pinch' = 'control',
  ): void {
    if (input === 'control') this.flushCamera();
    const aspect = this.view.width / this.view.height;
    // Result padding can exceed the world bounds; zoom-out must not shrink it.
    const resultWidth = this.resultMarkers
      ? frameMarkers(this.resultMarkers, this.element.clientWidth, this.element.clientHeight, this.bounds).width : 0;
    const width = Math.max(
      Math.min(
        this.element.clientWidth / 70,
        (this.element.clientHeight / 70) * aspect,
      ),
      Math.min(
        Math.max(this.bounds.width, this.bounds.height * aspect, resultWidth, this.view.width),
        this.view.width / factor,
      ),
    );
    if (width === this.view.width) return;
    this.fittedMarkers = null;
    this.atHome = false;
    const ratio = width / this.view.width;
    this.view = {
      x: anchor.x - (anchor.x - this.view.x) * ratio,
      y: anchor.y - (anchor.y - this.view.y) * ratio,
      width,
      height: this.view.height * ratio,
    };
    this.updateView();
    if (input === 'wheel') this.settleCamera(factor > 1 ? 'map-zoom-in' : 'map-zoom-out');
    if (input === 'control') this.emitCamera(factor > 1 ? 'map-zoom-in' : 'map-zoom-out');
  }
  home(): void {
    this.flushCamera();
    this.fittedMarkers = this.resultMarkers;
    this.atHome = !this.resultMarkers;
    this.homeFit = 'fill';
    this.view = { ...this.bounds };
    this.updateView();
    this.emitCamera('map-home');
  }
  showEntireMap(): void {
    this.flushCamera();
    this.fittedMarkers = null;
    this.atHome = true;
    this.homeFit = 'contain';
    this.updateView();
    this.emitCamera('map-home');
  }
  onPinChange(listener: (placed: boolean) => void): () => void {
    this.pinListeners.add(listener);
    listener(this.point !== null);
    return () => this.pinListeners.delete(listener);
  }
  private setPoint(point: Point | null): void {
    const changed = (point !== null) !== (this.point !== null);
    this.point = point;
    if (changed) for (const listener of this.pinListeners) listener(point !== null);
  }
  centerOnPin(): void {
    if (!this.point) return;
    this.flushCamera();
    this.fittedMarkers = null; this.atHome = false;
    this.view.x = this.point.x - this.view.width / 2;
    this.view.y = this.point.y - this.view.height / 2;
    this.updateView();
    this.emitCamera('map-center');
  }
  private wheel = (event: WheelEvent) => {
    event.preventDefault();
    this.zoom(
      event.deltaY < 0 ? 1.25 : 0.8,
      this.world(event.clientX, event.clientY),
      'wheel',
    );
  };
  private start = (event: PointerEvent) => {
    this.flushCamera();
    if (event.button !== 0) return;
    // The SVG owns touch gestures because OSD navigation is intentionally off.
    // Cancel synthetic clicks and scrolling without affecting toolbar buttons.
    event.preventDefault();
    this.element.focus({ preventScroll: true });
    this.element.setPointerCapture(event.pointerId);
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.pointers.size === 1)
      this.down = {
        x: event.clientX,
        y: event.clientY,
        view: { ...this.view },
        moved: false,
      };
    else if (this.pointers.size === 2) {
      this.gestureZoom = this.view.width;
      const [a, b] = [...this.pointers.values()];
      this.pinch = {
        distance: Math.hypot(a.x - b.x, a.y - b.y),
        view: { ...this.view },
        anchor: this.world((a.x + b.x) / 2, (a.y + b.y) / 2),
      };
      if (this.down) this.down.moved = true;
    }
  };
  private move = (event: PointerEvent) => {
    if (!this.pointers.has(event.pointerId)) return;
    this.pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (this.pointers.size === 2 && this.pinch) {
      const [a, b] = [...this.pointers.values()],
        distance = Math.hypot(a.x - b.x, a.y - b.y);
      this.view = { ...this.pinch.view };
      this.zoom(distance / Math.max(1, this.pinch.distance), this.pinch.anchor, 'pinch');
      const center = this.world((a.x + b.x) / 2, (a.y + b.y) / 2);
      this.view.x += this.pinch.anchor.x - center.x;
      this.view.y += this.pinch.anchor.y - center.y;
      this.updateView();
      return;
    }
    if (!this.down) return;
    const dx = event.clientX - this.down.x,
      dy = event.clientY - this.down.y;
    if (Math.hypot(dx, dy) > 5) this.down.moved = true;
    if (!this.down.moved) return;
    this.fittedMarkers = null;
    this.atHome = false;
    const box = this.element.getBoundingClientRect();
    const scale = Math.min(
      box.width / this.down.view.width,
      box.height / this.down.view.height,
    );
    this.view = {
      ...this.down.view,
      x: this.down.view.x - dx / scale,
      y: this.down.view.y - dy / scale,
    };
    this.updateView();
  };
  private end = (event: PointerEvent) => {
    if (!this.pointers.has(event.pointerId)) return;
    if (this.down && !this.down.moved && !this.locked) {
      const p = this.world(event.clientX, event.clientY);
      if (within(p, this.bounds)) {
        const point = { x: Math.round(p.x), y: Math.round(p.y) };
        this.setPoint(point);
        this.onGuess(point);
      }
    }
    this.cancel(event);
  };
  private cancel = (event: PointerEvent) => {
    if (this.down?.moved) this.emitCamera(this.gestureZoom && this.gestureZoom !== this.view.width
      ? (this.view.width < this.gestureZoom ? 'map-zoom-in' : 'map-zoom-out') : 'map-pan');
    this.gestureZoom = undefined;
    this.pointers.delete(event.pointerId);
    this.down = undefined;
    this.pinch = undefined;
    const remaining = this.pointers.values().next().value;
    if (remaining)
      this.down = { ...remaining, view: { ...this.view }, moved: true };
  };
  private globalKey = (event: KeyboardEvent) => {
    if (!this.locked && this.element.isConnected && !this.element.closest('[hidden]')) this.key(event);
  };
  private key = (event: KeyboardEvent) => {
    if (!gameShortcut(event)) return;
    if (["+", "=", "-", "Home"].includes(event.key)) {
      event.preventDefault();
      if (event.key === "Home") this.home();
      else this.zoom(event.key === "-" ? 0.8 : 1.25);
      return;
    }
    if (event.key === ' ' && !this.locked && this.element.contains(event.target as Node)) {
      event.preventDefault(); event.stopPropagation();
      const point = { x: Math.max(this.bounds.x, Math.min(this.bounds.x + this.bounds.width, this.view.x + this.view.width / 2)),
        y: Math.max(this.bounds.y, Math.min(this.bounds.y + this.bounds.height, this.view.y + this.view.height / 2)) };
      this.setPoint(point); this.onGuess(point); return;
    }
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const step = event.shiftKey ? .025 : .1;
    this.fittedMarkers = null; this.atHome = false;
    this.view.x += this.view.width * step * (event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0);
    this.view.y += this.view.height * step * (event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0);
    this.updateView();
    this.settleCamera('map-pan');
  };
  setMarkers(guess: Point | null, answer?: Point, guessLabel = 'Your guess'): void {
    this.playerMarks.clear(); this.highlightedPlayer = undefined;
    this.setPoint(guess);
    this.resultMarkers = answer ? (guess ? [guess, answer] : [answer]) : null;
    this.fittedMarkers = this.resultMarkers;
    this.marks.replaceChildren();
    if (guess && answer) {
      const line = document.createElementNS(SVG_NS, "line");
      for (const [key, value] of Object.entries({
        x1: guess.x,
        y1: guess.y,
        x2: answer.x,
        y2: answer.y,
        stroke: "var(--text-muted)",
        "stroke-width": 60,
        "stroke-dasharray": "140 100",
      }))
        line.setAttribute(key, String(value));
      this.marks.append(line);
    }
    if (guess) this.addPin(guess, GUESS_PIN_COLOR, guessLabel, GUESS_PIN_HEIGHT, 'guess');
    if (answer)
      this.addPin(answer, ANSWER_PIN_COLOR, 'Actual location', ANSWER_PIN_HEIGHT, 'answer');
    if (answer) {
      this.atHome = false;
      this.updateView();
    } else this.updateMarkers();
  }
  private addPin(point: Point, color: string, label: string | (() => string), height: number, kind: string): SVGGElement {
    const group = document.createElementNS(SVG_NS, 'g');
    group.classList.add('guessr-map-pin'); group.dataset.pinKind = kind;
    group.setAttribute('fill', color);
    group.dataset.x = String(point.x); group.dataset.y = String(point.y); group.dataset.pinHeight = String(height);
    const title = document.createElementNS(SVG_NS, 'title'); bindText(title, label); group.append(title);
    if (kind === 'answer') {
      for (const [stroke, width] of [['#020618', '6'], ['#ffffff', '3.5'], [color, '2']] as const) {
        const ring = document.createElementNS(SVG_NS, 'circle');
        ring.setAttribute('cx', '32'); ring.setAttribute('cy', '32'); ring.setAttribute('r', '20');
        ring.setAttribute('fill', 'none'); ring.setAttribute('stroke', stroke); ring.setAttribute('stroke-width', width);
        const ticks = document.createElementNS(SVG_NS, 'path');
        ticks.setAttribute('d', 'M32 3V8M32 56V61M3 32H8M56 32H61');
        ticks.setAttribute('fill', 'none'); ticks.setAttribute('stroke', stroke);
        ticks.setAttribute('stroke-width', width); ticks.setAttribute('stroke-linecap', 'butt');
        group.append(ring, ticks);
      }
      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('cx', '32'); dot.setAttribute('cy', '32'); dot.setAttribute('r', '5');
      dot.setAttribute('fill', color); dot.setAttribute('stroke', '#ffffff'); dot.setAttribute('stroke-width', '1.5');
      group.append(dot);
      this.marks.append(group); return group;
    }
    // Keep the logo's centre readable over terrain or overlapping markers.
    const centre = document.createElementNS(SVG_NS, 'circle');
    centre.setAttribute('cx', '25.74'); centre.setAttribute('cy', '25.74'); centre.setAttribute('r', '9.36');
    centre.setAttribute('fill', '#020618'); group.append(centre);
    for (const [stroke, width] of [['#020618', '6'], ['#ffffff', '2']] as const) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', MAP_PIN_PATH); path.setAttribute('fill-rule', 'evenodd');
      path.setAttribute('fill', color); path.setAttribute('stroke', stroke);
      path.setAttribute('stroke-width', width); path.setAttribute('stroke-linejoin', 'round');
      group.append(path);
    }
    this.marks.append(group); return group;
  }
  setPlayers(players: { id: string; name: string; color?: string; guess: Point | null }[], answer: Point, highlight: (id: string) => void): void {
    this.setMarkers(null, answer);
    const points = [answer];
    for (const player of players) {
      if (!player.guess || !within(player.guess, this.bounds)) continue;
      const mark = this.addPin(player.guess, twitchColor(player.color) ?? GUESS_PIN_COLOR, () => player.name, PLAYER_PIN_HEIGHT, 'player');
      mark.dataset.player = player.id; mark.style.pointerEvents = 'auto';
      mark.addEventListener('pointerenter', () => highlight(player.id));
      mark.addEventListener('pointerleave', () => highlight(''));
      mark.addEventListener('click', () => highlight(player.id));
      this.playerMarks.set(player.id, mark); this.marks.append(mark); points.push(player.guess);
    }
    this.raiseSolution();
    this.resultMarkers = points; this.fittedMarkers = this.resultMarkers; this.atHome = false; this.updateView();
  }
  highlightPlayer(id: string): SVGGElement | undefined {
    const previous = this.highlightedPlayer && this.playerMarks.get(this.highlightedPlayer);
    if (previous) { previous.dataset.pinHeight = String(PLAYER_PIN_HEIGHT); previous.classList.remove('selected'); }
    const mark = this.playerMarks.get(id); this.highlightedPlayer = id;
    if (mark) { mark.dataset.pinHeight = String(HIGHLIGHT_PIN_HEIGHT); mark.classList.add('selected'); this.marks.append(mark); }
    for (const [playerId, element] of this.playerMarks) element.style.opacity = mark && playerId !== id ? '0.18' : '1';
    this.raiseSolution();
    this.updateMarkers();
    return mark;
  }
  focusPlayer(id: string): void {
    const pin = this.playerMarks.get(id), answer = this.resultMarkers?.[0];
    if (!pin || !answer) return;
    this.fittedMarkers = [answer, { x: Number(pin.dataset.x), y: Number(pin.dataset.y) }];
    this.atHome = false;
    this.updateView();
  }
  private raiseSolution(): void {
    // SVG paints in DOM order. CSS z-index does not order SVG groups.
    const solution = this.marks.querySelector<SVGGElement>('[data-pin-kind="answer"]');
    if (solution) { solution.style.opacity = '1'; this.marks.append(solution); }
  }
  setLocked(value: boolean): void {
    this.locked = value;
    this.element.classList.toggle("locked", value);
  }
}
