import { quoteDetails, type CloudRunModel } from "../useCloudRun";
import type { CloudPhase } from "../types";

export function QuoteDecision({
  quote,
  run,
}: {
  quote: Extract<CloudPhase, { phase: "quoted" }>;
  run: CloudRunModel;
}) {
  return (
    <div className="quote-decision">
      <div>
        <strong role="status">
          Cette analyse coûtera {quote.ctu.toLocaleString("fr-FR")} CTU.
        </strong>
        <details>
          <summary>Détails du devis</summary>
          <p>{quoteDetails(quote)}</p>
        </details>
      </div>
      <div className="quote-actions">
        <button
          className="primary"
          disabled={run.busy}
          onClick={() => void run.approve(quote.job)}
        >
          Confirmer le devis
        </button>
        <button disabled={run.busy} onClick={() => void run.cancel(quote.job)}>
          Refuser
        </button>
      </div>
    </div>
  );
}
