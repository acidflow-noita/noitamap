import { watchStartMenu, refreshStartAvailability, newStartsPaused } from './quota-state';
import { mapControls } from './map-controls';
import { fitGameFrame } from './game-frame';
import { compactHeaderNavigation, gameLogo, moveGameExit } from './game-chrome';
import { createQuotaBanner } from './quota-banner';
import { createPollBanner } from './poll-banner';
import { mountAccountMenu } from './account-menu';
import { updateSubmit, submitHelp } from './submit-control';
import { roundProgress } from './round-progress';
import { readPvpResume, leaveSavedPvp, forgetPvp } from './pvp-resume';
import { pvpViewer } from './pvp-identity';
import "./game.css";
import Dialog from "bootstrap/js/dist/dialog.js";
import { initializeGuessrChangelog, allowGuessrChangelog, showGuessrChangelog } from './changelog';
import { bindText, bindAttribute, tr, initializeGuessrTranslations, guessrLocale, guessrGameTerm, formatGuessrNumber } from './i18n';
import { createGuessrLanguagePicker, disposeGuessrLanguagePickers } from './language-picker';
import { clueTitleBar, roundPanelHeader, updateDifficultyIndicators, updateRoundIndicators } from './round-status';
import { msg, setText, localizedDistance, localizedError, type LocalizedText } from './messages';
import {
  GUESSR_CANONICAL_URL,
  isGuessrAvailable,
} from "../guessr-availability";
import {
  utcDay,
  type Pack,
  type Point,
  newClueProgress,
  maximumScore,
  within,
  type ClueProgress,
} from "./rules";
import {
  currentPlace,
  livesLeft,
  nextRound,
  pausePractice,
  readHistory,
  saveHistory,
  submitPractice,
  SESSION_KEY,
  HISTORY_KEY,
  type PracticeSession,
} from "./practice";
import { MapBoard } from "./map-board";
import { warmDemoBoard } from "./reference-map";
import { mapPinIcon } from './map-pin';
import { attachClueControls, clueShortcutHelp } from "./clue-view";
import { guessBackTarget, guessRouteUrl, readGuessRoute, type GuessPane } from './routes';
import {
  imageGameRequest,
  type ImageGameConfig,
  type ImageGameState,
  type ImageRoundResult,
} from "./image-game";
import { supportedCamera, type ClueSource } from "./clue-camera";
import { ClueViewport } from "./clue-viewport";
import { DailyClueConnection } from './daily-clue-connection';
import { showScoreBoard, type BoardScope } from './leaderboard';
import { newFeatureBadge } from './release-features';
import { createLobby, type LobbyOptions } from "./lobby";
import { confirmQuitGame } from './quit-game';
import { instructionSteps } from './stepper';
import { pageBack, pageHeading } from './page-heading';
import { restoreDailyView, saveDailyView } from './daily-progress';
import { dailyResultsTable, dailyScoreTable, demoResultsTable } from './daily-results';
import { dailyResultShare } from './daily-share';
import { hasViewedDailyAnswers, rememberDailyAnswers, ANSWERS_VIEWED_MESSAGE, VIEW_ANSWERS_WARNING } from './daily-answer-view';
import { hoverHelp } from './hover-help';
import { loadingPlaceholders, clueLoadingPlaceholder } from './loading-placeholders';
import { iconLabel, type ControlIcon } from './control-icons';
import { ACTIVE_MODE_KEY, readDailyResume, rememberDailyResume, forgetDailyResume } from './resume-progress';
import { StreamUI } from "./stream-ui";
import './design.css';
import { streamHistorySection } from './stream-history';
import {
  GameApi,
  ApiError,
  gameApiOrigin,
  gameAuth,
  type RankedState,
  type DailyStatus,
  type DailyResultSummary,
} from "./api";

const root = document.getElementById("guess-app")!;
let pollBanner: HTMLElement | undefined, quotaBanner: HTMLElement | undefined, clearCapacityMenu: (() => void) | undefined;
let pack: Pack;
let session: PracticeSession | null = null;
let imageSession: ImageGameState | null = null;
let imageClue: ClueProgress = newClueProgress();
let imageGuess: Point | null = null;
let imagePaused = false;
const IMAGE_SESSION_KEY = "noitamap-guessr-images-v1";
const DAILY_QUIT_DESCRIPTION = 'Unplayed rounds will score zero. You cannot restart this daily.';
let board: MapBoard | undefined;
let view:
  "home" | "practice" | "ranked" | "leaderboard" | "history" | "stream" =
  "home";
let streamUI: StreamUI | undefined;
let ranked: RankedState | null = null;
let dailyClues: DailyClueConnection | undefined;
let rankedReadOnly = false;
let publicDaily: DailyResultSummary | null = null;
let rankedGuess: Point | null = null;
let rankedClue: ClueProgress = newClueProgress();
let api: GameApi | undefined;
let busy = false;
let generation = 0;
let imageUrl: string | undefined;
let imageAbort: AbortController | undefined;
let clearClue: (() => void) | undefined;
let clearFrame: (() => void) | undefined;
let clearHeader: (() => void) | undefined;
let clearSubmit: (() => void) | undefined;
const storage = {
  getItem(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem(key: string, value: string): void {
    try {
      localStorage.setItem(key, value);
    } catch {
      toast(msg("This browser could not save progress. Keep this tab open."));
    }
  },
  removeItem(key: string): void { localStorage.removeItem(key); },
};
function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text?: LocalizedText,
  icon?: ControlIcon,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) {
    if (icon) {
      el.classList.add('with-icon');
      el.append(iconLabel(icon, text));
    } else setText(el, text);
  }
  return el;
}
function button(
  text: LocalizedText,
  action: () => unknown,
  className = "",
  icon?: ControlIcon,
): HTMLButtonElement {
  const b = node("button", className, text, icon);
  const source = typeof text === 'string' ? text : text.source;
  if (source === 'Submit guess' || source === 'Send guess') updateSubmit(b, source);
  b.type = "button";
  b.addEventListener("click", () => void action());
  return b;
}
function link(text: LocalizedText, url: string, className = "", icon?: ControlIcon): HTMLAnchorElement {
  const a = node("a", className, text, icon);
  a.href = url;
  return a;
}
function announce(message: LocalizedText): void {
  const el = document.getElementById("game-announcement");
  if (el) setText(el, message);
}
function toast(message: LocalizedText): void {
  document.querySelector(".guessr-toast")?.remove();
  const el = node("div", "guessr-toast", message);
  el.setAttribute("role", "status");
  document.body.append(el);
  setTimeout(() => el.remove(), 4000);
}
function save(): void {
  streamUI?.save();
  saveRankedView();
  if (imageSession)
    storage.setItem(
      IMAGE_SESSION_KEY,
      JSON.stringify({
        id: imageSession.id,
        version: imageSession.version,
        roundId: imageSession.current?.id,
        clue: imageClue,
        guess: imageGuess,
        paused: imagePaused,
      }),
    );
  if (session) storage.setItem(SESSION_KEY, JSON.stringify(session));
}
function saveRankedView(): void {
  if (ranked?.config && ranked.clue) saveDailyView(storage, {
    id: ranked.id, round: ranked.round, version: ranked.config.version, bounds: ranked.bounds, clue: ranked.clue,
  }, rankedClue, rankedGuess);
}
function cleanup(): void {
  if (view!=='ranked' || !ranked || ranked.status!=='active') { dailyClues?.dispose(); dailyClues=undefined; }
  generation++;
  clearClue?.();
  clearClue = undefined;
  board?.destroy();
  board = undefined;
  imageAbort?.abort();
  imageAbort = undefined;
  if (imageUrl) URL.revokeObjectURL(imageUrl);
  imageUrl = undefined;
}
function shell(game = false): HTMLElement {
  clearCapacityMenu?.(); clearCapacityMenu = undefined;
  const enteringPlay = game && !root.querySelector('main.game-shell');
  allowGuessrChangelog(false);
  cleanup();
  clearFrame?.(); clearFrame = undefined; clearHeader?.(); clearSubmit?.(); clearSubmit = undefined;
  disposeGuessrLanguagePickers(root);
  root.replaceChildren();
  void refreshStartAvailability();
  root.append(quotaBanner ??= createQuotaBanner(), pollBanner ??= createPollBanner(save));
  const header = node("header", "site-header"), logo = gameLogo(home);
  const identity = node('div', 'header-identity');
  identity.append(logo.element, createGuessrLanguagePicker());
  const actions = node("nav", "header-actions");
  bindAttribute(actions, 'aria-label', 'Navigation menu');
  const url = new URL(location.href), route = readGuessRoute(url);
  const target = guessBackTarget(url, mapReturnUrl(), window.history.state?.guessrFrom || document.referrer);
  const back = link(msg(target.label), target.href, 'btn btn-sm btn-outline theme-secondary map-return', 'arrow-left');
  bindAttribute(back, 'title', target.label); bindAttribute(back, 'aria-label', target.label);
  back.onclick = event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (target.label === 'Back to main menu') {
      event.preventDefault();
      home();
    }
  };
  identity.append(back);
  const directoryLink = (pane: 'leaderboard' | 'history', label: string, icon: string, className: string) => {
    const entry = node('a', 'btn btn-sm btn-outline theme-secondary with-icon ' + className);
    // From a channel's history, the history link returns to the directory.
    const channel = pane === 'history' && route.pane === 'history' ? '' : route.channel ?? '';
    entry.href = guessRouteUrl(pane, url, { channel }).href;
    const glyph = node('i', 'bi bi-' + icon);
    glyph.setAttribute('aria-hidden', 'true');
    entry.append(glyph, bindText(document.createElement('span'), label));
    bindAttribute(entry, 'aria-label', label);
    bindAttribute(entry, 'title', label);
    if (route.pane === pane && channel === (route.channel ?? '')) entry.setAttribute('aria-current', 'page');
    return entry;
  };
  const scores = directoryLink('leaderboard', 'Leaderboards', 'trophy', 'guessr-board-link');
  scores.append(newFeatureBadge('leaderboards'));
  const games = directoryLink('history', 'Match history', 'collection-play', 'guessr-games-link');
  actions.append(scores, games);
  const helpButton: HTMLButtonElement = button(msg("How to play"), () => help(helpButton), "small secondary guessr-help", 'info-circle');
  bindAttribute(helpButton, 'aria-label', 'How to play'); bindAttribute(helpButton, 'title', 'How to play'); actions.append(helpButton);
  const updatesButton = button(msg("What's new"), () => showGuessrChangelog(updatesButton), 'small secondary guessr-updates', 'clock-history');
  updatesButton.setAttribute('aria-haspopup', 'dialog');
  bindAttribute(updatesButton, 'aria-label', "What's new"); bindAttribute(updatesButton, 'title', "What's new"); actions.append(updatesButton);
  const clearAccount = mountAccountMenu(actions);
  const clearNavigation = compactHeaderNavigation(back, helpButton, scores, games);
  clearHeader = () => { logo.dispose(); clearAccount(); clearNavigation?.(); };
  header.append(identity, actions);
  root.append(header);
  const live = node("div", "sr-only");
  live.id = "game-announcement";
  live.setAttribute("aria-live", "polite");
  root.append(live);
  const main = node("main", game ? "shell game-shell" : "shell");
  root.append(main);
  if (enteringPlay && window.scrollY) window.scrollTo({ top: 0, behavior: 'instant' });
  return main;
}
function mapReturnUrl(): string {
  try {
    if (document.referrer) {
      const url = new URL(document.referrer);
      if (
        url.origin === location.origin &&
        !url.pathname.startsWith("/guess")
      ) {
        sessionStorage.setItem("guessr-map-return", url.href);
        return url.href;
      }
    }
    const previous = sessionStorage.getItem("guessr-map-return");
    if (previous && new URL(previous).origin === location.origin)
      return previous;
  } catch {}
  return "/";
}
function home(): void {
  save();
  streamUI?.suspend();
  view = "home";
  historyReplace(guessRouteUrl('home', location.href));
  const main = shell();
  allowGuessrChangelog(true);
  const stream = streamUI?.game;
  const entries = readHistory(storage);
  const latest = entries[0];
  const best = entries.reduce<typeof latest | undefined>(
    (best, entry) => (!best || entry.score > best.score ? entry : best),
    undefined,
  );
  const candidates: (NonNullable<LobbyOptions['resume']> & { mode: string })[] = [];
  const pvp = readPvpResume();
  if (pvp) candidates.push({
    mode: 'pvp', modeLabel: '1v1', complete: pvp.complete, continueLabel: pvp.complete ? 'View saved results' : 'Continue 1v1', currentRound: pvp.round, totalRounds: pvp.rounds, completedRounds: pvp.completed,
    action: () => { historyReplace(guessRouteUrl('pvp-game', location.href, { game: pvp.id })); openPvpGame(); },
    quit: async () => { if (pvp.complete) forgetPvp(pvp.id); else await leaveSavedPvp(pvp); home(); },
    quitDescription: pvp.lobby ? pvp.creator ? 'This cancels the match invitation.' : 'This declines the match invitation.' : 'Leaving now concedes the match to your opponent.',
  });
  if (stream && stream.stage !== 'complete') candidates.push({
    mode: 'stream', modeLabel: 'Chat vs Streamer', continueLabel: 'Continue Chat vs Streamer', twitch: true,
    currentRound: stream.round + 1, totalRounds: stream.session.rounds.length, completedRounds: stream.reveals.length,
    action: openStream,
    quit: async () => { await streamUI!.quit(); home(); },
    quitDescription: 'This ends the game for you and your chat. The unfinished game will not be added to results.',
  });
  if (imageSession && imageSession.stage !== 'complete') candidates.push({
    mode: 'demo', modeLabel: 'Demo', continueLabel: 'Continue demo',
    currentRound: imageSession.round + 1, totalRounds: imageSession.totalRounds, completedRounds: imageSession.results.length,
    action: renderPractice,
    quit: () => quitDemo('image', imageSession!.id),
  });
  else if (session && session.stage !== 'complete') candidates.push({
    mode: 'demo', modeLabel: 'Demo', continueLabel: 'Continue demo',
    currentRound: session.results.length + 1, totalRounds: session.order.length, completedRounds: session.results.length,
    action: renderPractice,
    quit: () => quitDemo('practice', session!.id),
  });
  const daily = readDailyResume(storage);
  if (daily && !hasViewedDailyAnswers(daily.day, storage)) candidates.push({
    mode: 'daily', modeLabel: 'Daily', continueLabel: 'Continue daily',
    currentRound: daily.round + 1, totalRounds: daily.totalRounds, completedRounds: daily.completedRounds,
    action: () => rankedLobby(daily.id, daily.day),
    quitDescription: DAILY_QUIT_DESCRIPTION,
    quit: async () => {
      await quitDailyAttempt(daily.id);
      home();
    },
  });
  const resume = candidates.find(candidate => candidate.mode === storage.getItem(ACTIVE_MODE_KEY)) ?? candidates[0];
  main.append(
    createLobby({
      startDemo: startPractice,
      dailyToday: () => rankedLobby(undefined, utcDay()),
      dailyYesterday: () =>
        rankedLobby(undefined, utcDay(Date.now() - 86400000)),
      streamHost: openStream,
      streamJoin: openStreamPicker,
      pvp: openPvp,
      resume,
      history:
        latest && best ? { recent: latest, best, action: demoHistory } : undefined,
    }),
  );
  clearCapacityMenu = watchStartMenu(main);
}
function quitDemo(mode: 'image' | 'practice', id: string): void {
  const key = mode === 'image' ? IMAGE_SESSION_KEY : SESSION_KEY;
  let saved: { id?: string } | null = null;
  try { saved = JSON.parse(storage.getItem(key) || 'null'); } catch { /* Invalid saves cannot be resumed. */ }
  if (saved?.id === id) storage.removeItem(key);
  if (mode === 'image' && imageSession?.id === id) {
    imageSession = null; imageGuess = null;
    imageClue = newClueProgress(); imagePaused = false;
  }
  if (mode === 'practice' && session?.id === id) session = null;
  home();
}
function openStream(): void {
  storage.setItem(ACTIVE_MODE_KEY, 'stream');
  save();
  view = "stream";
  setPane("stream");
  void streamUI?.open();
}
function openStreamPicker(): void {
  save();
  view = "stream";
  setPane("stream-picker");
  streamUI?.picker();
}
async function openPvp(): Promise<void> {
  save(); streamUI?.suspend(); view = 'stream'; setPane('pvp');
  const main = shell();
  try {
    const { mountPvpSetup } = await import('./pvp-setup'); if (!main.isConnected) return;
    clearClue = mountPvpSetup(main, id => {
      historyReplace(guessRouteUrl('pvp-game', location.href, { game: id })); void openPvpGame();
    }, home);
    allowGuessrChangelog(false);
  } catch (error) { if (main.isConnected) toast(msg(() => localizedError(error))); }
}
async function openPvpGame(): Promise<void> {
  storage.setItem(ACTIVE_MODE_KEY, 'pvp');
  save(); streamUI?.suspend(); view = 'stream';
  const main = shell();
  try {
    const [{ mountStreamPicker }, { StreamResultArchive }] = await Promise.all([
      import('./stream-picker'), import('./stream-result-archive'),
    ]);
    if (!main.isConnected) return;
    const id = readGuessRoute(new URL(location.href)).game;
    const saved = id ? await new StreamResultArchive().get(id).catch(() => undefined) : undefined;
    if (!main.isConnected) return;
    if (saved?.result.mode === 'pvp') { await streamUI?.publicResult(saved.result.id); return; }
    const viewer = await pvpViewer();
    if (!main.isConnected) { viewer.dispose(); return; }
    const imageRoot = import.meta.env.VITE_GUESSR_IMAGE_ROOT || (gameApiOrigin() ? 'https://guessr-tiles.sage-data.xyz/images' : '/guessr-images/images');
    if (!pack.map) { viewer.dispose(); toast(msg('The game service is unavailable.')); return; }
    const close = mountStreamPicker(main, { ...pack, map: pack.map }, viewer, imageRoot, home);
    clearClue = () => { close(); viewer.dispose(); };
  } catch (error) { if (main.isConnected) toast(msg(() => localizedError(error))); }
}

async function startPractice(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    warmDemoBoard();
    imageSession = await imageGameRequest<ImageGameState>("/sessions", {});
    imageClue = newClueProgress();
    imageGuess = null;
    imagePaused = false;
    session = null;
    save();
    renderPractice();
  } catch (error) {
    toast(msg(() => localizedError(error)));
  } finally {
    busy = false;
  }
}
function makePlayPanels(
  main: HTMLElement,
  guess: Point | null,
  locked: boolean,
  onPick?: (point: Point) => void,
  readOnly = false,
  config?: ImageGameConfig,
  onMapView?: (pose: import('./guess-map-replay').MapPose, action: import('./guess-map-replay').MapReplayAction, at: number) => void,
): { clue: HTMLElement; bar: HTMLElement; mapBar: HTMLElement } {
  const grid = node("div", "game-grid"),
    left = node("section", "game-panel"),
    right = node("section", "game-panel game-panel--map");
  const bar = clueTitleBar();
  left.append(roundPanelHeader(bar));
  const clue = node("div", "clue loading");
  clue.append(clueLoadingPlaceholder());
  bindAttribute(clue, 'data-loading-label', 'Loading clue map…');
  bindAttribute(clue, 'data-paused-label', 'Paused');
  left.append(clue);
  const mapBar = node("div", "panel-bar map-bar");
  const mapHeading = node("div", "map-heading");
  mapBar.append(mapHeading);
  const map = node("div", "map-board");
  map.id = "guess-map";
  right.append(roundPanelHeader(mapBar), map);
  grid.append(left, right);
  main.append(grid);
  board = new MapBoard(
    map,
    config?.bounds ?? (ranked && view === "ranked" ? ranked.bounds : pack.bounds),
    config?.overview ?? (ranked && view === 'ranked' && ranked.config ? ranked.config.overview : pack.overview),
    (p) => {
      if (onPick) onPick(p);
      else if (
        view === "practice" &&
        imageSession?.stage === "guess" &&
        !imagePaused &&
        !busy
      ) {
        imageGuess = p;
        save();
      } else if (
        view === "practice" &&
        session &&
        session.stage === "guess" &&
        session.pausedAt === null
      ) {
        session.guess = p;
        save();
      } else if (view === "ranked" && !busy) { rankedGuess = p; saveRankedView(); }
      else return;
      board?.setMarkers(p);
      const confirm = document.getElementById(
        "confirm-guess",
      ) as HTMLButtonElement | null;
      if (confirm) confirm.disabled = false;
      const hint = main.querySelector(".stream-host-actions .action-hint");
      if (hint) {
        bindText(hint.querySelector('.action-hint-label') ?? hint, 'Pin placed. Ready when you are.');
        hint.classList.add("is-ready");
      }
      announce(msg("Pin placed. Submit your guess when ready."));
    },
    config?.map ?? (ranked && view === 'ranked' && ranked.config ? ranked.config.map : pack.map),
  );
  mapBar.append(mapControls(board, { readOnly }));
  board.setMarkers(guess);
  board.setLocked(locked);
  if (onMapView) board.recordViews(onMapView);
  clearFrame = fitGameFrame(grid);
  return { clue, bar, mapBar };
}
function putClue(clue: HTMLElement, url: string, crop: number): void {
  clue.classList.add("loading");
  const img = node("img");
  img.alt = "The location to identify";
  img.draggable = false;
  clue.style.setProperty("--crop", String(crop));
  img.onload = () => clue.classList.remove("loading");
  img.onerror = () => {
    clue.classList.remove("loading");
    img.classList.add("broken");
    clue.append(
      node(
        "div",
        "notice error",
        msg("This clue could not load. Check your connection and reload to resume."),
      ),
    );
  };
  img.src = url;
  clue.replaceChildren(img, clueLoadingPlaceholder(), mapPinIcon('clue'));
}
function addSubmit(toolbar: HTMLElement, action: () => unknown, disabled: boolean): void {
  const confirm = button(msg('Submit guess'), action, 'primary');
  confirm.id = 'confirm-guess';
  confirm.disabled = disabled;
  toolbar.classList.add('guess-map-toolbar'); toolbar.append(confirm);
  clearSubmit?.();
  clearSubmit = submitHelp(confirm, () => busy ? 'Sending…' : confirm.disabled ? 'Place a pin first' : 'Submit guess');
}
function showSubmitting(): void {
  const button = document.getElementById('confirm-guess') as HTMLButtonElement | null;
  if (button) { button.disabled = true; updateSubmit(button, 'Sending…', 'waiting'); }
}
function gameHud(options: {
  label: string;
  badge: string;
  twitch?: boolean;
  round: number;
  total: number;
  score: number;
  exit: () => void;
  extra?: string;
}): HTMLElement {
  const group = node("div", "hud-group"), mode = node('span', 'hud-mode');
  if (options.badge === 'pro') mode.append(node('span', options.twitch ? 'twitch-mode-label' : '', msg(options.label)));
  mode.append(
    node("span", `badge ${options.badge}${options.badge === 'pro' ? ' animation-pop' : ''}${options.twitch && options.badge !== 'pro' ? ' twitch-mode-label' : ''}`, msg(options.badge === 'pro' ? 'Pro' : options.label)),
  );
  group.append(mode);
  if (options.extra) group.append(node("span", "hint", options.extra));
  const progress = roundProgress(options.total, options.round);
  group.append(progress);
  const exit = button(msg("Exit game"), options.exit, 'btn btn-outline theme-secondary');
  const hud = node('header', 'game-hud');
  hud.append(group, exit);
  moveGameExit(root.querySelector('main')!, exit);
  return hud;
}
function showMapResult(
  main: HTMLElement,
  name: string,
  distance: number | null,
  url: string,
  score: number,
  difficulty?: string,
): void {
  const clueTitle = main.querySelector('.game-grid > .game-panel:first-child .panel-title');
  if (clueTitle) bindText(clueTitle, 'Revealed area');
  const allowance = main.querySelector<HTMLElement>('[data-clue-maximum]');
  if (allowance) allowance.hidden = true;
  updateDifficultyIndicators(main, difficulty);
  const heading = main.querySelector(".map-heading")!;
  const explore = link(msg(() => guessrGameTerm(name)), url, "panel-title result-link");
  explore.target = "_blank";
  explore.rel = "noopener noreferrer";
  bindAttribute(explore, 'title', '{{name}} — Explore on Noitamap', () => ({ name: guessrGameTerm(name) }));
  const summary = () => localizedDistance(distance);
  const detail = node("span", "map-result-meta", msg(summary));
  bindAttribute(detail, 'title', summary);
  const points = node(
    "output",
    "badge round-points",
    msg("+{{value1}} pts", () => ({ value1: score.toLocaleString(guessrLocale()) })),
  );
  bindAttribute(points, 'aria-label', '{{points}} points earned this round', () => ({ count: score, points: score.toLocaleString(guessrLocale()) }));
  bindAttribute(points, 'title', 'Points earned this round');
  points.classList.toggle('score-perfect', score === 5000);
  const mapBar = heading.parentElement!;
  mapBar.classList.remove('map-bar--budget');
  mapBar.classList.add("map-bar--result");
  mapBar.querySelector(".round-points")?.remove();
  heading.replaceChildren(explore, detail);
  heading.after(points);
}
function backToResults(action: () => unknown): HTMLButtonElement {
  return pageBack(button(msg('Back to results'), action, '', 'arrow-left'));
}
function demoPause(paused: boolean, action: () => void): HTMLButtonElement {
  const label = paused ? 'Resume' : 'Pause';
  const control = button(msg(label), action, 'small demo-pause bi ' + (paused ? 'bi-play-fill' : 'bi-pause-fill'));
  bindAttribute(control, 'aria-label', label);
  bindAttribute(control, 'title', label);
  return control;
}
function roundNavigation(main: HTMLElement, control: HTMLButtonElement, legend: LocalizedText): void {
  const hud = main.querySelector('.game-hud')!;
  if (control.classList.contains('page-back')) hud.prepend(control);
  else hud.append(control);
  main.append(node('p', 'round-map-legend', legend));
  control.focus({ preventScroll: true });
  if (control.getBoundingClientRect().top < 0) control.scrollIntoView({ block: 'nearest', behavior: 'instant' });
}
function renderPractice(): void {
  storage.setItem(ACTIVE_MODE_KEY, 'demo');
  if (imageSession) return renderImageGame();
  if (!session) return home();
  view = "practice";
  setPane("practice");
  if (session.stage === "complete") return finish();
  const main = shell(true),
    place = currentPlace(session, pack),
    result = session.stage === "reveal" ? session.results.at(-1) : undefined;
  main.append(
    gameHud({
      label: "Demo",
      badge: "practice",
      round: result ? session.results.length : session.results.length + 1,
      total: session.order.length,
      score: session.results.reduce((n, r) => n + r.score, 0),
      extra:
        session.settings.mode === "survival"
          ? `${"♥".repeat(livesLeft(session))} ${"♡".repeat(3 - livesLeft(session))}`
          : undefined,
      exit: () => {
        save();
        home();
      },
    }),
  );
  const { clue, bar, mapBar } = makePlayPanels(
    main,
    session.guess,
    !!result || session.pausedAt !== null,
    undefined, !!result,
  );
  updateRoundIndicators(main, session.clue, place.hard ? 'hard' : undefined);
  if (!result && session.pausedAt === null && place.views) {
    clearClue = attachClueControls(
      clue,
      place,
      session.clue,
      pack.travelStep ?? 256,
      save,
      { difficultyTier: place.hard ? 'hard' : undefined },
    );
  } else if (result) {
    putClue(clue, place.views?.["0,0,6"]?.image ?? place.image, 1);
  }
  clue.classList.toggle("paused", session.pausedAt !== null);
  const clueActions = node("div", "buttons");
  if (!result) {
    clueActions.append(
      demoPause(
        session.pausedAt !== null,
        () => {
          pausePractice(session!, session!.pausedAt === null);
          save();
          renderPractice();
        },
      ),
    );
  } else clueActions.append(node("span", "hint", msg(() => guessrGameTerm(place.biome))));
  bar.append(clueActions);
  if (result) {
    board?.setMarkers(result.guess, place);
    showMapResult(
      main,
      place.name,
      result.distance,
      `/?m=r&x=${place.x}&y=${place.y}&z=850`,
      result.score,
    );
    const finished =
      session.results.length === session.order.length ||
      (session.settings.mode === "survival" && livesLeft(session) === 0);
    roundNavigation(main, button(finished ? msg("View results") : msg("Next round"), advancePractice, 'primary round-next'),
      msg("Your guess is green. The correct location is blue."),
    );
  } else {
    addSubmit(mapBar, guessPractice, !session.guess || session.pausedAt !== null);
  }
}
function guessPractice(): void {
  if (imageSession) {
    void submitImageGame();
    return;
  }
  if (!session || session.stage !== "guess" || session.pausedAt !== null)
    return;
  try {
    const result = submitPractice(session, pack);
    save();
    renderPractice();
    announce(msg("Location revealed. {{value1}}.", () => ({ value1: localizedDistance(result.distance) })));
  } catch (e) {
    toast(msg(() => localizedError(e)));
  }
}
function advancePractice(): void {
  if (imageSession) {
    void advanceImageGame();
    return;
  }
  if (!session) return;
  nextRound(session);
  save();
  if (session.stage === "complete") saveHistory(session, storage);
  renderPractice();
}
function finish(): void {
  if (imageSession) return finishImageGame();
  if (!session) return;
  view = "practice";
  const main = shell();
  allowGuessrChangelog(false);
  saveHistory(session, storage);
  const score = session.results.reduce((n, r) => n + r.score, 0),
    hero = node("section", "finish-hero");
  hero.append(
    node("span", "badge practice", msg("Demo complete")),
    node("div", "total", msg(() => score.toLocaleString(guessrLocale()))),
    node(
      "p",
      "",
      msg("Maximum: {{points}}, Locations: {{locations}}", () => ({ points: (session!.results.length * 5000).toLocaleString(guessrLocale()), locations: session!.results.length })),
    ),
  );
  main.append(pageHeading(node("h1", "", msg("Your results")), button(msg("Back"), home)), hero);
  const actions = node("div", "finish-actions");
  actions.append(
    button(msg("Replay demo"), startPractice, "primary"),
  );
  main.append(actions);
  const wrap = node("div", "table-wrap"),
    table = node("table"),
    thead = node("thead"),
    tr = node("tr");
  for (const text of ["Round", "Location", "Distance", "Points", ""])
    tr.append(node("th", "", text ? msg(text) : ''));
  thead.append(tr);
  table.append(thead);
  const tbody = node("tbody");
  session.results.forEach((r, i) => {
    const place = pack.places.find((p) => p.id === r.placeId)!;
    const row = node("tr");
    row.append(
      node("td", "", String(i + 1)),
      node("td", "", msg(() => guessrGameTerm(place.name))),
      node("td", "", msg(() => localizedDistance(r.distance))),
      node("td", "score", msg(() => r.score.toLocaleString(guessrLocale()))),
    );
    const action = node("td");
    action.append(button(msg("Review"), () => reviewPractice(i), "small"));
    row.append(action);
    tbody.append(row);
  });
  table.append(tbody);
  wrap.append(table);
  main.append(wrap);
  main.append(node("p", "fine-print", msg("Demo scores stay on this device.")));
}
function reviewPractice(index: number): void {
  if (imageSession) {
    void reviewImageGame(index);
    return;
  }
  if (!session) return;
  const main = shell(true),
    result = session.results[index],
    place = pack.places.find((p) => p.id === result.placeId)!;
  main.append(pageHeading(
    node("h1", "", msg("Round {{value1}}: {{value2}}", () => ({ value1: index + 1, value2: place.name }))),
    backToResults(finish),
  ));
  const { clue } = makePlayPanels(main, result.guess, true, undefined, true);
  putClue(clue, place.views?.["0,0,6"]?.image ?? place.image, 1);
  board?.setMarkers(result.guess, place);
  showMapResult(
    main,
    place.name,
    result.distance,
    `/?m=r&x=${place.x}&y=${place.y}&z=850`,
    result.score,
  );
}

function renderImageGame(review?: {
  result: ImageRoundResult;
  clue: ClueSource;
}): void {
  if (!imageSession) return home();
  view = "practice";
  setPane("practice");
  if (imageSession.stage === "complete" && !review) return finishImageGame();
  const result =
    review?.result ??
    (imageSession.stage === "reveal" ? imageSession.results.at(-1) : undefined);
  const source = review?.clue ?? imageSession.current!.clue;
  const main = shell(true);
  main.append(
    gameHud({
      label: "Demo",
      badge: "practice",
      round: (result?.ordinal ?? imageSession.round) + 1,
      total: imageSession.totalRounds,
      score: imageSession.results.reduce((n, r) => n + r.score, 0),
      exit: () => {
        save();
        home();
      },
    }),
  );
  const { clue, bar, mapBar } = makePlayPanels(
    main,
    result ? result.guess : imageGuess,
    !!result || imagePaused,
    undefined, !!result,
  );
  updateRoundIndicators(main, imageClue, result?.difficultyTier ?? imageSession.current?.difficultyTier);
  if (result) {
    const viewport = new ClueViewport(clue, source);
    clearClue = () => viewport.destroy();
    void viewport
      .show({ dx: 0, dy: 0, level: 6 })
      .catch(() =>
        toast(msg("This view could not load. Reopen the round to retry.")),
      );
  } else if (!imagePaused) {
    clearClue = attachClueControls(clue, source, imageClue, 256, save, { difficultyTier: imageSession.current?.difficultyTier });
  }
  clue.classList.toggle("paused", imagePaused && !result);
  if (!result)
    bar.append(
      demoPause(
        imagePaused,
        () => {
          if (busy) return;
          imagePaused = !imagePaused;
          save();
          renderImageGame();
        },
      ),
    );
  if (result) {
    board?.setMarkers(result.guess, result.answer);
    showMapResult(
      main,
      result.name,
      result.distance,
      `/?m=r&x=${result.answer.x}&y=${result.answer.y}&z=850`,
      result.score,
      result.difficultyTier,
    );
    roundNavigation(main, review ? backToResults(finishImageGame)
      : button(imageSession.round + 1 === imageSession.totalRounds ? msg("View results") : msg("Next round"), advanceImageGame, 'primary round-next'),
      msg("Your guess is green. The correct location is blue."),
    );
  } else {
    addSubmit(mapBar, submitImageGame, !imageGuess || imagePaused);
  }
}

async function submitImageGame(): Promise<void> {
  if (
    !imageSession?.current ||
    imageSession.stage !== "guess" ||
    imagePaused ||
    busy || !imageGuess
  )
    return;
  busy = true; showSubmitting();
  try {
    imageSession = await imageGameRequest<ImageGameState>(
      `/sessions/${imageSession.id}/guess`,
      {
        roundId: imageSession.current.id,
        guess: imageGuess,
        maximum: maximumScore(imageClue),
      },
    );
    save();
    renderImageGame();
  } catch (error) {
    // A lost response must not allow a new guess after the original was saved.
    const latest = await imageGameRequest<ImageGameState>(
      `/sessions/${imageSession.id}`,
    ).catch(() => null);
    if (latest) imageSession = latest;
    save();
    renderImageGame();
    if (!latest || latest.stage === "guess") toast(msg(() => localizedError(error)));
  } finally {
    busy = false;
  }
}

async function advanceImageGame(): Promise<void> {
  if (!imageSession || busy) return;
  busy = true;
  const previousRound = imageSession.round;
  try {
    imageSession = await imageGameRequest<ImageGameState>(
      `/sessions/${imageSession.id}/next`,
      {},
    );
  } catch (error) {
    const latest = await imageGameRequest<ImageGameState>(
      `/sessions/${imageSession.id}`,
    ).catch(() => null);
    if (latest) imageSession = latest;
    if (
      !latest ||
      (latest.round === previousRound && latest.stage !== "complete")
    )
      toast(msg(() => localizedError(error)));
  } finally {
    busy = false;
    if (
      imageSession.round !== previousRound ||
      imageSession.stage === "complete"
    ) {
      imageClue = newClueProgress();
      imageGuess = null;
      imagePaused = false;
    }
    save();
    renderImageGame();
  }
}

function finishImageGame(): void {
  if (!imageSession) return home();
  view = "practice";
  const main = shell(),
    score = imageSession.results.reduce((n, r) => n + r.score, 0);
  allowGuessrChangelog(false);
  if (imageSession.stage === "complete") {
    const entries = readHistory(storage);
    if (!entries.some((e) => e.id === imageSession!.id)) {
      entries.unshift({
        id: imageSession.id,
        at: Date.now(),
        score,
        rounds: imageSession.totalRounds,
        mode: "demo",
        difficulty: "normal",
        seed: imageSession.version,
      });
      storage.setItem(HISTORY_KEY, JSON.stringify(entries.slice(0, 30)));
    }
  }
  const hero = node("section", "finish-hero");
  hero.append(
    node("span", "badge practice", msg("Demo complete")),
    node("div", "total", msg(() => score.toLocaleString(guessrLocale()))),
    node(
      "p",
      "",
      msg("Maximum: {{points}}, Locations: {{locations}}", () => ({ points: (imageSession!.totalRounds * 5000).toLocaleString(guessrLocale()), locations: imageSession!.totalRounds })),
    ),
  );
  main.append(pageHeading(node("h1", "", msg("Your results")), button(msg("Back"), home)), hero);
  const actions = node("div", "finish-actions");
  actions.append(
    button(msg("Play again"), startPractice, "primary"),
  );
  main.append(actions);
  const results = demoResultsTable(imageSession, pack, reviewImageGame);
  main.append(results.element);
  clearClue = results.destroy;
}

async function reviewImageGame(ordinal: number): Promise<void> {
  if (!imageSession || busy) return;
  const page = generation;
  busy = true;
  try {
    const review = await imageGameRequest<{
      result: ImageRoundResult;
      clue: ClueSource;
    }>(`/sessions/${imageSession.id}/reviews/${ordinal}`);
    if (generation === page) renderImageGame(review);
  } catch (error) {
    if (generation === page) toast(msg(() => localizedError(error)));
  } finally {
    busy = false;
  }
}

function openScoreBoard(scope: BoardScope, channel = ''): void {
  const url = guessRouteUrl('leaderboard', location.href, { channel });
  if (scope === 'global' || channel) url.searchParams.delete('board');
  else url.searchParams.set('board', scope);
  historyReplace(url);
  view = 'leaderboard';
  const main = shell();
  main.append(pageHeading(node('h1', '', msg('Leaderboards')), button(msg('Back'), home)));
  void showScoreBoard(main, scope, channel, openScoreBoard).then(dispose => {
    if (dispose) { if (main.isConnected) clearClue = dispose; else dispose(); }
  });
}

function matchHistory(channel?: string): void {
  view = "history";
  historyReplace(guessRouteUrl('history', location.href, { channel: channel ?? '' }));
  const main = shell();
  main.classList.add('history-shell');
  const title = channel ? msg('{{player}}’s results', { player: channel }) : msg('Match history');
  main.append(pageHeading(node('h1', '', title, 'clock-history'), button(msg('Back'), channel ? () => matchHistory() : home)));
  void streamHistorySection(main, channel).then(dispose => { if (main.isConnected) clearClue = dispose; else dispose(); });
}

function demoHistory(): void {
  view = "history";
  setPane('demo-history');
  const main = shell();
  main.classList.add('history-shell', 'demo-history');
  const entries = readHistory(storage);
  main.append(pageHeading(node('h1', '', msg('Demo history'), 'clock-history'), button(msg('Back'), home)));
  if (!entries.length) {
    main.append(node('p', 'muted', msg('You have not finished a game in Demo mode yet.')),
      button(msg('Start demo'), startPractice, 'primary'));
    return;
  }
  main.append(node("p", "muted", msg("Your last 30 games in Demo mode on this device.")));
  const stats = node("div", "stats-grid");
  for (const [n, label] of [
    [entries.length, "Games finished"],
    [Math.max(0, ...entries.map((e) => e.score)), "Best score"],
    [entries.reduce((n, e) => n + e.rounds, 0), "Rounds played"],
  ] as const) {
    const card = node("div", "stat");
    card.append(
      node("strong", "", msg(() => n.toLocaleString(guessrLocale()))),
      node("span", "", msg(label)),
    );
    stats.append(card);
  }
  main.append(stats);
  const wrap = node("div", "table-wrap"),
    table = node("table"), head = node('thead'), columns = node('tr'), body = node('tbody');
  for (const label of ['Date', 'Mode', 'Difficulty', 'Score']) {
    const cell = node('th', label === 'Score' ? 'numeric' : '', msg(label));
    cell.scope = 'col'; columns.append(cell);
  }
  head.append(columns); table.append(head, body);
  for (const entry of entries) {
    const row = node("tr");
    row.append(
      node("td", "", msg(() => new Date(entry.at).toLocaleDateString(guessrLocale()))),
      node("td", "", msg(({ demo: 'Demo', classic: 'Classic', survival: 'Survival' } as Record<string, string>)[entry.mode] ?? entry.mode)),
      node("td", "", msg(({ easy: 'Easy', normal: 'Normal', hard: 'Hard' } as Record<string, string>)[entry.difficulty] ?? entry.difficulty)),
      node(
        "td",
        "score numeric",
        msg(() => `${entry.score.toLocaleString(guessrLocale())} / ${(entry.rounds * 5000).toLocaleString(guessrLocale())}`),
      ),
    );
    body.append(row);
  }
  wrap.append(table);
  main.append(wrap);
}
function historyReplace(url: URL): void {
  const previous = new URL(location.href);
  const state = readGuessRoute(previous).pane !== readGuessRoute(url).pane
    ? { guessrFrom: previous.href } : window.history.state;
  window.history.replaceState(state, "", url);
}
function setPane(pane: GuessPane): void {
  historyReplace(guessRouteUrl(pane, location.href));
}
function messagePanel(
  main: HTMLElement,
  title: LocalizedText,
  message: LocalizedText,
  icon = "◇",
): HTMLElement {
  const panel = node("section", "panel empty-state");
  panel.append(
    node("div", "empty-icon", icon),
    node("h1", "", title),
    node("p", "", message),
  );
  main.append(panel);
  return panel;
}
async function rankedAccess(main: HTMLElement): Promise<GameApi | null> {
  const version = generation;
  const origin = gameApiOrigin();
  if (!origin) {
    messagePanel(main, msg('Daily unavailable'), import.meta.env.DEV
      ? msg('Daily is not configured in this local preview.')
      : msg('Daily is temporarily unavailable. Please try again later.'), '✦');
    return null;
  }
  const loading = messagePanel(
    main,
    msg("Checking access…"),
    msg("Checking your membership."),
  );
  loading.setAttribute('aria-busy', 'true');
  loading.querySelector('.empty-icon')?.remove();
  loading.append(loadingPlaceholders());
  try {
    const auth = await gameAuth();
    if (version !== generation) return null;
    loading.remove();
    if (auth.getState().authenticated && !auth.getState().isSubscriber) await auth.refreshMembership();
    const state = auth.getState();
    if (!state.isSubscriber) {
      const { createProControls } = await import("../auth/pro-controls");
      if (version !== generation) return null;
      const panel = messagePanel(
        main,
        msg("Daily requires Pro"),
        msg("Sign in with Pro to play the daily. The three-round demo is free."),
        "✦",
      );
      const controls = createProControls({
        beforeLogin: save,
        idPrefix: "guessr-daily-",
      });
      controls.classList.add("mt-5");
      panel.append(controls);
      return null;
    }
    api ??= new GameApi(origin);
    return api;
  } catch {
    if (version === generation) {
      loading.remove();
      messagePanel(
        main,
        msg("Could not check your membership."),
        msg("Please retry when your connection is ready. Your practice progress is saved."),
      );
    }
    return null;
  }
}
async function quitDailyAttempt(id: string): Promise<RankedState> {
  const origin = gameApiOrigin();
  const service = api ?? (origin ? new GameApi(origin) : null);
  if (!service) throw Error(tr('The daily service is unavailable. Please retry later.'));
  const ended = await service.request<RankedState>(`/api/attempts/${id}/quit`, { body: {} });
  forgetDailyResume(id, storage);
  if (ranked?.id === id) ranked = null;
  return ended;
}
async function rankedLobby(resumeId?: string, day = utcDay()): Promise<void> {
  save();
  view = "ranked";
  setPane("ranked");
  ranked = null;
  rankedReadOnly = false;
  publicDaily = null;
  if (!resumeId) {
    const url = new URL(location.href);
    url.searchParams.delete("a");
    historyReplace(url);
  }
  const main = shell();
  const dailyTitle = node('h1', '', msg(resumeId ? 'Daily result' : 'Daily'));
  if (!resumeId) allowGuessrChangelog(false);
  const title = node('div', 'daily-page-title');
  title.append(dailyTitle);
  if (!resumeId) title.append(node('span', 'badge pro animation-pop', msg('Pro')));
  main.append(pageHeading(title, button(msg('Back'), home)));
  const version = generation;
  // Shared links show scores before checking membership. An unfinished attempt
  // can still be resumed through the existing owner-only play route.
  if (resumeId && gameApiOrigin()) {
    api ??= new GameApi(gameApiOrigin()!);
    const loading = loadingPlaceholders(); main.append(loading);
    try {
      const summary = await api.publicResult<DailyResultSummary>(resumeId);
      if (version === generation) renderPublicDaily(summary);
      return;
    } catch (error) {
      if (version !== generation) return;
      // Older Worker deployments authenticate this unknown route. Retain the
      // existing owner view until the public-result endpoint is deployed.
      if (!(error instanceof ApiError && (error.status === 409 || error.status === 401))) {
        loading.remove();
        const panel = messagePanel(main, msg('Daily result'), msg(error instanceof ApiError && error.status === 404
          ? 'No results were found for this link.' : 'Could not load results. Please retry.'));
        panel.append(button(msg('Retry'), () => rankedLobby(resumeId, day), 'secondary'));
        return;
      }
    }
    loading.remove();
  }
  const service = await rankedAccess(main);
  if (!service || version !== generation) return;
  const quitButton = (id: string) => button(msg('Quit game'), () => confirmQuitGame(async () => {
    const ended = await quitDailyAttempt(id);
    if (version === generation) openRanked(ended);
  }, DAILY_QUIT_DESCRIPTION), 'secondary');
  try {
    if (resumeId && /^[\w-]{1,100}$/.test(resumeId)) {
      const a = await service.request<RankedState>("/api/attempts/" + resumeId);
      if (version === generation) openRanked(a);
      return;
    }
    const [status, past] = await Promise.all([
      service.request<DailyStatus>("/api/daily?day=" + encodeURIComponent(day)),
      service.request<{
        attempts: {
          id: string;
          day: string;
          title: string;
          complete: boolean;
          score?: number;
          revealAt: number;
        }[];
      }>("/api/history"),
    ]);
    if (version !== generation) return;
    if (past.attempts.length) {
      const historyPanel = node("section", "panel");
      historyPanel.append(node("h2", "", msg("Your daily games")));
      const wrap = node('div', 'table-wrap'), table = node('table', 'table table-hover daily-results-table');
      const thead = node('thead'), head = node('tr'), body = node('tbody');
      for (const [index, label] of ['Date', 'Points', 'Review'].entries()) {
        const cell = node('th', index === 1 ? 'numeric' : '', index === 2 ? undefined : msg(label)); cell.scope = 'col';
        if (index === 2) cell.append(node('span', 'sr-only', msg(label)));
        head.append(cell);
      }
      thead.append(head);
      for (const a of past.attempts) {
        const row = node('tr'), date = node('td'), day = node('time', '', msg(() => new Date(a.day + 'T00:00:00Z').toLocaleDateString(guessrLocale(), { dateStyle: 'medium', timeZone: 'UTC' })));
        day.dateTime = a.day; date.append(day);
        const points = node('td', 'numeric score', msg(() => a.score === undefined ? '—' : formatGuessrNumber(a.score)));
        const action = node('td', 'result-action');
        const resume = button(a.complete ? msg('View results') : msg('Continue daily'), async () => {
          if (!a.complete && hasViewedDailyAnswers(a.day, storage)) { showDailyAnswersBlock(a.day); return; }
          try {
            const result = await service.request<RankedState>('/api/attempts/' + a.id);
            if (version === generation) openRanked(result);
          } catch (e) { if (version === generation) toast(msg(() => localizedError(e))); }
        }, 'small secondary');
        resume.disabled = !a.complete && hasViewedDailyAnswers(a.day, storage);
        if (resume.disabled) bindAttribute(resume, 'aria-description', ANSWERS_VIEWED_MESSAGE);
        const buttons = node('div', 'daily-attempt-actions');
        buttons.append(resume);
        if (!a.complete) buttons.append(quitButton(a.id));
        action.append(buttons);
        row.append(date, points, action); body.append(row);
      }
      table.append(thead, body); wrap.append(table); historyPanel.append(wrap);
      main.append(historyPanel);
    }
    if (!status.challenge) {
      messagePanel(
        main,
        msg("No daily available"),
        msg("No challenge is available for this date."),
        "☀",
      );
      return;
    }
    const c = status.challenge,
      panel = node("section", "panel daily-start");
    const completed = status.attemptStatus === 'complete'
      || !!status.attemptId && !!past.attempts.find(a => a.id === status.attemptId)?.complete;
    const blocked = !completed && hasViewedDailyAnswers(c.day, storage);
    const details = node('div', 'daily-start-meta');
    const date = node('time', 'daily-start-date', msg(() => new Date(c.day + 'T00:00:00Z').toLocaleDateString(guessrLocale(), { dateStyle: 'long', timeZone: 'UTC' })));
    date.dateTime = c.day;
    details.append(date, node('span', 'muted', msg('{{rounds}} rounds', () => ({ rounds: formatGuessrNumber(c.totalRounds), count: c.totalRounds }))));
    panel.append(
      details,
      node('p', completed || blocked ? 'daily-already-played' : '', msg(blocked ? ANSWERS_VIEWED_MESSAGE : completed
        ? c.day === utcDay() ? 'You’ve already played today’s Daily.' : 'You’ve already played this Daily.'
        : 'No time limit. Your progress saves automatically.')),
    );
    const start = button(
      status.attemptId ? completed ? msg("View results") : msg("Continue daily") : msg("Start daily"),
      async () => {
        if (busy) return;
        if (!completed && hasViewedDailyAnswers(c.day, storage)) { showDailyAnswersBlock(c.day); return; }
        busy = true;
        try {
          const a = status.attemptId
            ? await service.request<RankedState>(
                "/api/attempts/" + status.attemptId,
              )
            : await service.request<RankedState>("/api/attempts/new", {
                body: { challengeId: c.id },
              });
          if (version === generation) openRanked(a);
        } catch (e) {
          toast(msg(() => localizedError(e)));
        } finally {
          busy = false;
        }
      },
      "primary",
    );
    start.disabled = blocked;
    if (!status.attemptId) start.disabled = newStartsPaused();
    const buttons = node('div', 'daily-attempt-actions');
    buttons.append(start);
    if (status.attemptId && !completed) buttons.append(quitButton(status.attemptId));
    panel.append(buttons);
    main.insertBefore(panel, main.querySelector(".panel"));
  } catch (e) {
    if (version === generation)
      messagePanel(main, msg("Daily unavailable"), msg(() => localizedError(e)));
  }
}
function showDailyAnswersBlock(day: string): void {
  const bookmark = readDailyResume(storage);
  if (bookmark?.day === day) forgetDailyResume(bookmark.id, storage);
  ranked = null;
  const main = shell();
  main.append(pageHeading(node('h1', '', msg('Daily')), button(msg('Back'), home)));
  messagePanel(main, msg('Daily'), msg(ANSWERS_VIEWED_MESSAGE));
}
function renderPublicDaily(summary: DailyResultSummary): void {
  publicDaily = summary;
  ranked = null;
  view = 'ranked';
  const url = guessRouteUrl('ranked', location.href);
  url.searchParams.set('a', summary.id);
  historyReplace(url);
  forgetDailyResume(summary.id, storage);
  const main = shell(), version = generation;
  allowGuessrChangelog(false);
  main.append(pageHeading(node('h1', '', msg('Daily result')), button(msg('Back to daily'), rankedLobby)));
  const hero = dailyScoreSummary(summary.day, summary.score, summary.totalRounds);
  const share = dailyResultShare(summary);
  const actions = node('div', 'finish-actions daily-result-actions'), feedback = node('p', 'error');
  if (share) actions.append(share.element);
  feedback.setAttribute('role', 'status'); feedback.hidden = true;
  const reveal = button(msg('View answers'), async () => {
    if (reveal.disabled) return;
    reveal.disabled = true; reveal.setAttribute('aria-busy', 'true'); feedback.hidden = true;
    try {
      const answers = await api!.publicResult<RankedState>(summary.id, true);
      if (version !== generation) return;
      if (answers.status !== 'complete' || answers.id !== summary.id || answers.day !== summary.day) throw Error('Invalid Daily result.');
      rememberDailyAnswers(summary.day, storage);
      const bookmark = readDailyResume(storage);
      if (bookmark?.day === summary.day) forgetDailyResume(bookmark.id, storage);
      openRanked(answers, undefined, true);
    } catch {
      if (version === generation) {
        setText(feedback, msg('Answers are temporarily unavailable. Please try again later.'));
        feedback.hidden = false;
      }
    } finally {
      reveal.disabled = false; reveal.removeAttribute('aria-busy');
    }
  }, 'secondary');
  reveal.classList.add('daily-view-answers');
  const warning = hoverHelp(reveal, () => tr(VIEW_ANSWERS_WARNING));
  actions.append(reveal);
  hero.append(actions);
  if (summary.day === utcDay() && !hasViewedDailyAnswers(summary.day, storage)) hero.append(node('p', 'daily-answer-warning', msg(VIEW_ANSWERS_WARNING)));
  main.append(hero, feedback, dailyScoreTable(summary));
  clearClue = () => { warning.dispose(); share?.destroy(); };
}
function dailyScoreSummary(day: string, score: number, roundCount: number): HTMLElement {
  const hero = node('section', 'finish-hero daily-score-summary');
  const date = node('time', '', msg(() => new Date(day + 'T00:00:00Z').toLocaleDateString(guessrLocale(), { dateStyle: 'long', timeZone: 'UTC' })));
  date.dateTime = day;
  const total = node('div', 'daily-score-line');
  total.append(node('strong', 'total', msg(() => formatGuessrNumber(score))),
    node('span', 'muted', msg('out of {{value1}}', () => ({ value1: formatGuessrNumber(roundCount * 5000) }))));
  hero.append(date, total); return hero;
}
function openRanked(state: RankedState, reviewRound?: number, readOnly = false): void {
  if (state.status === 'active' && hasViewedDailyAnswers(state.day, storage)) { showDailyAnswersBlock(state.day); return; }
  if (!readOnly) rememberDailyResume(state, storage);
  rankedReadOnly = readOnly;
  if (state.id!==dailyClues?.id || !state.clue?.privateView || readOnly) { dailyClues?.dispose();dailyClues=undefined; }
  if (state.clue?.privateView && !readOnly && api) dailyClues??=new DailyClueConnection(api,state.id);
  ranked = state;
  rankedGuess = null;
  rankedClue = newClueProgress();
  if (state.config && state.clue) {
    const saved = restoreDailyView(storage, { id: state.id, round: state.round, version: state.config.version, bounds: state.bounds, clue: state.clue });
    rankedClue = saved.progress; rankedGuess = saved.guess;
  }
  const url = guessRouteUrl('ranked', location.href);
  url.searchParams.set("a", state.id);
  historyReplace(url);
  view = "ranked";
  if (reviewRound !== undefined) reviewRanked(reviewRound, true);
  else renderRanked();
}
async function rankedImage(
  clue: HTMLElement,
  path: string,
  crop = 1,
): Promise<void> {
  const version = generation;
  imageAbort?.abort();
  imageAbort = new AbortController();
  clue.replaceChildren(clueLoadingPlaceholder());
  clue.classList.add("loading");
  try {
    const blob = await api!.image(path, imageAbort.signal);
    if (version !== generation) return;
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = URL.createObjectURL(blob);
    putClue(clue, imageUrl, crop);
  } catch (e) {
    if (version === generation) {
      clue.classList.remove("loading");
      clue.append(
        node("div", "notice error", msg(() => localizedError(e))),
        button(msg("Retry image"), () => rankedImage(clue, path, crop), "small"),
      );
    }
  }
}
function renderRanked(): void {
  if (!ranked) return;
  view = "ranked";
  const main = shell(true);
  if (ranked.status !== "active") {
    allowGuessrChangelog(false);
    const hero = dailyScoreSummary(ranked.day, ranked.score ?? 0, ranked.totalRounds);
    const share = dailyResultShare(ranked);
    if (share) { const actions = node('div', 'finish-actions daily-result-actions'); actions.append(share.element); hero.append(actions); }
    main.append(pageHeading(node("h1", "", msg('Daily result')), rankedReadOnly && publicDaily
      ? backToResults(() => renderPublicDaily(publicDaily!)) : button(msg("Back to daily"), rankedLobby)), hero);
    const results = dailyResultsTable(ranked, reviewRanked);
    main.append(results.element);
    clearClue = () => { share?.destroy(); results.destroy(); };
    return;
  }
  main.append(
    gameHud({
      label: "Daily",
      badge: "pro",
      round: ranked.round + 1,
      total: ranked.totalRounds,
      score: (ranked.results ?? []).reduce(
        (sum, r) => sum + (r.guess?.score ?? 0),
        0,
      ),
      exit: () => rankedLobby(undefined, ranked!.day),
    }),
  );
  const { clue, mapBar } = makePlayPanels(main, rankedGuess, false);
  updateRoundIndicators(main, rankedClue, ranked.difficultyTier);
  if (ranked.clue) clearClue = attachClueControls(clue, ranked.clue, rankedClue, 256, saveRankedView,
    { difficultyTier: ranked.difficultyTier, readView:dailyClues?.read, resumeView:dailyClues?.resume });
  else if (ranked.image) void rankedImage(clue, ranked.image);
  addSubmit(mapBar, submitRanked, !rankedGuess);
}
async function submitRanked(): Promise<void> {
  if (ranked?.status === 'active' && hasViewedDailyAnswers(ranked.day, storage)) { showDailyAnswersBlock(ranked.day); return; }
  if (
    !api ||
    !ranked ||
    ranked.status !== "active" ||
    busy ||
    !rankedGuess
  )
    return;
  busy = true; showSubmitting();
  document.getElementById("ranked-save-error")?.remove();
  const version = generation;
  board?.setLocked(true);
  const current = { ...ranked };
  const key = "noitamap-guessr-pending-" + current.id;
  let body: { round: number; guess: Point | null; requestId: string; maximum?: number };
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || "null");
    body =
      saved?.round === current.round
        ? saved
        : {
            round: current.round,
            guess: rankedGuess,
            requestId: crypto.randomUUID(),
            ...(current.clue ? { maximum: maximumScore(rankedClue) } : {}),
          };
    sessionStorage.setItem(key, JSON.stringify(body));
  } catch {
    body = {
      round: current.round,
      guess: rankedGuess,
      requestId: crypto.randomUUID(),
      ...(current.clue ? { maximum: maximumScore(rankedClue) } : {}),
    };
  }
  try {
    const next = current.clue?.privateView && dailyClues ? await dailyClues.submit(body) : await api.request<RankedState>(
      "/api/attempts/" + current.id + "/guess",
      { body },
    );
    try {
      sessionStorage.removeItem(key);
    } catch {}
    if (version === generation) openRanked(next, current.round);
  } catch (e) {
    if (version === generation) {
      const main = document.querySelector("main")!,
        box = node("div", "notice error");
      box.id = "ranked-save-error";
      box.append(
        node("span", "", msg(() => localizedError(e) + ' ')),
        button(msg("Retry saving this guess"), submitRanked, "small"),
      );
      main.append(box);
      announce(msg("Your guess was not confirmed. Retry to save it."));
    }
  } finally {
    busy = false;
  }
}
function reviewRanked(ordinal: number, continueGame = false): void {
  const r = ranked?.results?.find((r) => r.ordinal === ordinal);
  if (!r) return;
  const main = shell(true);
  main.append(
    gameHud({
      label: "Daily",
      badge: "pro",
      round: ordinal + 1,
      total: ranked!.totalRounds,
      score: (ranked!.results ?? []).reduce(
        (sum, result) => sum + (result.guess?.score ?? 0),
        0,
      ),
      exit: () => rankedLobby(undefined, ranked!.day),
    }),
  );
  const guess =
    r.guess?.x != null && r.guess.y != null
      ? { x: r.guess.x, y: r.guess.y }
      : null;
  const { clue, bar } = makePlayPanels(main, guess, true, undefined, true);
  bar.append(node("span", "hint", msg(() => guessrGameTerm(r.biome))));
  if (r.clue) {
    const viewport = new ClueViewport(clue, r.clue);
    clearClue = () => viewport.destroy();
    void viewport.show({ dx: 0, dy: 0, level: 6 }).catch(() => {
      if (!clue.isConnected) return;
      clue.classList.remove('loading');
      clue.append(node('p', 'error', msg('Image could not load. No points were charged.')),
        button(msg('Retry image'), () => reviewRanked(ordinal, continueGame), 'small secondary'));
    });
  } else void rankedImage(clue, r.image, 1);
  board?.setMarkers(guess, r.answer, rankedReadOnly ? 'Player’s map marker' : 'Your guess');
  showMapResult(
    main,
    r.name,
    r.guess?.distance ?? null,
    `/?m=dy&se=${r.seed}&ds=1&x=${r.answer.x}&y=${r.answer.y}&z=850`,
    r.guess?.score ?? 0,
    r.difficultyTier,
  );
  roundNavigation(main, continueGame
    ? button(ranked?.status === 'complete' ? msg('View results') : msg('Next round'), renderRanked, 'primary round-next')
    : backToResults(renderRanked),
    msg(rankedReadOnly ? 'The player’s marker is green. The correct location is blue.' : "Your guess is green. The correct location is blue."),
  );
}
function help(trigger: HTMLButtonElement): void {
  const existing = document.getElementById("guessr-help-dialog");
  if (existing) {
    void Dialog.getOrCreateInstance(existing).show();
    return;
  }
  const dialog = node("dialog", "dialog dialog-scrollable");
  dialog.id = "guessr-help-dialog";
  dialog.setAttribute("aria-labelledby", "guessr-help-title");
  const header = node("div", "dialog-header");
  const title = node("h1", "dialog-title fs-lg", msg("How to play"), 'info-circle');
  title.id = "guessr-help-title";
  const dismiss = node("button", "btn-close");
  dismiss.type = "button";
  dismiss.setAttribute("data-bs-dismiss", "dialog");
  bindAttribute(dismiss, 'aria-label', 'Close');
  header.append(title, dismiss);
  const body = node("div", "dialog-body");
  body.append(
    instructionSteps(
      node('p', 'mb-0', msg('Find the starting point marked on the clue map.')),
      node('p', 'mb-0', msg('Explore with the clue controls. Each button shows its point cost. Moving back and zooming in are free.')),
      node('p', 'mb-0', msg('Place your pin on the world map, then submit your guess.')),
    ),
    node("p", "", msg("No time limit. Your progress saves automatically.")),
    node('p', 'fine-print', msg(clueShortcutHelp)),
    node('p', 'fine-print', msg('Guess map. Arrow keys pan, plus and minus zoom, Home resets the view. Focus the map and press Space to place a pin at the centre.')),
  );
  dialog.append(header, body);
  document.body.append(dialog);
  const instance = new Dialog(dialog);
  dialog.addEventListener(
    "hidden.bs.dialog",
    () => {
      instance.dispose();
      dialog.remove();
      const control = trigger.closest('.guessr-nav')?.querySelector<HTMLButtonElement>('.guessr-nav-toggle') ?? trigger;
      if (control.isConnected) control.focus({ preventScroll: true });
    },
    { once: true },
  );
  void instance.show(trigger);
}
window.addEventListener("pagehide", save);
if (!isGuessrAvailable(location.hostname, import.meta.env.DEV)) {
  location.replace(GUESSR_CANONICAL_URL);
} else
  try {
    const entry = new URL(location.href);
    const provider = entry.searchParams.get('signin');
    if (provider === 'twitch' || provider === 'patreon') {
      // Consume once, before saving the OAuth return URL or loading game data.
      entry.searchParams.delete('signin');
      window.history.replaceState(window.history.state, '', entry);
      const auth = await gameAuth();
      if (provider === 'twitch') await auth.loginTwitch();
      else await auth.login();
    }
    const route = readGuessRoute(new URL(location.href)), pane = route.pane;
    if (pane === 'practice') warmDemoBoard();
    const [, config] = await Promise.all([
      initializeGuessrTranslations(),
      imageGameRequest<ImageGameConfig>("/config"),
    ]);
    initializeGuessrChangelog();
    historyReplace(guessRouteUrl(pane, location.href, route));
    pack = { ...config, seed: 0, places: [] };
    streamUI = new StreamUI({
      config,
      shell,
      panels: makePlayPanels,
      cleanupClue: (cleanup) => {
        clearClue = cleanup;
      },
      markers: (guess, answer) => board?.setMarkers(guess, answer),
      lockGuess: locked => board?.setLocked(locked),
      flushMapCamera: () => board?.flushCamera(),
      hud: gameHud,
      result: showMapResult,
      home,
      toast,
    });
    if (pane !== 'leaderboard' && pane !== "stream-picker" && pane !== "stream-result" && pane !== 'pvp' && pane !== 'pvp-game') try {
      const saved = JSON.parse(storage.getItem(IMAGE_SESSION_KEY) || "null");
      if (
        saved?.version === config.version &&
        /^[a-f0-9-]{36}$/.test(saved.id)
      ) {
        imageSession = await imageGameRequest<ImageGameState>(
          `/sessions/${saved.id}`,
        );
        const c = saved.clue;
        if (
          imageSession.current &&
          saved.roundId === imageSession.current.id &&
          c &&
          supportedCamera(imageSession.current.clue, c) &&
          Number.isInteger(c.widest) &&
          c.widest >= c.level &&
          c.widest <= 6 &&
          Number.isInteger(c.travelSpent) &&
          c.travelSpent >= 0 &&
          c.travelSpent <= 5000 &&
          Array.isArray(c.visited) &&
          c.visited.length <= 512 &&
          c.visited.every(
            (s: unknown) => typeof s === "string" && /^-?\d+,-?\d+$/.test(s),
          )
        ) {
          imageClue = c;
          imageGuess = within(saved.guess, pack.bounds) ? saved.guess : null;
          imagePaused = saved.paused === true;
        }
      }
    } catch {
      imageSession = null;
    }
    if (pane === 'leaderboard') {
      const board = new URL(location.href).searchParams.get('board');
      openScoreBoard(route.channel || board === 'channel' ? 'channel' : board === 'daily' ? 'daily' : 'global', route.channel);
    } else if (pane === 'pvp') openPvp();
    else if (pane === 'pvp-game') openPvpGame();
    else if (pane === "stream") openStream();
    else if (pane === "stream-picker") openStreamPicker();
    else if (pane === "stream-result") {
      view = "stream";
      void streamUI.publicResult(
        route.result || "",
      );
    } else if (
      pane === "ranked" ||
      new URLSearchParams(location.hash.slice(1)).has("auth")
    )
      void rankedLobby(
        new URL(location.href).searchParams.get("a") || undefined,
      );
    else if (pane === "practice" && (imageSession || session)) renderPractice();
    else if (pane === 'history') matchHistory(route.channel);
    else if (pane === 'demo-history') demoHistory();
    else home();
  } catch (error) {
    root.replaceChildren(
      node("div", "empty-state", msg(() => localizedError(error))),
      button(msg("Try again"), () => location.reload(), "primary"),
      link(msg("Back to Noitamap"), "/"),
    );
  }
