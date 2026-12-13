import { mountPlayerPicker } from './player-picker';
import { guessrLocale, tr } from './i18n';
import { resultImageShare, type ResultShareControl } from './result-share';
import { streamShareData } from './stream-share-data';
import { streamResultNames } from './stream-display-name';
import type { StreamResult } from './stream-types';

export function streamResultShare(result: StreamResult, viewerId?: string): ResultShareControl | null {
  result = streamResultNames(result);
  // A public result needs no sign-in to select an existing player's card.
  let selected = result.players.some(player => player.id === viewerId) ? viewerId! : result.host.id;
  if (!streamShareData(result, selected)) return null;
  return resultImageShare({
    render: async () => {
      const data = streamShareData(result, selected);
      if (!data) throw Error('Invalid completed result.');
      const { streamShareLabels, renderStreamShareImage } = await import('./stream-share-image');
      const labels = streamShareLabels(data, guessrLocale(), tr);
      return { blob: await renderStreamShareImage(labels), filename: data.filename,
        title: `NoitaGuessr, ${data.player.name}`, alt: [labels.title, labels.date, labels.headline,
          labels.player.name, labels.player.total, labels.player.rank,
          ...(data.kind === 'chatter' ? [labels.streamer.name, labels.streamer.total, labels.streamer.rank] : [labels.outscored])].filter(Boolean).join(', ') };
    },
    controls: refresh => {
      const element = document.createElement('div'); element.className = 'result-share-player';
      const destroy = mountPlayerPicker(element, result.players.map(player => [player.id, player.name]), selected, id => {
        selected = id;
        refresh();
      });
      return { element, destroy };
    },
  });
}
