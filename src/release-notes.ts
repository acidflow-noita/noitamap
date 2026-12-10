import Dialog from 'bootstrap/js/dist/dialog.js';
import i18next, { languageLocale } from './i18n';

// Announce major features on their original release dates. Omit routine fixes and UI polish.
export interface Release<F extends string> {
  /** ISO date in descending order. Append .01, .02 for separate announcements on the same day. */
  id: string;
  features?: readonly F[];
  notes?: readonly string[];
}

interface Options<F extends string> {
  prefix: string;
  releases: readonly Release<F>[];
  features: Record<F, { title: string; note: string }>;
  translate: (key: string) => string;
  preview?: (feature: F) => HTMLElement | undefined;
  canAnnounce?: () => boolean;
}

interface ReadState {
  through: string;
  day: string;
  before: string;
}

function localDay(): string {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
}

function read(storage: 'localStorage' | 'sessionStorage', key: string): string | null {
  try { return window[storage].getItem(key); } catch { return null; }
}

function store(storage: 'localStorage' | 'sessionStorage', key: string, value: string): boolean {
  try { window[storage].setItem(key, value); return true; } catch { return false; }
}

function readHistory(prefix: string) {
  const key = prefix + '-history';
  const releaseId = /^\d{4}-\d{2}-\d{2}(?:\.\d{2})?$/;
  let memory: ReadState = { through: '', day: '', before: '' };
  function save(state: ReadState) {
    memory = state;
    if (!store('localStorage', key, JSON.stringify(state))) store('sessionStorage', key, JSON.stringify(state));
  }
  function latest(): ReadState {
    for (const storage of ['localStorage', 'sessionStorage'] as const) {
      try {
        const state = JSON.parse(read(storage, key) ?? 'null') as ReadState | null;
        if (state && releaseId.test(state.through) && typeof state.day === 'string' && releaseId.test(state.before)
          && (state.through > memory.through || (state.through === memory.through && state.day >= memory.day))) memory = state;
      } catch { /* Ignore an incomplete or obsolete record. */ }
    }
    return memory;
  }
  if (!latest().through) {
    // Older Guessr builds stored a release day or a day followed by a descriptive slug.
    const legacy = read('localStorage', prefix + '-seen')?.match(/^\d{4}-\d{2}-\d{2}(?=-|$)/)?.[0];
    if (legacy) save({ through: legacy, day: read('sessionStorage', prefix + '-shown') ? localDay() : '', before: legacy });
  }
  return { latest, save };
}

function releaseDialog<F extends string>(options: Options<F>, cutoff: string) {
  const { prefix, releases, features, translate } = options;
  const dialog = document.createElement('dialog');
  dialog.className = 'dialog dialog-scrollable dialog-instant release-notes';
  const header = document.createElement('div');
  header.className = 'dialog-header';
  const title = document.createElement('h1');
  title.id = prefix + '-title';
  title.className = 'dialog-title fs-lg';
  dialog.setAttribute('aria-labelledby', title.id);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn-close';
  close.dataset.bsDismiss = 'dialog';
  header.append(title, close);
  const body = document.createElement('div');
  body.className = 'dialog-body';
  dialog.append(header, body);

  const textBindings: (() => void)[] = [];
  const bind = (node: HTMLElement, key: string) => textBindings.push(() => { node.textContent = translate(key); });
  bind(title, 'changelog.title');
  textBindings.push(() => close.setAttribute('aria-label', i18next.t('seedReport.close')));

  const earlier = document.createElement('details');
  earlier.className = 'changelog-more';
  const summary = document.createElement('summary');
  bind(summary, 'changelog.earlier');
  earlier.append(summary);
  const unreadCount = releases.filter(release => release.id > cutoff).length;
  if (!unreadCount) {
    const message = document.createElement('p');
    bind(message, 'changelog.upToDate');
    body.append(message);
  }
  for (const [index, release] of releases.entries()) {
    const unread = index < unreadCount;
    const section = document.createElement('section');
    section.className = 'release-group';
    const heading = document.createElement('h2');
    const date = document.createElement('time');
    date.dateTime = release.id.slice(0, 10);
    textBindings.push(() => {
      date.textContent = new Date(date.dateTime + 'T00:00:00Z').toLocaleDateString(languageLocale(), { dateStyle: 'long', timeZone: 'UTC' });
    });
    heading.append(date);
    section.append(heading);
    for (const id of release.features ?? []) {
      const feature = document.createElement('div');
      feature.className = 'release-feature';
      const heading = document.createElement('h3');
      const name = document.createElement('span');
      bind(name, features[id].title);
      heading.append(name);
      if (unread) {
        const badge = document.createElement('span');
        badge.className = 'badge badge-subtle theme-success';
        badge.dataset.newFeature = id;
        bind(badge, 'changelog.new');
        heading.append(badge);
      }
      const note = document.createElement('p');
      bind(note, features[id].note);
      feature.append(heading, note);
      if (options.preview) {
        let preview: HTMLElement | undefined;
        const updatePreview = () => {
          if (unread || earlier.open) {
            if (!preview && (preview = options.preview?.(id))) feature.append(preview);
          } else {
            preview?.remove();
            preview = undefined;
          }
        };
        if (unread) updatePreview();
        else earlier.addEventListener('toggle', updatePreview);
      }
      section.append(feature);
    }
    if (release.notes?.length) {
      const list = document.createElement('ul');
      for (const key of release.notes) {
        const item = document.createElement('li');
        bind(item, key);
        list.append(item);
      }
      section.append(list);
    }
    (unread ? body : earlier).append(section);
  }
  if (unreadCount < releases.length) body.append(earlier);
  const refresh = () => textBindings.forEach(update => update());
  refresh();
  i18next.on('languageChanged', refresh);
  return { dialog, unsubscribe: () => i18next.off('languageChanged', refresh) };
}

export function createReleaseNotes<F extends string>(options: Options<F>) {
  const history = readHistory(options.prefix);
  const newest = options.releases[0].id;
  let safe = false;
  let queued = false;
  let destroyed = false;
  let opened: { instance: Dialog; dispose: () => void } | undefined;
  const eligible = () => safe && document.visibilityState !== 'hidden' && (options.canAnnounce?.() ?? true);

  async function open(manual: boolean, trigger?: HTMLElement) {
    if (destroyed || opened || document.querySelector('dialog[open]')) return;
    const previous = history.latest();
    const today = localDay();
    if (!manual && (!eligible() || previous.through >= newest || previous.day === today)) return;
    // A manual reopen recalls this day's highlights. If another release arrived,
    // show just the outstanding releases, even when several arrived together.
    const before = previous.through === newest && previous.day === today ? previous.before : previous.through;
    const cutoff = before || options.releases[1]?.id || '0000-00-00';
    const { dialog, unsubscribe } = releaseDialog(options, cutoff);
    document.body.append(dialog);
    const instance = new Dialog(dialog);
    function dispose() {
      if (opened?.instance !== instance) return;
      unsubscribe();
      instance.dispose();
      dialog.remove();
      opened = undefined;
    }
    opened = { instance, dispose };
    dialog.addEventListener('shown.bs.dialog', () => {
      if (!manual && !eligible()) { void instance.hide(); return; }
      if (history.latest().through < newest) history.save({ through: newest, day: localDay(), before: cutoff });
    }, { once: true });
    dialog.addEventListener('hidden.bs.dialog', () => {
      dispose();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    }, { once: true });
    try { await instance.show(trigger); }
    catch (error) { dispose(); console.warn('Could not display release notes', error); }
    finally { if (!dialog.open) dispose(); }
  }

  function check() {
    if (destroyed || queued || !eligible()) return;
    queued = true;
    queueMicrotask(async () => {
      try {
        const seen = history.latest();
        if (!eligible() || seen.through >= newest || seen.day === localDay()) return;
        // Serialize the first opening when two tabs load together. Acknowledge inside the lock.
        if (navigator.locks) {
          try {
            await navigator.locks.request(options.prefix, () => open(false));
            return;
          } catch (error) {
            if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error;
          }
        }
        await open(false);
      } finally { queued = false; }
    });
  }
  document.addEventListener('hidden.bs.dialog', check);
  document.addEventListener('visibilitychange', check);
  document.addEventListener('close', check, true);
  window.addEventListener('pageshow', check);
  return {
    hasUnread: () => history.latest().through < newest,
    setSafe(value: boolean) {
      safe = value;
      if (safe) check();
      else if (opened) void opened.instance.hide();
    },
    show: (trigger?: HTMLElement) => open(true, trigger),
    destroy() {
      destroyed = true;
      document.removeEventListener('hidden.bs.dialog', check);
      document.removeEventListener('visibilitychange', check);
      document.removeEventListener('close', check, true);
      window.removeEventListener('pageshow', check);
      opened?.dispose();
    },
  };
}
