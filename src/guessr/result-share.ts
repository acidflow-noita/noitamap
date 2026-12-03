import Dialog from 'bootstrap/js/dist/dialog.js';
import { downloadBlob } from '../image-export';
import { bindAttribute, bindText, onGuessrLanguageChanged, tr } from './i18n';
import { guessRouteUrl } from './routes';
import { buttonNotice } from './button-notice';
import { newFeatureBadge } from './release-features';

export interface ResultShareOptions {
  render: () => Promise<{ blob: Blob; filename: string; title: string; alt: string }>;
  controls?: (refresh: () => void) => { element: HTMLElement; destroy?: () => void };
}
export interface ResultShareControl { element: HTMLButtonElement; destroy: () => void }

function action(label: string, icon: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-outline theme-secondary with-icon';
  const glyph = document.createElement('i');
  glyph.className = `bi bi-${icon}`;
  glyph.setAttribute('aria-hidden', 'true');
  button.append(glyph, bindText(document.createElement('span'), label));
  return button;
}

function canCopyImage(): boolean {
  return !!navigator.clipboard?.write && typeof ClipboardItem !== 'undefined'
    && (typeof ClipboardItem.supports !== 'function' || ClipboardItem.supports('image/png'));
}
function shareLinks() {
  // A shared image can be prepared on localhost or on a saved result URL.
  // Always link to the public modes, independently of the current account or game.
  const site = 'https://dynamic-map.noitamap.com';
  return [tr('Daily') + ' ' + guessRouteUrl('ranked', site).href,
    tr('Chat vs Streamer') + ' ' + guessRouteUrl('stream', site).href].join('\n');
}

function canShare(data: ShareData): boolean {
  try { return !!navigator.share && !!navigator.canShare?.(data); }
  catch { return false; }
}

function nativeShareData(file: File, title: string): ShareData | undefined {
  const image = { files: [file], title };
  const withLinks = { ...image, text: shareLinks() };
  if (canShare(withLinks)) return withLinks;
  if (canShare(image)) return image;
}

function showShareDialog(options: ResultShareOptions, trigger: HTMLElement): () => void {
  const dialog = document.createElement('dialog');
  dialog.className = 'dialog result-share-dialog';
  dialog.setAttribute('aria-labelledby', 'result-share-title');
  const header = document.createElement('div'); header.className = 'dialog-header';
  const title = bindText(document.createElement('h1'), 'Share result');
  title.className = 'dialog-title fs-lg'; title.id = 'result-share-title';
  const close = document.createElement('button'); close.type = 'button'; close.className = 'btn-close';
  close.setAttribute('data-bs-dismiss', 'dialog'); bindAttribute(close, 'aria-label', 'Close');
  header.append(title, close);

  const body = document.createElement('div'); body.className = 'dialog-body';
  const frame = document.createElement('div'); frame.className = 'result-share-preview';
  const placeholder = document.createElement('span'); placeholder.className = 'placeholder placeholder-wave';
  placeholder.setAttribute('aria-hidden', 'true');
  const preview = document.createElement('img'); preview.width = 1200; preview.height = 720; preview.hidden = true;
  frame.append(placeholder, preview);
  const feedback = document.createElement('p'); feedback.className = 'result-share-feedback'; feedback.setAttribute('role', 'status');
  const retry = action('Retry', 'arrow-clockwise'); retry.hidden = true;
  body.append(frame, feedback, retry);

  const footer = document.createElement('div'); footer.className = 'dialog-footer';
  const copy = action('Copy image', 'clipboard');
  const download = action('Download PNG', 'download');
  const share = action('Share image', 'share');
  const links = action('Copy game links', 'link-45deg');
  links.append(newFeatureBadge('gameLinks'));
  bindAttribute(links, 'aria-label', 'Copy game links');
  const linkText = document.createElement('textarea');
  linkText.readOnly = true; linkText.hidden = true; linkText.rows = 2; linkText.className = 'form-control';
  bindAttribute(linkText, 'aria-label', 'Text to copy');
  body.append(linkText);
  copy.hidden = !canCopyImage();
  share.hidden = true;
  footer.append(copy, download, share, links);
  dialog.append(header, body, footer); document.body.append(dialog);
  const instance = new Dialog(dialog);
  // Popovers must live in the dialog's top layer to remain visible.
  const notice = buttonNotice(copy, dialog);
  const linkNotice = buttonNotice(links, dialog);
  let closed = false, revision = 0, objectUrl: string | undefined, file: File | undefined;
  let busy = false, shareTitle = 'NoitaGuessr';
  const buttons = () => { copy.disabled = download.disabled = share.disabled = !file || busy; };
  const clearImage = () => {
    file = undefined;
    preview.hidden = true;
    preview.removeAttribute('src');
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
  };
  const render = async () => {
    const current = ++revision;
    clearImage(); notice.dispose(); linkNotice.dispose(); linkText.hidden = true; buttons();
    retry.hidden = true; placeholder.hidden = false; frame.setAttribute('aria-busy', 'true');
    bindText(feedback, 'Preparing image…');
    try {
      const image = await options.render();
      const { blob } = image;
      if (closed || current !== revision) return;
      file = new File([blob], image.filename, { type: 'image/png' });
      objectUrl = URL.createObjectURL(blob);
      preview.src = objectUrl;
      preview.alt = image.alt; shareTitle = image.title;
      preview.hidden = false; placeholder.hidden = true;
      share.hidden = !nativeShareData(file, shareTitle);
      bindText(feedback, () => '');
    } catch {
      if (closed || current !== revision) return;
      placeholder.hidden = true; retry.hidden = false;
      bindText(feedback, 'Could not create the image. Try again.');
    } finally {
      if (!closed && current === revision) { frame.setAttribute('aria-busy', 'false'); buttons(); }
    }
  };
  copy.addEventListener('click', async () => {
    if (!file || busy) return;
    const current = revision;
    busy = true; buttons(); notice.dispose(); bindText(feedback, () => '');
    try {
      // The ready PNG is written in the click handler, retaining user activation.
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': file })]);
      if (!closed && revision === current) notice.show(tr('Copied'));
    } catch {
      if (!closed && revision === current) bindText(feedback, 'Could not copy the image. Download the PNG instead.');
    } finally { busy = false; if (!closed) buttons(); }
  });
  download.addEventListener('click', () => {
    if (file && !busy) downloadBlob(file, file.name);
  });
  links.addEventListener('click', async () => {
    const value = shareLinks();
    try {
      await navigator.clipboard.writeText(value);
      if (!closed) linkNotice.show(tr('Copied'));
    } catch {
      if (closed) return;
      linkText.value = value; linkText.hidden = false; linkText.focus(); linkText.select();
      bindText(feedback, 'Select and copy the highlighted text.');
    }
  });
  share.addEventListener('click', async () => {
    if (!file || busy) return;
    const data = nativeShareData(file, shareTitle);
    if (!data) return;
    const current = revision;
    busy = true; buttons(); bindText(feedback, () => '');
    try {
      // No attempt URL, credentials or page query string enters the share sheet.
      await navigator.share(data);
    } catch (error) {
      if (!closed && revision === current && (error as { name?: string })?.name !== 'AbortError')
        bindText(feedback, 'Could not share the image. Download the PNG instead.');
    } finally { busy = false; if (!closed) buttons(); }
  });
  retry.addEventListener('click', () => { void render(); });
  const unsubscribe = onGuessrLanguageChanged(() => { void render(); });
  const destroy = () => {
    if (closed) return;
    closed = true; ++revision;
    unsubscribe(); controls?.destroy?.(); notice.dispose(); linkNotice.dispose(); clearImage(); instance.dispose(); dialog.remove();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  };
  dialog.addEventListener('hidden.bs.dialog', destroy, { once: true });
  const controls = options.controls?.(() => { void render(); });
  if (controls) body.prepend(controls.element);
  buttons();
  void instance.show(trigger);
  void render();
  return destroy;
}

/** Shared PNG actions use the loaded result and preserve native user activation. */
export function resultImageShare(options: ResultShareOptions): ResultShareControl {
  const element = action('Share result', 'share');
  element.classList.add('result-share-open');
  let close: (() => void) | undefined;
  element.addEventListener('click', () => { close?.(); close = showShareDialog(options, element); });
  return { element, destroy: () => { close?.(); } };
}
