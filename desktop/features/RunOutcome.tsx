import { msg } from "../i18n";
import { outcome } from "../model";
import type { Job, LocalRun } from "../types";

const jobTones: Record<string, string> = {
  clean: "success",
  completed: "success",
  succeeded: "success",
  findings: "findings",
  partial: "warning",
  capped: "warning",
  failed: "failure",
  rejected: "failure",
  cancelled: "cancelled",
  awaiting_confirmation: "pending",
  queued: "pending",
  running: "active",
  preparing: "active",
  metering: "active",
  preparing_input: "active",
  quoting: "active",
  finalizing: "active",
};

export function JobOutcomeBadge({ job }: { job: Job }) {
  const tone = jobTones[job.conclusion ?? job.status] ?? "unknown";
  return <span className={`badge outcome-badge ${tone}`}>{outcome(job)}</span>;
}

export function LocalOutcomeBadge({ run }: { run: LocalRun }) {
  const tone = run.cancelled
    ? "cancelled"
    : run.warnings.length
      ? "warning"
      : run.exitCode === 0
        ? "success"
        : "failure";
  const label = {
    cancelled: "Annulée",
    warning: "Avertissements",
    success: "Terminée",
    failure: "Échouée",
  }[tone];
  return <span className={`badge outcome-badge ${tone}`}>{msg(label)}</span>;
}
