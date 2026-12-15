type MapConnection = { saveData?: boolean; effectiveType?: string };

export function isConstrainedConnection(): boolean {
  const connection = (globalThis.navigator as (Navigator & { connection?: MapConnection }) | undefined)?.connection;
  return !!(connection?.saveData || connection?.effectiveType?.includes('2g'));
}
