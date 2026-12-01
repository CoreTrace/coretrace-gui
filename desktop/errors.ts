import { language, msg } from "./i18n";
import catalogs from "./locales/errors.json";

const analyserAliases = new Map([
  [
    "CoreTrace setup is already in progress.",
    "La préparation de CoreTrace est déjà en cours.",
  ],
  ["CoreTrace setup cancelled.", "Préparation de CoreTrace annulée."],
  [
    "No compatible managed ctrace package for this system. Choose an installed ctrace in Settings.",
    "Aucun paquet ctrace géré compatible avec ce système. Choisissez un exécutable ctrace installé dans les paramètres.",
  ],
  ["No managed ctrace is installed.", "Aucun ctrace géré n’est installé."],
]);

const analyserDetails = new Map([
  [
    "Impossible de vérifier les versions CoreTrace",
    "Impossible de vérifier les versions CoreTrace : {0}",
  ],
  [
    "Téléchargement CoreTrace impossible",
    "Téléchargement CoreTrace impossible : {0}",
  ],
  [
    "Impossible d’ouvrir l’image CoreTrace",
    "Impossible d’ouvrir l’image CoreTrace : {0}",
  ],
]);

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
  const analyserMessage = analyserAliases.get(trimmed);
  if (analyserMessage) return msg(analyserMessage);
  const target =
    /^No official ctrace package for ([\w-]+)\. Choose a compatible installed executable in Settings\.$/.exec(
      trimmed,
    );
  if (target) {
    return msg(
      "Aucun paquet ctrace officiel pour {0}. Choisissez un exécutable compatible installé dans les paramètres.",
      target[1],
    );
  }
  const divider = trimmed.indexOf(" :");
  if (divider !== -1) {
    const template = analyserDetails.get(trimmed.slice(0, divider));
    if (template) return msg(template, trimmed.slice(divider + 2).trimStart());
  }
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
