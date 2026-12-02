import { errorMessage } from "../bridge";
import { msg } from "../i18n";
import { QuoteDecision } from "../components/QuoteDecision";
import { CircleCheck, CloudUpload, Loader2, XCircle } from "lucide-react";
import {
  type CloudRunModel,
  describe,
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
  tools,
  showStart = true,
  target,
  openResult,
  retryLocally,
}: {
  run: CloudRunModel;
  workspace: string;
  org: string;
  /** The tools to run; absent or empty lets the platform choose them. */
  tools?: string[];
  /** Whether this panel offers its own way to start a run. When the page has
      one button for every kind of analysis, this panel only reports progress
      and stays out of sight until there is some. */
  showStart?: boolean;
  target?: string;
  openResult?: (job: string) => void;
  retryLocally?: () => void;
}) {
  const { phase, busy } = run;
  const startRun = () => void run.start(workspace, org, tools);
  const stop = () =>
    void run.cancel(phase.phase === "quoted" ? phase.job : undefined);

  // Nothing has happened and this panel cannot start anything: showing an
  // empty box headed "Analyser dans le cloud" only competes with the button
  // that does.
  if (!showStart && phase.phase === "idle") return null;

  return (
    <section className="panel">
      <h2>
        {msg("Analyse dans le cloud")}
        {target ? ` · ${target}` : ""}
      </h2>
      {showStart && (
        <p className="muted">
          {msg(
            "Le dossier ouvert est envoyé à la plateforme et analysé avec vos CTU. Rien n’est débité tant que vous n’avez pas accepté le devis.",
          )}
        </p>
      )}

      {showStart && (phase.phase === "idle" || phase.phase === "expired") && (
        <button
          className="primary"
          disabled={busy || !org}
          onClick={() => void startRun()}
        >
          <CloudUpload size={15} />
          {busy ? msg("Préparation…") : msg("Analyser dans le cloud")}
        </button>
      )}

      {active(phase) && (
        <p>
          <Loader2 size={14} className="spin" /> {describe(phase)}
        </p>
      )}

      {phase.phase === "quoted" && <QuoteDecision quote={phase} run={run} />}

      {phase.phase === "expired" && (
        <p role="status">{quoteExpiredMessage(phase.org)}</p>
      )}

      {phase.phase === "done" && (
        <div className="run-outcome">
          <span role="status">
            <CircleCheck size={18} aria-hidden="true" />
            {msg("Analyse terminée.")}
          </span>
          {openResult && (
            <button onClick={() => openResult(phase.job)}>
              {msg("Voir le rapport")}
            </button>
          )}
        </div>
      )}
      {(phase.phase === "failed" || phase.phase === "rejected") && (
        <p role="alert" className="error">
          {phase.phase === "failed"
            ? errorMessage(phase.reason)
            : describe(phase)}
          {retryLocally && (
            <button onClick={retryLocally}>
              {msg("Réessayer sur cette machine")}
            </button>
          )}
        </p>
      )}
      {phase.phase === "detached" && (
        <p role="status">
          {describe(phase)}
          {openResult && (
            <button onClick={() => openResult(phase.job)}>
              {msg("Voir le statut")}
            </button>
          )}
        </p>
      )}
      {phase.phase === "cancelled" && <p role="status">{describe(phase)}</p>}

      {active(phase) && phase.phase !== "stop_requested" && (
        <button onClick={stop}>
          <XCircle size={15} />
          {msg("Annuler")}
        </button>
      )}
    </section>
  );
}
