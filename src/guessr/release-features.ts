import { bindAttribute, bindText } from './i18n';

export const guessrFeatures = {
  realtimeReplay: {
    title: 'Realtime replay',
    note: 'Watch the round at the player’s pace, including pauses. Leave the switch off for smooth playback, now twice as fast.',
  },
  gameLinks: {
    title: 'Copy game links',
    note: 'Added both game links to the message shared with a score image.',
  },
  leaderboards: {
    title: 'Leaderboards',
    note: 'Compare average scores across Twitch or in one channel. Open Game stats to see wins, perfect rounds and other results.',
  },
  finalTurn: {
    title: 'Waiting for the streamer',
    note: 'If the streamer is still playing the final round, chat sees their name above the scores.',
  },
  mapFit: {
    title: 'Guess map',
    note: 'On small screens, there’s more room to place your pin. In replays, the guess map fills its frame at every zoom level.',
  },
  competitiveClues: {
    title: 'Clue map',
    note: 'In competitive games, each clue image contains only what you can see at your current position and zoom.',
  },
  replays: {
    title: 'Round replays',
    note: 'Watch both maps play back together. On a phone, follow the action automatically or pick one map to watch.',
  },
  markers: {
    title: 'Player pins',
    note: 'Select a player in the round scores to see their pin and the correct location on the map.',
  },
  hostReview: {
    title: 'Host-only review',
    note: 'If a game needs review, only the host can see why.',
  },
  limits: {
    title: 'Daily limit countdown',
    note: 'When the daily limit stops you from playing, the notice shows how long to wait and the reset time in your time zone.',
  },
  clueReset: {
    title: 'Return to start',
    note: 'Press R to return to the starting spot on the clue map. Your zoom stays the same.',
  },
  scoreSummary: {
    title: 'Score summary',
    note: 'Select your score or the streamer’s to find that row in the full table.',
  },
  roundCount: {
    title: 'Number of rounds',
    note: 'Choose 3, 5, 7 or 10 rounds.',
  },
} as const;

type Feature = keyof typeof guessrFeatures;
export const latestFeatures: readonly Feature[] = ['realtimeReplay'];

export function newFeatureBadge(feature: Feature) {
  const badge = document.createElement('span');
  badge.className = 'badge badge-subtle theme-success guessr-new-badge';
  badge.dataset.newFeature = feature;
  badge.hidden = !latestFeatures.includes(feature);
  return bindText(badge, 'New');
}

export function featureLabel(feature: Feature, text: string = guessrFeatures[feature].title) {
  const label = document.createElement('span');
  label.className = 'guessr-feature-label';
  label.append(bindText(document.createElement('span'), text), ' ', newFeatureBadge(feature));
  return label;
}

export function replayLegend() {
  const label = featureLabel('realtimeReplay', 'Replays');
  bindAttribute(label, 'title', guessrFeatures.realtimeReplay.note);
  return label;
}
