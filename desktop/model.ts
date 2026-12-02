import { displayPath } from "./pathLabels";
import { language, msg } from "./i18n";
import type { Job, Limits } from "./types";

export const terminal = (job: Job) =>
  ["completed", "cancelled", "rejected"].includes(job.status);
/**
 * What a job has cost. The listing carries no runs, so summing them reported
 * zero for every past analysis; the platform now puts the total on the job and
 * the runs are only a fallback for an older platform.
 */
export const billed = (job: Job) =>
  job.billed_ctu ?? job.runs.reduce((sum, run) => sum + run.billed_ctu, 0);
const labels: Record<string, string> = {
  completed: "Terminée",
  clean: "Aucun problème",
  findings: "Problèmes détectés",
  failed: "Échec",
  capped: "Plafond atteint",
  rejected: "Refusée",
  cancelled: "Annulée",
  running: "En cours",
  queued: "En attente",
  awaiting_confirmation: "À confirmer",
  preparing: "Préparation",
  metering: "Calcul CTU",
  succeeded: "Terminée",
  // Every status and conclusion the platform sends. One missing value shows the
  // reader an English word in a French interface.
  partial: "Partiellement analysé",
  preparing_input: "Préparation des sources",
  quoting: "Estimation du coût",
  finalizing: "Finalisation",
};
export const outcome = (job: Job) =>
  msg(labels[job.conclusion ?? job.status] ?? job.status.replaceAll("_", " "));
export const number = (value: number) =>
  new Intl.NumberFormat(language()).format(value);
export const date = (value: string) =>
  new Date(value).toLocaleString(language(), {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
export function usage(limits: Limits) {
  // Missing period figures are unknown, never reconstructed from a policy ceiling.
  return {
    remaining: Math.max(0, limits.remaining_budget_ctu),
    allowance: limits.period_allowance_ctu,
    used: limits.period_used_ctu,
  };
}
export function duration(job: Job): string {
  if (
    !job.runs.length ||
    job.runs.some((run) => !run.started_at || !run.finished_at)
  )
    return "—";
  const ms =
    Math.max(...job.runs.map((run) => Date.parse(run.finished_at!))) -
    Math.min(...job.runs.map((run) => Date.parse(run.started_at!)));
  return msg("{0} s", Math.max(0, Math.round(ms / 1000)));
}
export { parseFindings } from "./parseFindings";

export function workspaceRelativePath(value: string, root: string): string {
  let path = value;
  if (path.startsWith("file://")) {
    const uri = new URL(path);
    if (uri.hostname && uri.hostname !== "localhost")
      throw new Error(
        msg("Le résultat désigne un fichier sur une autre machine."),
      );
    path = uri.pathname.replace(/^\/([a-z]:)/i, "$1");
  }
  path = displayPath(decodeURIComponent(path)).replaceAll("\\", "/");
  const base = displayPath(root).replaceAll("\\", "/").replace(/\/$/, "");
  if (path.startsWith("/") || /^[a-z]:/i.test(path)) {
    const windows = /^[a-z]:/i.test(base) || base.startsWith("//");
    const match = windows ? path.toLowerCase() : path;
    const prefix = (windows ? base.toLowerCase() : base) + "/";
    if (!match.startsWith(prefix))
      throw new Error(
        msg(
          "Ce résultat appartient à un autre dossier. Ouvrez le dossier correspondant.",
        ),
      );
    path = path.slice(base.length + 1);
  }
  path = path.replace(/^(\.\/)+/, "");
  if (!path || path.split("/").includes("..") || path.includes(":"))
    throw new Error(msg("Emplacement de résultat invalide."));
  return path;
}

/** Membership vocabulary as the platform names it, in the reader's words. */
const ROLE: Record<string, string> = {
  owner: "Propriétaire",
  admin: "Administrateur",
  member: "Membre",
  viewer: "Lecteur",
  billing: "Facturation",
};
const ACCESS: Record<string, string> = {
  active: "Actif",
  enabled: "Actif",
  invited: "Invité",
  pending: "En attente",
  suspended: "Suspendu",
  removed: "Retiré",
};
export const roleLabel = (role: string) => msg(ROLE[role] ?? role);
export const accessLabel = (state: string) => msg(ACCESS[state] ?? state);
