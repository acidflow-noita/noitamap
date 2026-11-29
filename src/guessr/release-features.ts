import { bindAttribute, bindText } from './i18n';

export const guessrFeatures = {
  leaderboards: {
    title: 'Leaderboards',
    note: 'Compare average scores across all channels or within one Twitch channel. Open Leaderboards in the navigation bar and select a column to sort.',
  },
  finalTurn: {
    title: 'Waiting for the streamer',
    note: 'During the final round, players in chat see the streamer’s name above the scores.',
  },
  mapFit: {
    title: 'Guess map',
    note: 'On small screens you have more room to place a pin. The replay map fills its panel at every zoom level.',
  },
  competitiveClues: {
    title: 'Clue map',
    note: 'In competitive games, each clue image shows only the terrain visible at the current zoom and position.',
  },
  replays: {
    title: 'Round replays',
    note: 'Watch the clue and guess map together. On phones, follow the action or choose a map.',
  },
  markers: {
    title: 'Player pins',
    note: 'Select a player in the round scores to see their guess and the correct location together.',
  },
  hostReview: {
    title: 'Host-only review',
    note: 'Only the host can read the moderation details when a game is flagged for review.',
  },
  limits: {
    title: 'Daily limit countdown',
    note: 'When a daily limit blocks play, the notice shows a countdown and the reset time in your time zone.',
  },
  clueReset: {
    title: 'Return to start',
    note: 'Press R to return to the starting point on the clue map at the current zoom level.',
  },
  scoreSummary: {
    title: 'Score summary',
    note: 'Select your score or the streamer’s score to jump to that player in the full table.',
  },
  roundCount: {
    title: 'Number of rounds',
    note: 'Choose 3, 5, 7 or 10 rounds.',
  },
} as const;

type Feature = keyof typeof guessrFeatures;
export const latestFeatures: readonly Feature[] = ['leaderboards'];
export const previousFeatures: readonly Feature[] = [
  'finalTurn', 'mapFit', 'competitiveClues', 'replays', 'scoreSummary', 'roundCount', 'markers', 'hostReview', 'limits', 'clueReset',
];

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
  const label = featureLabel('replays', 'Replays');
  bindAttribute(label, 'title', guessrFeatures.replays.note);
  return label;
}
