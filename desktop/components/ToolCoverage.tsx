import { language, msg, subscribeLanguage } from "../i18n";
import { useState, useEffect, useSyncExternalStore } from "react";
import { desktop, errorMessage, native } from "../bridge";
import type { ToolIssue, ToolStatus } from "../types";

const origins: Record<NonNullable<ToolStatus["origin"]>, string> = {
  ctrace: "Inclus avec ctrace",
  distribution: "Inclus dans la distribution",
  configured: "Chemin configuré",
};

const issues: Record<ToolIssue["kind"], string> = {
  configuration: "La configuration des outils est illisible ou invalide.",
  configurationSize: "La configuration des outils dépasse 1 Mio.",
  lookup: "Impossible de vérifier les paquets flawfinder.",
  metadata: "Les métadonnées du paquet flawfinder sont invalides.",
  unsupported: "Aucun paquet Python portable vérifié pour flawfinder.",
  download: "Impossible de télécharger le paquet flawfinder.",
  integrity:
    "Le paquet flawfinder a échoué à la vérification de sa taille ou de son SHA-256.",
  pythonMissing: "Python 3 est introuvable.",
  environment:
    "Impossible de préparer l’environnement Python privé de flawfinder.",
  launch: "Le programme flawfinder installé ne démarre pas.",
  version: "La version flawfinder n’est pas compatible avec le paquet demandé.",
  storage: "Impossible d’accéder aux fichiers des outils locaux.",
};

export function describeToolIssue(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "kind" in error &&
    typeof error.kind === "string" &&
    Object.hasOwn(issues, error.kind)
  ) {
    const issue = error as ToolIssue;
    return [msg(issues[issue.kind]), issue.detail].filter(Boolean).join(" ");
  }
  return errorMessage(error);
}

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
  useSyncExternalStore(subscribeLanguage, language, language);
  const [attempt, setAttempt] = useState(0);
  const [coverage, setCoverage] = useState<ToolStatus[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!native) return;
    let active = true;
    setCoverage(null);
    setError(null);
    void prepareCoverage(analyser).then(
      (rows) => {
        if (active) setCoverage(rows);
      },
      (e) => {
        if (active) setError(e);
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
        {describeToolIssue(error)}{" "}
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
              {tool.origin && <> · {msg(origins[tool.origin])}</>}
              {tool.setupIssue && <> · {describeToolIssue(tool.setupIssue)}</>}
              {tool.action && <> · {msg(tool.action)}</>}
            </p>
          ))}
          {coverage.some((tool) => !tool.found) ? (
            <>
              <span>
                {msg("Les outils absents ne produisent aucun résultat.")}
              </span>
              <button onClick={invalidateCoverage}>
                {msg("Revérifier les outils")}
              </button>
            </>
          ) : !coverage.length ? (
            <span>
              {msg("Aucun outil sélectionné dans cette configuration.")}
            </span>
          ) : (
            <span>{msg("Tous les outils vérifiés sont disponibles.")}</span>
          )}
        </>
      )}
    </div>
  );
}
