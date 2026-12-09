// Optional startup metadata must not leave the application waiting forever.
export const STARTUP_REQUEST_TIMEOUT_MS = 5000;

/** Measure a real reload locally. A cache hit or first map draw says nothing
 * about whether the browser could dispatch the visitor's wheel gesture. */
export function measureMapReload(viewer: any): void {
  const nav = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  if (nav?.type !== 'reload' || document.hidden) return;
  const start = performance.now();
  let last = start, maxGap = 0, gapStart = start;
  let wheel: number | undefined, dispatch: number | undefined, zoom: number | undefined, firstZoom: number | undefined;
  const scroll = (event: { originalEvent?: WheelEvent }) => {
    if (wheel !== undefined || !event.originalEvent) return;
    wheel = event.originalEvent.timeStamp;
    dispatch = performance.now();
    zoom = viewer.viewport.getZoom(true);
  };
  const mark = (name: string) => Math.round(performance.getEntriesByName(name, 'mark')[0]?.startTime) || undefined;
  let frame: number;
  function stop() {
    cancelAnimationFrame(frame);
    viewer.removeHandler('canvas-scroll', scroll);
    viewer.removeHandler('before-destroy', stop);
    document.removeEventListener('visibilitychange', stop);
  }
  const sample = () => {
    const now = performance.now();
    if (now - last > maxGap) { maxGap = now - last; gapStart = last; }
    last = now;
    if (wheel !== undefined && firstZoom === undefined && zoom !== viewer.viewport?.getZoom(true)) firstZoom = now;
    if (now < start + 10000) { frame = requestAnimationFrame(sample); return; }
    stop();
    console.info('[DynamicMap] Reload interaction (ms)', {
      responseStart: Math.round(nav!.responseStart), viewerCreated: Math.round(start),
      savedTerrain: mark('noitamap.generated-view.restored'), liveTerrain: mark('noitamap.terrain.live-ready'),
      longestFrameGap: Math.round(maxGap), gapStarted: Math.round(gapStart),
      firstWheel: wheel === undefined ? undefined : Math.round(wheel),
      wheelDispatchDelay: dispatch === undefined ? undefined : Math.round(dispatch - wheel!),
      wheelToZoomFrame: firstZoom === undefined ? undefined : Math.round(firstZoom - wheel!),
    });
  };
  viewer.addHandler('canvas-scroll', scroll);
  viewer.addHandler('before-destroy', stop);
  document.addEventListener('visibilitychange', stop);
  frame = requestAnimationFrame(sample);
}

/** Reveal after the resolved map controls and event handlers are installed.
 * Locale downloads, terrain generation and auth must remain independent. */
export function finishNavbarStartup(): void {
  const navbar = document.querySelector<HTMLElement>('.mapNavbar');
  if (!navbar) return;
  navbar.querySelector('.navbar-startup')?.remove();
  navbar.querySelector('#map-menu-controls')?.removeAttribute('inert');
  navbar.removeAttribute('data-navbar-loading');
  navbar.setAttribute('aria-busy', 'false');
}

export function startWhenReady(start: () => Promise<void>, onError: (error: unknown) => void): void {
  let started = false;
  const launch = () => {
    if (started) return;
    started = true;
    void (async () => {
      try { await start(); }
      catch (error) { onError(error); }
    })();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', launch, { once: true });
  else launch();
}

export function showStartupFailure(error: unknown, message = 'Noitamap could not start. Reload the page to try again.', retryLabel = 'Reload page'): void {
  console.error('[Noitamap] Startup failed:', error);
  document.querySelector('.navbar-startup')?.remove();
  document.querySelector('.mapNavbar')?.setAttribute('aria-busy', 'false');
  document.getElementById('loadingIndicator')?.style.setProperty('display', 'none');
  document.getElementById('map-loading-strip')?.classList.remove('visible', 'fade-out');
  if (document.getElementById('startup-error')) return;
  const panel = document.createElement('div');
  panel.id = 'startup-error';
  panel.className = 'alert alert-danger';
  panel.setAttribute('role', 'alert');
  panel.style.cssText = 'position:fixed;z-index:2000;top:50%;left:50%;transform:translate(-50%,-50%);width:min(90vw,36rem);padding:1.5rem;text-align:center;';
  const text = document.createElement('p');
  text.textContent = message;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'btn btn-outline theme-secondary';
  retry.textContent = retryLabel;
  retry.addEventListener('click', () => window.location.reload());
  panel.append(text, retry);
  document.body.append(panel);
  retry.focus();
}
