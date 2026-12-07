import { indexMarkerBounds } from './marker-bounds';

self.onmessage = (event: MessageEvent<Float64Array>) => {
  const result = indexMarkerBounds(event.data);
  self.postMessage(result, { transfer: [result.data] });
};
