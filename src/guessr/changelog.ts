import { createReleaseNotes, type Release } from '../release-notes';
import i18next from '../i18n';
import { bindAttribute, bindText, tr } from './i18n';
import { readGuessRoute } from './routes';
import { guessrFeatures } from './release-features';

export const GUESSR_RELEASES: readonly Release<keyof typeof guessrFeatures>[] = [
  { id: '2026-12-13', features: ['realtimeReplay'] },
  { id: '2026-11-29', features: ['leaderboards'] },
  { id: '2026-11-27', features: ['replays', 'roundCount'] },
  {
    id: '2026-11-15',
    notes: [
      "Invite someone to play 1v1. You need Pro to host. Your opponent plays for free.",
      "Added a streaming option that lets chat or an opponent play one round ahead. Turn it off to play each round together. It defaults to on for {{streamMode}} and off for 1v1.",
    ],
  },
];

function replayPreview() {
  const figure = document.createElement('figure');
  figure.className = 'guessr-release-preview';
  const image = document.createElement('img');
  image.width = 900; image.height = 442; image.decoding = 'async';
  image.className = 'border rounded-9';
  bindAttribute(image, 'alt', 'The clue and guess maps play side by side as a player pans, zooms and submits a guess.');
  const toggle = document.createElement('button');
  toggle.type = 'button'; toggle.className = 'btn btn-sm btn-outline theme-secondary';
  let playing = false;
  const show = (animate: boolean) => {
    playing = animate;
    image.src = '/guessr/updates/active-step-replay-2026-11-27.' + (playing ? 'gif' : 'webp');
    bindText(toggle, playing ? 'Stop animation' : 'Play animation');
  };
  show(window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches === true);
  toggle.onclick = () => show(!playing);
  figure.append(image, toggle);
  return figure;
}

export function createGuessrChangelog(releases = GUESSR_RELEASES) {
  return createReleaseNotes({
    prefix: 'noitamap-guessr-changelog',
    releases, features: guessrFeatures,
    canAnnounce: () => readGuessRoute(new URL(location.href)).pane === 'home',
    translate: key => key.startsWith('changelog.') ? i18next.t(key) : tr(key, key.includes('{{streamMode}}') ? { streamMode: tr('Chat vs Streamer') } : undefined),
    preview: feature => feature === 'replays' ? replayPreview() : undefined,
  });
}

let changelog: ReturnType<typeof createGuessrChangelog> | undefined;
export function initializeGuessrChangelog(): void { changelog ??= createGuessrChangelog(); }
export function allowGuessrChangelog(safe: boolean): void { changelog?.setSafe(safe); }
export function showGuessrChangelog(trigger?: HTMLElement): void { void changelog?.show(trigger); }
