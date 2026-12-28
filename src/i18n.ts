import i18next, { type BackendModule, type Resource, type ResourceKey } from 'i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import localeUrls from 'virtual:noitamap-locales';
import english from './locales/en/translation.json';
import { STARTUP_REQUEST_TIMEOUT_MS } from './startup';

export const SUPPORTED_LANGUAGES = {
  en: { name: 'English', flag: 'United States' },
  ru: { name: 'Русский', flag: 'Russia' },
  zh: { name: '中文', flag: 'China' },
  de: { name: 'Deutsch', flag: 'Germany' },
  ja: { name: '日本語', flag: 'Japan' },
  uk: { name: 'Українська', flag: 'Ukraine' },
  br: { name: 'Português', flag: 'Brazil' },
  pl: { name: 'Polski', flag: 'Poland' },
  fr: { name: 'Français', flag: 'France' },
  es: { name: 'Español', flag: 'Spain' },
  nl: { name: 'Nederlands', flag: 'Netherlands' },
  fi: { name: 'Suomi', flag: 'Finland' },
  cs: { name: 'Čeština', flag: 'Czechia' },
  it: { name: 'Italiano', flag: 'Italy' },
  sv: { name: 'Svenska', flag: 'Sweden' },
  id: { name: 'Bahasa Indonesia', flag: 'Indonesia' },
} as const;

export type SupportedLanguage = keyof typeof SUPPORTED_LANGUAGES;
export const STARTUP_MESSAGES = english.startup;

/** The map's historic Portuguese identifier is `br`, not a BCP 47 locale. */
export function normalizeLanguageCode(language: string): string {
  const base = language.trim().toLowerCase().replaceAll('_', '-').split('-')[0];
  return base === 'pt' ? 'br' : base;
}

export function currentLanguage(): SupportedLanguage {
  const code = normalizeLanguageCode(i18next.language || 'en');
  return Object.hasOwn(SUPPORTED_LANGUAGES, code) ? code as SupportedLanguage : 'en';
}

export function languageLocale(language: string = currentLanguage()): string {
  const code = normalizeLanguageCode(language);
  return code === 'br' ? 'pt-BR' : code === 'zh' ? 'zh-CN' : code;
}

const bundledResources: Resource = { en: { translation: english } };
const namespaceLoaders = new Map<string, (language: string) => Promise<ResourceKey>>();

/** Let another page share language selection without putting its dictionaries in
 * the map bundle. Its non-English dictionaries are loaded only when selected. */
export function registerTranslationNamespace(
  namespace: string,
  englishResource: ResourceKey,
  load: (language: string) => Promise<ResourceKey>,
): void {
  namespaceLoaders.set(namespace, load);
  bundledResources.en[namespace] = englishResource;
  if (i18next.isInitialized) i18next.addResourceBundle('en', namespace, englishResource);
}

/** Match the sorted keys in the build. Restore real strings, including
 * empty ones, before i18next or the search index sees the dictionary. */
export function decodeDictionary(source: string): ResourceKey {
  const dictionary = JSON.parse(source);
  if (!dictionary.gameContent) return dictionary;
  for (const [section, labels] of Object.entries(dictionary.gameContent)) {
    if (!Array.isArray(labels)) continue;
    const original = english.gameContent[section as keyof typeof english.gameContent] as Record<string, string>;
    const keys = Object.keys(original).sort();
    if (labels.length !== keys.length || labels.some(value => value !== null && typeof value !== 'string'))
      throw Error('Invalid game labels for ' + section);
    dictionary.gameContent[section] = Object.fromEntries(keys.map((key, i) => [key, labels[i] ?? original[key]]));
  }
  return dictionary;
}

async function loadDictionary(language: string, namespace: string): Promise<ResourceKey> {
  if (!Object.hasOwn(SUPPORTED_LANGUAGES, language)) throw Error('Unsupported language');
  if (namespace !== 'translation') {
    const load = namespaceLoaders.get(namespace);
    if (!load) throw Error('Unknown translation namespace');
    return load(language);
  }
  if (!Object.hasOwn(localeUrls, language)) throw Error('Missing translation URL');
  const response = await fetch(localeUrls[language], {
    cache: import.meta.env.PROD ? 'force-cache' : 'no-store',
    signal: AbortSignal.timeout(STARTUP_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw Error('Translation request failed (' + response.status + ')');
  return decodeDictionary(await response.text());
}

const translationBackend: BackendModule = {
  type: 'backend',
  init() {},
  read(language, namespace, callback) {
    void loadDictionary(language, namespace).then(resource => callback(null, resource), error => callback(error, false));
  },
};

// Configure i18next plugins but don't initialize yet
i18next.use(translationBackend).use(LanguageDetector);
let translationsReady: ReturnType<typeof i18next.init> | undefined;

export function initializeTranslations() {
  if (translationsReady) return translationsReady;
  translationsReady = i18next.init({
    fallbackLng: 'en',
    resources: bundledResources,
    ns: ['translation', ...namespaceLoaders.keys()],
    defaultNS: 'translation',
    partialBundledLanguages: true,
    maxRetries: 0,
    debug: false,
    detection: {
      order: ['querystring', 'cookie', 'localStorage', 'sessionStorage', 'navigator', 'htmlTag'],
      lookupQuerystring: 'lng',
      lookupCookie: 'i18next',
      lookupLocalStorage: 'i18nextLng',
      lookupSessionStorage: 'i18nextLng',
      caches: ['localStorage', 'cookie'],
      convertDetectedLanguage: normalizeLanguageCode,
      cookieOptions: { path: '/', sameSite: 'lax' },
    },
    interpolation: { escapeValue: false },
    supportedLngs: Object.keys(SUPPORTED_LANGUAGES),
    load: 'languageOnly',
    cleanCode: true,
    nonExplicitSupportedLngs: true,
  }).catch(error => {
    translationsReady = undefined;
    throw error;
  });
  return translationsReady;
}

export default i18next;
