import { getDateAndTime } from './generation-settings';

type Day = { month: number; day: number };

/** Only the local calendar switches used by enemy-callbacks, chest-placements,
 * potions and starting equipment affect a live scan. UTC weather has its own clock. */
export function generationSeason({ month, day }: Day = getDateAndTime()) {
  if (month === 2 && day === 14) return 'valentine';
  if ((month === 3 && day >= 29) || (month === 4 && day <= 4)) return 'easter';
  if ((month === 4 && day === 30) || (month === 5 && day === 1)) return 'vappu';
  if (month === 6 && day >= 19 && day <= 25) return 'jussi';
  if (month === 8 && day === 24) return 'august24';
  if (month === 12 && day >= 24 && day <= 26) return 'christmas';
  return '';
}

/** Same-seed refreshes can retain the sky clock. Keep marker, search and
 * opening-camera records distinct even when that timestamp is unchanged. */
export function seasonalRevision(revision: string, season = generationSeason()) {
  return season ? revision + '|season=' + season : revision;
}
