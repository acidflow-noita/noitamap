// GameEmitRainParticles tests the top of the loaded camera rectangle.
export const rainCameraDepth = 1500;

export function localWeatherOptions() {
  if (typeof location === 'undefined' || !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return {};
  const query = new URLSearchParams(location.search);
  const time = query.get('weatherAt');
  const stamp = time?.match(/^\d{4}-\d\d-\d\dT\d\d:00Z$/) ? Date.parse(time) : NaN;
  return { mode: query.get('weather'), metrics: query.get('weatherMetrics') === '1',
    stamp: Number.isFinite(stamp) ? stamp : undefined };
}
