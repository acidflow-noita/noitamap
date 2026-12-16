import { i18n } from 'i18next';
import { Spell } from './data_sources/overlays';

/**
 * Returns a function that debounces calls to `func` by `delay` milliseconds:
 *
 * @example
 * ```ts
 * const rateLimited = debounce(100, fetchURL);
 *
 * for (let i = 0; i < 10; i++) {
 *    // will only get called once, with q=9, 100ms after this loop executes
 *    rateLimited(`https://google.com?q=${i}`);
 *    // will get called 10 times, immediately with q=0 through q=9
 *    fetchURL(`https://google.com?q=${i}`);
 * }
 * ```
 *
 * @param delay Call `func` no more frequently than every `delay` milliseconds
 * @param func The function to call
 * @returns
 */
export const debounce = <Arg extends any, Args extends Arg[]>(delay: number, func: (...args: Args) => void) => {
  let latest: Args = [] as unknown as Args;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return (...args: Args) => {
    latest = args;
    timer ??= setTimeout(() => {
      timer = undefined;
      func(...latest);
    }, delay);
  };
};

export const assertElementById = <T extends typeof HTMLElement>(id: string, cls: T): InstanceType<T> => {
  const found = document.getElementById(id);
  if (!found) {
    throw new Error(`assertElementById: no element found with id='${id}'`);
  }
  if (!(found instanceof cls)) {
    throw new Error(
      `assertElementById: element with id='${id}' is a '${(found as any).constructor.name}'; expected ${cls.name}`
    );
  }
  return found as InstanceType<T>;
};

export const addEventListenerForId = <K extends keyof HTMLElementEventMap>(
  id: string,
  type: K,
  listener: (this: HTMLElement, ev: HTMLElementEventMap[K] & { target: HTMLElement }) => any,
  options?: boolean | AddEventListenerOptions
) => {
  const el = document.getElementById(id);
  if (!el) {
    const err = new Error(`addEventListenerById: no element found with id='${id}'`);
    console.error(err);
    return;
  }

  el.addEventListener(type, function (event) {
    if (!(event.target instanceof HTMLElement)) return;
    listener.call(this, event as HTMLElementEventMap[K] & { target: HTMLElement });
  });
};

const INTL_LOCALE_MAP: Record<string, string> = { br: 'pt-BR', zh: 'zh-CN' };

let dateFormat: { locale?: string; formatter: Intl.DateTimeFormat } | undefined;
export const formatDate = (d: string, locale?: string) => {
  if (!dateFormat || dateFormat.locale !== locale) {
    const formatter = new Intl.DateTimeFormat(locale ? (INTL_LOCALE_MAP[locale] || locale) : undefined,
      { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
    dateFormat = { locale, formatter };
  }
  return dateFormat.formatter.format(new Date(d));
};

export const getSpellAvailability = (spell: Spell, i18next: i18n): string => {
  if (!spell.isWandSpell && !spell.isPremadeWandSpell) {
    return i18next.t('spell_shops_only', 'Spell shops only');
  } else if (!spell.isWandSpell && spell.isPremadeWandSpell) {
    return i18next.t('spell_shops_wands_in_mines', 'Spell shops; wands in Mines');
  }
  return i18next.t('spell_shops_and_wands', 'Spell shops and wands');
};
