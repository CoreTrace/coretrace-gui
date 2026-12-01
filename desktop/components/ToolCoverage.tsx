import { msg } from "../i18n";
import { useState, useEffect, useSyncExternalStore } from "react";
import { desktop, errorMessage, native } from "../bridge";
import type { ToolStatus } from "../types";

let cached: { key: string; probe: Promise<ToolStatus[]> } | undefined;
let revision = 0;
const listeners = new Set<() => void>();
const observe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getRevision = () => revision;

export function invalidateCoverage() {
  cached = undefined;
  revision++;
  for (const listener of listeners) listener();
}
export function prepareCoverage(key: string) {
  if (cached?.key === key) return cached.probe;
  const pending = desktop.probeTools().catch((e) => {
    if (cached?.probe === pending) cached = undefined;
    throw e;
  });
  cached = { key, probe: pending };
  return pending;
}
export function ToolCoverage({ analyser }: { analyser: string }) {
  const configuration = useSyncExternalStore(observe, getRevision, getRevision);
  const [attempt, setAttempt] = useState(0);
  const [coverage, setCoverage] = useState<ToolStatus[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!native) return;
    let active = true;
    setCoverage(null);
    setError("");
    void prepareCoverage(analyser).then(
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
  }, [analyser, configuration, attempt]);
  if (!native) return null;
  if (error)
    return (
      <p role="alert">
        {msg("Couverture des outils indisponible. ")}
        {error}{" "}
        <button onClick={() => setAttempt((n) => n + 1)}>
          {msg("Revérifier les outils")}
        </button>
      </p>
    );
  return (
    <div className="muted small tool-probe" role="status">
      {coverage === null ? (
        msg("Vérification des outils locaux…")
      ) : (
        <>
          {coverage.map((tool) => (
            <p key={tool.name} className={tool.found ? "found" : "absent"}>
              {tool.found ? "✓" : "✗"} {tool.name}
              {tool.version && ` · ${tool.version}`}
              {tool.action && <> · {tool.action}</>}
            </p>
          ))}
          {coverage.some((tool) => !tool.found) ? (
            <>
              <span>Les outils absents ne produisent aucun résultat.</span>
              <button onClick={invalidateCoverage}>
                {msg("Revérifier les outils")}
              </button>
            </>
          ) : !coverage.length ? (
            <span>Aucun outil sélectionné dans cette configuration.</span>
          ) : (
            <span>{msg("Tous les outils vérifiés sont disponibles.")}</span>
          )}
        </>
      )}
    </div>
  );
}
