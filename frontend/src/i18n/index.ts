import { useSyncExternalStore } from 'react';
import type { Catalog, CatalogModule } from './catalog.ts';
import type russianCatalog from './ru/index.ts';

const preferenceKey = 'viewport-language';

export type LocaleDefinition = {
  tag: string;
  label: string;
  code: string;
  flag: string;
  load?: () => Promise<CatalogModule>;
};

// English needs no catalog; keep it first and load translated chunks only when selected.
export const languages = [
  { tag: 'en-US', label: 'English', code: 'ENG', flag: 'gb.svg' },
  { tag: 'ru-RU', label: 'Русский', code: 'RU', flag: 'ru.svg', load: () => import('./ru/index.ts') },
] as const satisfies readonly [Omit<LocaleDefinition, 'load'>, ...Required<LocaleDefinition>[]];

export type Locale = (typeof languages)[number]['tag'];
export type MessageKey = keyof typeof russianCatalog & string;
const fallback: Locale = languages[0].tag;

type PlaceholderNames<S extends string> = S extends `${string}{${infer Name}}${infer Rest}`
  ? Name | PlaceholderNames<Rest>
  : never;
type NonInterpolatedMessageKey = {
  [K in MessageKey]: [PlaceholderNames<K>] extends [never] ? K : never;
}[MessageKey];
type MessageValue<Name extends string> = Name extends 'count' ? number : string | number;
type MessageArgs<K extends MessageKey> = [PlaceholderNames<K>] extends [never]
  ? [values?: never]
  : [values: { [Placeholder in PlaceholderNames<K>]: MessageValue<Placeholder> }];

function supportedLocale(language: string | null | undefined): Locale | undefined {
  const base = language?.split('-')[0]?.toLowerCase();
  return languages.find(({ tag }) => tag.split('-')[0].toLowerCase() === base)?.tag;
}

function preferredLocale(): Locale {
  if (typeof window === 'undefined') return fallback;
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

let locale: Locale = fallback;
const listeners = new Set<() => void>();
let generation = 0;
let pendingLocale: Locale | null = null;
let catalog: Catalog | undefined;
let plurals = new Intl.PluralRules(fallback);
let numbers = new Intl.NumberFormat(fallback);

export function initializeLocale(): Promise<void> | undefined {
  const preferred = preferredLocale();
  if (preferred === fallback) return;
  // A failed startup catalog must not prevent the English app from opening.
  return loadLocale(preferred, false).catch(() => {});
}

if (typeof document !== 'undefined') document.documentElement.lang = locale;

export { locale };

export function getLocale(): Locale {
  return locale;
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, () => fallback);
}

export function usePendingLocale(): Locale | null {
  return useSyncExternalStore(subscribeLocale, () => pendingLocale, () => null);
}

export function useTranslation() {
  useLocale();
  return t;
}

function notify(): void {
  for (const listener of listeners) listener();
}

function publish(next: Locale, nextCatalog: Catalog | undefined): void {
  locale = next;
  catalog = nextCatalog;
  pendingLocale = null;
  plurals = new Intl.PluralRules(next);
  numbers = new Intl.NumberFormat(next);
  if (typeof document !== 'undefined') document.documentElement.lang = next;
  notify();
}

function translate(key: MessageKey, values?: Record<string, string | number>): string {
  const translation = catalog && Object.hasOwn(catalog, key) ? catalog[key] : undefined;
  let message: string = key;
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

export function t<K extends MessageKey>(key: K, ...args: MessageArgs<K>): string {
  return translate(key, args[0] as Record<string, string | number> | undefined);
}

export function translateKnownMessage(
  message: string,
  fallbackKey: NonInterpolatedMessageKey,
): string {
  if (catalog && Object.hasOwn(catalog, message)) return translate(message as MessageKey);
  return locale === fallback ? message : translate(fallbackKey);
}

function savePreference(next: Locale): void {
  try {
    window.localStorage.setItem(preferenceKey, next);
  } catch {
    // The in-memory choice remains valid until the document is closed.
  }
}

async function loadLocale(next: Locale, persist: boolean): Promise<void> {
  const request = ++generation;
  if (locale === next) {
    if (persist) savePreference(next);
    if (pendingLocale !== null) {
      pendingLocale = null;
      notify();
    }
    return;
  }

  const definition: LocaleDefinition | undefined = languages.find(({ tag }) => tag === next);
  let nextCatalog: Catalog | undefined;
  if (definition?.load) {
    pendingLocale = next;
    notify();
    try {
      nextCatalog = (await definition.load()).default;
    } catch (error) {
      if (request !== generation) return;
      pendingLocale = null;
      notify();
      throw error;
    }
  }
  if (request !== generation) return;

  if (persist) savePreference(next);
  publish(next, nextCatalog);
}

export function changeLocale(next: Locale): Promise<void> {
  return loadLocale(next, true);
}

