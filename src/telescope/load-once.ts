/** Keep the module promise as well as the browser's module cache. Importing
 * an already loaded module again can still yield to an unrelated task queue.
 * Only share immutable inputs. A failed load leaves the next attempt free. */
export function loadOnce<T>(open: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => pending ??= open().catch(error => {
    pending = undefined;
    throw error;
  });
}
