const preferenceKey = 'viewport-language';
const languageParam = 'viewport-language';

type Plural = { other: string } & Partial<Record<Intl.LDMLPluralRule, string>>;
type Catalog = Record<string, string | Plural>;
type Values = Record<string, string | number>;

type LocaleDefinition = {
  tag: string;
  label: string;
  load?: () => Promise<{ default: Catalog }>;
};

export const languages = [
  { tag: 'en-US', label: 'English' },
  // English needs no catalog; load the selected translation chunk only.
  { tag: 'ru-RU', label: 'Русский', load: () => import('./ru') },
] as const satisfies readonly LocaleDefinition[];

type Locale = (typeof languages)[number]['tag'];
const fallback = languages[0].tag;

function supportedLocale(language: string | null | undefined): Locale | undefined {
  const base = language?.split('-')[0]?.toLowerCase();
  return languages.find(({ tag }) => tag.split('-')[0].toLowerCase() === base)?.tag;
}

function preferredLocale(): Locale {
  if (typeof window === 'undefined') return fallback;
  const override = supportedLocale(new URLSearchParams(window.location.search).get(languageParam));
  if (override) return override;
  try {
    const stored = supportedLocale(window.localStorage.getItem(preferenceKey));
    if (stored) return stored;
  } catch {
    // Storage can be unavailable in a restricted browser context.
  }
  const { language, languages: browserLanguages } = window.navigator;
  for (const preference of browserLanguages.length ? browserLanguages : [language]) {
    const supported = supportedLocale(preference);
    if (supported) return supported;
  }
  return fallback;
}

export const locale = preferredLocale();
const definition: LocaleDefinition | undefined = languages.find(({ tag }) => tag === locale);
const catalog = definition?.load ? (await definition.load()).default : undefined;
const plurals = new Intl.PluralRules(locale);
const numbers = new Intl.NumberFormat(locale);

export function t(key: string, values?: Values): string {
  const translation = catalog && Object.hasOwn(catalog, key) ? catalog[key] : undefined;
  let message = key;
  if (typeof translation === 'string') {
    message = translation;
  } else if (translation && typeof values?.count === 'number') {
    message = translation[plurals.select(values.count)] ?? translation.other;
  }
  if (!values) return message;
  return message.replace(/\{(\w+)\}/g, (placeholder, name: string) => {
    if (!Object.hasOwn(values, name)) return placeholder;
    const value = values[name];
    return typeof value === 'number' ? numbers.format(value) : value;
  });
}

export function changeLocale(next: Locale): void {
  if (locale === next) return;
  const url = new URL(window.location.href);
  try {
    window.localStorage.setItem(preferenceKey, next);
    url.searchParams.delete(languageParam);
  } catch {
    // Keep the choice through this navigation even with storage blocked.
    url.searchParams.set(languageParam, next);
  }
  if (url.href === window.location.href) window.location.reload();
  else window.location.replace(url.href);
}
