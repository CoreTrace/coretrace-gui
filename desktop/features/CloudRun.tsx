import { Cloud, CloudUpload, Loader2, XCircle } from "lucide-react";
import {
  type CloudRunModel,
  describe,
  elapsed,
  quoteDetails,
  quoteExpiredMessage,
  running as active,
} from "../useCloudRun";

/**
 * Analyses the open folder in the cloud. The run stops at its price: the
 * platform quotes it and nothing is spent until the reader approves, which is
 * why the confirmation is a separate click and not a spinner.
 */
/**
 * Reports the cloud run and offers its decisions. The run itself is owned above
 * the pages, so leaving this tab does not abandon it.
 *
 * The run stops at its price: the platform quotes it and nothing is spent until
 * the reader approves, which is why the confirmation is a separate click and
 * not a spinner.
 */
export function CloudRun({
  run,
  workspace,
  org,
  typical,
  showStart = true,
  target,
  openResult,
  retryLocally,
}: {
  run: CloudRunModel;
  workspace: string;
  org: string;
  /** Seconds a cloud analysis usually takes here, measured from finished jobs.
      Undefined when too few have run to say anything. */
  typical?: number;
  /** Whether this panel offers its own way to start a run. When the page has
      one button for every kind of analysis, this panel only reports progress
      and stays out of sight until there is some. */
  showStart?: boolean;
  target?: string;
  openResult?: (job: string) => void;
  retryLocally?: () => void;
}) {
  const { phase, seconds, busy } = run;
  const startRun = () => void run.start(workspace, org);
  const stop = () =>
    void run.cancel(phase.phase === "quoted" ? phase.job : undefined);

  // Nothing has happened and this panel cannot start anything: showing an
  // empty box headed "Analyser dans le cloud" only competes with the button
  // that does.
  if (!showStart && phase.phase === "idle") return null;

  return (
    <section className="panel">
      <h2>Analyse dans le cloud{target ? ` · ${target}` : ""}</h2>
      {showStart && (
        <p className="muted">
          Le dossier ouvert est envoyé à la plateforme et analysé avec vos CTU.
          Rien n’est débité tant que vous n’avez pas accepté le devis.
        </p>
      )}

      {showStart && (phase.phase === "idle" || phase.phase === "expired") && (
        <button
          className="primary"
          disabled={busy || !org}
          onClick={() => void startRun()}
        >
          <CloudUpload size={15} />
          {busy ? "Préparation…" : "Analyser dans le cloud"}
        </button>
      )}

      {active(phase) && phase.phase !== "running" && (
        <p>
          <Loader2 size={14} className="spin" /> {describe(phase, seconds)}
        </p>
      )}

      {phase.phase === "quoted" && (
        <p role="status">
          <Cloud size={14} /> {phase.ctu.toLocaleString("fr-FR")} CTU pour cette
          analyse. Rien n’a encore été débité.{" "}
          <span>{quoteDetails(phase)}</span>
          <button
            className="primary"
            disabled={busy}
            onClick={() => void run.approve(phase.job)}
          >
            Confirmer le devis
          </button>
        </p>
      )}

      {phase.phase === "expired" && (
        <p role="status">{quoteExpiredMessage(phase.org)}</p>
      )}

      {phase.phase === "running" && (
        <p>
          <Loader2 size={14} className="spin" />{" "}
          {describe(phase, seconds, typical)}
          {typical !== undefined && (
            <span className="muted">
              {" "}
              (d’après vos analyses précédentes, ~{elapsed(typical)})
            </span>
          )}
        </p>
      )}
      {phase.phase === "done" && (
        <p role="status">
          Analyse terminée.
          {openResult && (
            <button onClick={() => openResult(phase.job)}>
              Voir le rapport
            </button>
          )}
        </p>
      )}
      {(phase.phase === "failed" || phase.phase === "rejected") && (
        <p role="alert" className="error">
          {phase.phase === "failed" ? phase.reason : describe(phase, 0)}
          {retryLocally && (
            <button onClick={retryLocally}>Réessayer sur cette machine</button>
          )}
        </p>
      )}
      {phase.phase === "detached" && (
        <p role="status">
          {describe(phase, 0)}
          {openResult && (
            <button onClick={() => openResult(phase.job)}>
              Voir le statut
            </button>
          )}
        </p>
      )}
      {phase.phase === "cancelled" && <p role="status">{describe(phase, 0)}</p>}

      {(active(phase) || phase.phase === "quoted") &&
        phase.phase !== "stop_requested" && (
          <button disabled={phase.phase === "quoted" && busy} onClick={stop}>
            <XCircle size={15} />
            {phase.phase === "quoted" ? "Refuser" : "Annuler"}
          </button>
        )}
    </section>
  );
}
