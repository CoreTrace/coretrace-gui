import { useState, useEffect } from "react";
import { desktop, errorMessage, native } from "../bridge";
import type { ToolStatus } from "../types";

let cached: { key: string; probe: Promise<ToolStatus[]> } | undefined;
export function invalidateCoverage() {
  cached = undefined;
}
function probe(key: string) {
  if (cached?.key === key) return cached.probe;
  const pending = desktop.probeTools().catch((e) => {
    if (cached?.probe === pending) invalidateCoverage();
    throw e;
  });
  cached = { key, probe: pending };
  return pending;
}
export function ToolCoverage({
  analyser,
  config = "",
}: {
  analyser: string;
  config?: string;
}) {
  const [attempt, setAttempt] = useState(0);
  const [coverage, setCoverage] = useState<ToolStatus[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!native) return;
    let active = true;
    setCoverage(null);
    setError("");
    void probe(JSON.stringify([analyser, config])).then(
      (rows) => {
        if (active) setCoverage(rows);
      },
      (e) => {
        if (active) setError(errorMessage(e));
      },
    );
    return () => {
      active = false;
    };
  }, [analyser, config, attempt]);
  if (!native) return null;
  if (error)
    return (
      <p role="alert">
        Couverture des outils indisponible. {error}{" "}
        <button onClick={() => setAttempt((n) => n + 1)}>
          Revérifier les outils
        </button>
      </p>
    );
  return (
    <p className="muted small tool-probe" role="status">
      {coverage === null ? (
        "Vérification des outils locaux…"
      ) : (
        <>
          {coverage.map((tool) => (
            <span key={tool.name} className={tool.found ? "found" : "absent"}>
              {tool.found ? "✓" : "✗"} {tool.name}
            </span>
          ))}
          {coverage.some((tool) => !tool.found) ? (
            <span>— les outils absents ne produisent aucun résultat.</span>
          ) : (
            <span>Tous les outils vérifiés sont disponibles.</span>
          )}
        </>
      )}
    </p>
  );
}
