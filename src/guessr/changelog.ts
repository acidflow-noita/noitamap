import { createReleaseNotes, type Release } from '../release-notes';
import i18next from '../i18n';
import { bindAttribute, bindText, tr } from './i18n';
import { readGuessRoute } from './routes';
import { guessrFeatures } from './release-features';

const features = {
  ...guessrFeatures,
  releaseHistory: {
    title: 'changelog.sinceLastVisit',
    note: 'Unread updates appear at most once a day. Choose "{{whatsNew}}" in the header to read these notes again.',
  },
};

export const GUESSR_RELEASES: readonly Release<keyof typeof features>[] = [
  {
    id: '2026-12-02',
    features: ['releaseHistory'],
    notes: [
      "changelog.leaderboardLayout",
    ],
  },
  {
    id: '2026-11-29',
    features: ['leaderboards'],
    notes: [
      "Player colors refresh when you reopen a saved result.",
      "Click a replay step to watch it. Submitted pins stay in view.",
      "New games draw from different location types and skip repetitive water, lava and rock openings.",
    ],
  },
  {
    id: '2026-11-28',
    features: ['finalTurn', 'mapFit', 'competitiveClues'],
    notes: [
      "In the game menu, the Pro badge is now centered vertically beside the mode name.",
      "The opening clue now appears for chat participants when the countdown ends.",
      "The game skips starting locations that still show a single color after you zoom out four times.",
    ],
  },
  {
    id: '2026-11-27',
    features: ['replays', 'scoreSummary', 'roundCount', 'markers', 'hostReview', 'limits', 'clueReset'],
  },
  {
    id: '2026-11-23',
    notes: [
      "Players voted 8 to 2 to exclude hard puzzles. This applies to new games in all four modes.",
    ],
  },
  {
    id: '2026-11-18',
    notes: [
      "The clue and guess panels line up side by side. {{nextRound}} now appears above the maps.",
      "In round reviews, {{backToResults}} is at the top left.",
      "You can now quit an unfinished game from the {{dailyMode}} page.",
      "The lobby now starts with your saved game or the game modes.",
    ],
  },
  {
    id: '2026-11-17',
    notes: [
      "In {{streamMode}}, the {{hostAction}} and {{chatterAction}} buttons are now side by side.",
      "On phones, the top navigation stays in one row.",
      "The game menu shows wider map previews.",
      "The menu puts {{dailyMode}} beside the other game modes. On phones, each mode has a compact card.",
      "The clue appears above its controls. On small screens, a cost of 0 means the move is free.",
      "Round count and duration are together in game setup.",
      "Round previews open below their row. Share, Save and the standings are closer together.",
      "On shared {{dailyMode}} results, {{share}} and {{answers}} appear above the scores.",
      "The sign-in panel is centered on the {{dailyMode}} page. Twitch sign-in buttons no longer show the Beta badge.",
      "When a streamer reconnects during an open round, their saved pin is ready to submit.",
      "You can now reopen the release notes.",
      "The connection dot glows and pulses slowly while connected. Reduced motion keeps it steady.",
      "Round progress and sharing controls are aligned with the timer.",
      "The join confirmation appears at the top center in green.",
      "Game headers use the same round indicator as the main page.",
      "Status messages stay at the bottom without moving the maps. The streamer name and game mode share one line.",
      "Opening an invitation link joins the game automatically after you sign in.",
      "The timer and sharing controls stay inside the game header.",
      "Submitting a guess keeps the maps and controls in place.",
      "Buttons now use consistent rounded corners, including Pro gift and account controls.",
      "The update notice no longer opens again for each small fix.",
      "{{whatsNew}} now opens automatically only on the NoitaGuessr main page.",
      "Fixed flickering in the game view for chat participants.",
      "Zoom controls line up with the bottom row of movement buttons.",
      "The streamer’s Pro badge stays beside their name in the chatter view.",
      "The button for sharing a game link fits within the header, including longer translations.",
      "The sharing button is now next to {{startGame}} in the lobby. Its status appears underneath.",
      "Expired lobbies no longer reopen as ready. Leaving an unavailable game returns you to the menu.",
      "Account-link confirmation hides account names and IDs until you choose to show them.",
      "Account-link buttons now match the rest of the interface.",
      "Clue navigation buttons show their keyboard shortcuts.",
    ],
  },
  {
    id: '2026-11-16',
    notes: [
      "Updated the game layout with a centered timer and clearer controls.",
      "Map zoom and reset controls are now visible on desktop and mobile.",
      "Pan buttons use a directional layout. Keyboard shortcuts use the same blue labels as the drawing tools.",
      "The Send button shows a spinner while sending and a checkmark after confirmation.",
      "The account menu now keeps sign-in, Pro status and sign-out together.",
      "Stay signed in when you close and reopen the browser. You can refresh Pro status from your account.",
      "Connection status appears in the logo pin. Hover or focus the pin for details.",
    ],
  },
  {
    id: '2026-11-15',
    notes: [
      "Play 1v1 with an invited opponent. The host needs Pro. The opponent can play for free.",
      "The \"{{streaming}}\" option lets chat or your opponent play one round ahead. Turn it off to play each round together. It is on by default for {{streamMode}} and off for 1v1.",
      "{{streamMode}} uses the {{dailyMode}} map with a new set of locations for each game.",
      "Fixed an error that stopped you from creating a game in {{streamMode}} mode.",
      "Before you start a {{streamMode}} game, allow NoitaGuessr to post messages in your Twitch chat.",
      "Submitted answers no longer appear in Twitch chat. Hosts can still post invitation and result links in their channel.",
      "Fixed repeated sign-in requests. Fixed missing changes to a player's submitted answer after a reconnect or page refresh.",
      "1v1 uses your existing Pro sign-in. The lobby shows both players and whether they are ready.",
      "Waiting and ready panels are centered.",
      "If you give up a 1v1 match, the results page opens.",
      "On phones, game panels use the full width, with more room for the clue and touch controls.",
      "Use W, A, S and D to move the clue image. Q zooms out. E zooms in.",
      "Move the guess map with the arrow keys. Zoom with + and -.",
      "The \"{{received}}\" button now looks disabled after your guess is confirmed.",
      "In the results for each round, only player names use player colors. A perfect score of 5,000 points appears in gold.",
      "Game history shows each player's rank and score.",
      "The game results page has a smaller title and a narrower rank column.",
      "If you reach a game-creation limit, setup shows when you can create another game.",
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

const labels = () => ({
  streaming: tr('I’m streaming'), streamMode: tr('Chat vs Streamer'), dailyMode: tr('Daily'),
  hostAction: tr('Play as streamer'), chatterAction: tr('Play as chatter'), nextRound: tr('Next round'),
  backToResults: tr('Back to results'), received: tr('Guess received'), startGame: tr('Start game'),
  howToPlay: tr('How to play'), whatsNew: tr("What's new"), share: tr('Share result'), answers: tr('View answers'),
});

export function createGuessrChangelog(releases = GUESSR_RELEASES) {
  return createReleaseNotes({
    prefix: 'noitamap-guessr-changelog',
    releases, features,
    canAnnounce: () => readGuessRoute(new URL(location.href)).pane === 'home',
    translate: key => key.startsWith('changelog.') ? i18next.t(key) : tr(key, key.includes('{{') ? labels() : undefined),
    preview: feature => feature === 'replays' ? replayPreview() : undefined,
  });
}

let changelog: ReturnType<typeof createGuessrChangelog> | undefined;
export function initializeGuessrChangelog(): void { changelog ??= createGuessrChangelog(); }
export function allowGuessrChangelog(safe: boolean): void { changelog?.setSafe(safe); }
export function showGuessrChangelog(trigger?: HTMLElement): void { void changelog?.show(trigger); }
