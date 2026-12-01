import { language, msg } from "./i18n";
import catalogs from "./locales/errors.json";

/**
 * The desktop's Rust side answers in English, and those answers are stable
 * enough to serve as keys. This is the one place they become the reader's
 * language, so the interface does not change language at the exact moment the
 * reader most needs to understand it. The tables live in locales/*.ts.
 *
 * Whatever a tool itself printed — git, ctrace, the platform — stays as a
 * detail after the translated line: it is evidence, not interface.
 */
export function translateError(text: string): string {
  const locale = language();
  const trimmed = text.trim();
  if (locale === "en") return msg(trimmed);
  const t = catalogs[locale];
  const exact = (t.exact as Record<string, string>)[trimmed];
  if (exact) return exact;
  const files = /^(\d+) of (\d+) file\(s\) analysed\.$/.exec(trimmed);
  if (files)
    return msg("{0} fichier(s) analysé(s) sur {1}.", files[1], files[2]);
  for (const [head, translated] of Object.entries(t.prefixes)) {
    if (trimmed.startsWith(head)) {
      const detail = trimmed.slice(head.length).trim();
      return detail ? `${translated} — ${detail}` : `${translated}.`;
    }
  }
  return msg(trimmed);
}
