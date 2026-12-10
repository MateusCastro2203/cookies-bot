// Interface language. Every string the window shows comes from a dictionary;
// components never hard-code text.

import { useSyncExternalStore } from 'react';
import { en } from './en.ts';
import { pt, type Dict } from './pt.ts';

export type Lang = 'pt' | 'en';

const STORAGE_KEY = 'cookies.lang';
const dictionaries: Record<Lang, Dict> = { pt, en };

/** Portuguese for any `pt*` locale, English for everything else. */
export function detectLang(navigatorLanguage: string): Lang {
  return navigatorLanguage.toLowerCase().startsWith('pt') ? 'pt' : 'en';
}

/** Text for an error code from the core, or the generic message for a code the window does not know. */
export function errorText(dict: Dict, code: string): string {
  return Object.hasOwn(dict.errors, code)
    ? dict.errors[code as keyof Dict['errors']]
    : dict.errors.generic;
}

function initialLang(): Lang {
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (saved === 'pt' || saved === 'en') return saved;
  } catch {
    // Storage unavailable: fall back to the system language.
  }
  return detectLang(globalThis.navigator?.language ?? '');
}

let current: Lang = initialLang();
const listeners = new Set<() => void>();

function setLang(lang: Lang): void {
  if (lang === current) return;
  current = lang;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, lang);
  } catch {
    // The choice still holds for this session.
  }
  if (typeof document !== 'undefined') document.documentElement.lang = lang === 'pt' ? 'pt-BR' : 'en';
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useT(): { t: Dict; lang: Lang; setLang: (lang: Lang) => void } {
  const lang = useSyncExternalStore(subscribe, () => current, () => current);
  return { t: dictionaries[lang], lang, setLang };
}
