declare global {
  interface Window { __noitamapLocalRetries?: WeakSet<object>; }
}

// Vite reports a rejected import before its caller receives the error.
// Claim just that error so a missing optional chunk cannot reload the map.
export async function loadLiquidModule<T>(load: () => Promise<T>, current: () => boolean, release?: () => void) {
  const delays = [400, 1500, 5000, 14000];
  for (let i = 0; ; i++) {
    try { return await load(); }
    catch (error) {
      if (!(error instanceof TypeError) ||
          !/dynamically imported module|importing a module script failed/i.test(error.message)) throw error;
      window.__noitamapLocalRetries?.add(error);
      if (i === delays.length || !current() || !navigator.onLine) throw error;
      if (!i) release?.();
      await new Promise(resolve => setTimeout(resolve, delays[i]));
      if (!current() || !navigator.onLine) throw error;
    }
  }
}
