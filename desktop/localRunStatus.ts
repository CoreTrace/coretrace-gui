import { msg } from "./i18n";
import type { LocalFolderProgress } from "./types";

export function describeLocalRun(progress?: LocalFolderProgress | null) {
  const status = progress?.discovering
    ? msg("Découverte des sources")
    : msg("Analyse locale en cours");
  if (!progress) return status;
  const { discovered, completed, skipped, failed } = progress.counts;
  return (
    `${status} · ${discovered}${msg(" découverts ·")} ` +
    `${completed}${msg(" terminés ·")} ${skipped}${msg(" ignorés ·")} ` +
    `${failed}${msg(" en échec")}`
  );
}
