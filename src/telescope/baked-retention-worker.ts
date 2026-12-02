import { retainPublishedBakes, type PublishedPair } from './baked-retention';

self.onmessage = (event: MessageEvent<PublishedPair>) => {
  void retainPublishedBakes(event.data).then(result => self.postMessage(result), () => self.postMessage(false));
};
