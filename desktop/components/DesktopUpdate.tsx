import { msg } from "../i18n";
import { useEffect, useState } from "react";
import { desktop, errorMessage, native } from "../bridge";

export function DesktopUpdate({
  restart,
  blocked,
}: {
  restart: (version: string) => Promise<void>;
  blocked: boolean;
}) {
  const [version, setVersion] = useState<string | null>(null);
  const [stage, setStage] = useState<"available" | "downloading" | "ready">(
    "available",
  );
  const [progress, setProgress] = useState({
    received: 0,
    total: null as number | null,
  });
  const [error, setError] = useState("");
  useEffect(() => {
    if (!native) return;
    let live = true;
    void desktop
      .checkUpdate()
      .then((value) => {
        if (live) setVersion(value);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  if (!version) return null;
  async function download(target: string) {
    setStage("downloading");
    setError("");
    setProgress({ received: 0, total: null });
    try {
      await desktop.downloadUpdate(target, setProgress);
      setStage("ready");
    } catch (e) {
      setStage("available");
      setError(errorMessage(e));
    }
  }
  return (
    <section
      className="notice update-notice"
      aria-label={msg("Mise à jour de CoreTrace")}
    >
      <strong>CoreTrace {version}</strong>
      {stage === "available" && (
        <>
          <button onClick={() => void download(version)}>
            {msg("Télécharger la mise à jour")}
          </button>
          <button onClick={() => setVersion(null)}>{msg("Plus tard")}</button>
        </>
      )}
      {stage === "downloading" && (
        <>
          <span>
            {msg("Téléchargement · ")}
            {(progress.received / 1048576).toFixed(1)}
            {msg(" Mio")}
          </span>
          <progress
            aria-label={msg("Téléchargement de CoreTrace")}
            value={progress.total ? progress.received : undefined}
            max={progress.total ?? undefined}
          />
        </>
      )}
      {stage === "ready" && (
        <>
          <span>
            {blocked
              ? msg("Terminez l’opération en cours pour redémarrer.")
              : msg("Mise à jour prête. Vous pouvez continuer à travailler.")}
          </span>
          <button disabled={blocked} onClick={() => void restart(version)}>
            {msg("Installer et redémarrer")}
          </button>
        </>
      )}
      {error && (
        <span className="error" role="alert">
          {error}
        </span>
      )}
    </section>
  );
}
