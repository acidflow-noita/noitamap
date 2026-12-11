import { POITextIndex } from './poi-text-index';

let index: POITextIndex | undefined;
self.onmessage = ({ data }) => {
  try {
    if (data.type === 'build') {
      const start = performance.now();
      index = new POITextIndex(data.table);
      self.postMessage({ type: 'ready', buildMs: performance.now() - start });
    } else if (data.type === 'query' && index) {
      const slots = index.search(data.terms);
      self.postMessage({ type: 'result', query: data.query, slots }, { transfer: [slots.buffer] });
    }
  } catch (error) {
    self.postMessage({ type: 'error', message: String(error) });
  }
};
