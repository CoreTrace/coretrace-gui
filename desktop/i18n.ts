import en from "./locales/en.json";
import es from "./locales/es.json";
import ja from "./locales/ja.json";
import analyser from "./locales/managed-analyser.json";
import companion from "./locales/companion-tools.json";

export const LANGUAGES = {
  en: "English",
  es: "Español",
  fr: "Français",
  ja: "日本語",
} as const;
export type Language = keyof typeof LANGUAGES;
const catalogs: Record<Language, Readonly<Record<string, string>>> = {
  en: { ...en, ...analyser.en, ...companion.en },
  es: { ...es, ...analyser.es, ...companion.es },
  fr: {},
  ja: { ...ja, ...analyser.ja, ...companion.ja },
};
const storageKey = "coretrace.language";
const supported = (tag: string | null): tag is Language =>
  tag !== null && Object.hasOwn(LANGUAGES, tag);

function detect(): Language {
  try {
    const saved = localStorage.getItem(storageKey);
    if (supported(saved)) return saved;
  } catch {
    // The chosen language can still be used for this session.
  }
  for (const tag of globalThis.navigator?.languages ?? []) {
    const [base = tag] = tag.split("-");
    const language = base.toLowerCase();
    if (supported(language)) return language;
  }
  return "en";
}

let current = detect();
const listeners = new Set<() => void>();
export const language = () => current;
export function subscribeLanguage(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function setLanguage(next: Language) {
  if (!supported(next)) return;
  current = next;
  if (typeof document !== "undefined") document.documentElement.lang = next;
  try {
    localStorage.setItem(storageKey, next);
  } catch {
    // Keep the in-memory choice when storage is unavailable.
  }
  listeners.forEach((listener) => listener());
}
if (typeof document !== "undefined") document.documentElement.lang = current;

/** French is the source language. Named UI strings are translated before
 * interpolation, so paths, source excerpts and tool output stay verbatim. */
export function msg(source: string, ...values: (string | number)[]): string {
  const catalog = catalogs[current];
  // Own keys only: "constructor" and friends are not translations.
  const pattern =
    (Object.hasOwn(catalog, source) ? catalog[source] : undefined) ?? source;
  return values.length
    ? pattern.replace(/\{(\d+)\}/g, (token, index) =>
        String(values[index] ?? token),
      )
    : pattern;
}
