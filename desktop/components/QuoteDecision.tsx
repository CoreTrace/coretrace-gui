import { QuoteToolOptions } from "../features/ToolOptionsEditor";
import { language, msg } from "../i18n";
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
          {msg(
            "Cette analyse coûtera {0} CTU.",
            quote.ctu.toLocaleString(language()),
          )}
        </strong>
        <details>
          <summary>{msg("Détails du devis")}</summary>
          <p>{quoteDetails(quote)}</p>
          <QuoteToolOptions tools={quote.tools} />
        </details>
      </div>
      <div className="quote-actions">
        <button
          className="primary"
          disabled={run.busy}
          onClick={() => void run.approve(quote.job)}
        >
          {msg("Confirmer le devis")}
        </button>
        <button disabled={run.busy} onClick={() => void run.cancel(quote.job)}>
          {msg("Refuser")}
        </button>
      </div>
    </div>
  );
}
