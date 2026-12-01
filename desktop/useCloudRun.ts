import { language, msg } from "./i18n";
import type { ConfigPayload } from "./toolOptions";
import { useCallback, useEffect, useRef, useState } from "react";
import { desktop, errorMessage, native } from "./bridge";
import type { CloudPhase } from "./types";

const IDLE: CloudPhase = { phase: "idle" };

/** Phases where something is happening and the reader may want out. */
export function running(phase: CloudPhase): boolean {
  return (
    phase.phase === "packing" ||
    phase.phase === "uploading" ||
    phase.phase === "verifying" ||
    phase.phase === "quoting" ||
    phase.phase === "running" ||
    phase.phase === "stop_requested"
  );
}

export type CloudRunModel = {
  phase: CloudPhase;
  busy: boolean;
  /** Each resolves to whether the platform accepted the action; the reason
      for a refusal has already been shown. */
  start: (
    workspace: string,
    org: string,
    tools?: string[],
    config?: ConfigPayload,
  ) => Promise<boolean>;
  approve: (job: string) => Promise<boolean>;
  cancel: (job?: string) => Promise<boolean>;
};

/**
 * The one cloud run the application has, wherever it was started from.
 *
 * It lives above the pages because a run outlives the panel that began it: the
 * reader starts one from the editor and expects to be told its price and its
 * result there, not to go looking for the tab that owns it.
 */
export function useCloudRun({
  notify,
  onFinished,
}: {
  notify: (message: string) => void;
  /** Called once per run, when its results are ready to be opened. */
  onFinished: (job: string) => void;
}): CloudRunModel {
  const [status, setStatus] = useState<{
    phase: CloudPhase;
    needsRefresh: boolean;
  } | null>(null);
  const [pending, setPending] = useState(0);
  const statusRequest = useRef(0);
  const phase = status?.phase ?? IDLE;
  const busy = pending > 0;
  const watching =
    status === null || status.needsRefresh || busy || running(phase);
  // Runs already announced. A run finishes once, however many times the status
  // is polled afterwards.
  const announced = useRef(new Set<string>());
  const finished = useRef(onFinished);
  finished.current = onFinished;

  const poll = useCallback(async () => {
    const request = ++statusRequest.current;
    try {
      const next = await desktop.cloudRunStatus();
      if (request !== statusRequest.current) return;
      setStatus((current) => {
        if (
          current &&
          current.phase.phase === next.phase &&
          Object.entries(next).every(
            ([key, value]) => Reflect.get(current.phase, key) === value,
          )
        ) {
          return current.needsRefresh
            ? { ...current, needsRefresh: false }
            : current;
        }
        return { phase: next, needsRefresh: false };
      });
    } catch {
      if (request !== statusRequest.current) return;
      // Keep watching for the next update, even after an action settles.
      setStatus((current) =>
        current && !current.needsRefresh
          ? { ...current, needsRefresh: true }
          : current,
      );
    }
  }, []);

  useEffect(() => {
    if (!native) return;
    void poll();
    return () => {
      statusRequest.current++;
    };
  }, [poll]);

  useEffect(() => {
    if (!native || !watching) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      timer = setTimeout(async () => {
        await poll();
        if (active) schedule();
      }, 1000);
    };
    schedule();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [poll, watching]);

  useEffect(() => {
    if (phase.phase === "done" && !announced.current.has(phase.job)) {
      announced.current.add(phase.job);
      finished.current(phase.job);
    }
  }, [phase]);

  const quoteJob = phase.phase === "quoted" ? phase.job : null;
  const quoteOrg = phase.phase === "quoted" ? phase.org : null;
  const deadline = phase.phase === "quoted" ? phase.deadline : null;
  useEffect(() => {
    if (!quoteJob || quoteOrg === null || !deadline) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      clearTimeout(timer);
      const remaining = Date.parse(deadline) - Date.now();
      if (remaining <= 0) {
        setStatus((current) =>
          current?.phase.phase === "quoted" && current.phase.job === quoteJob
            ? {
                ...current,
                phase: { phase: "expired", job: quoteJob, org: quoteOrg },
              }
            : current,
        );
      } else {
        timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
      }
    };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [quoteJob, quoteOrg, deadline]);

  const lastExpiredJob = useRef<string>(null);
  useEffect(() => {
    if (phase.phase === "expired" && lastExpiredJob.current !== phase.job) {
      lastExpiredJob.current = phase.job;
      notify(quoteExpiredMessage(phase.org));
    }
  }, [phase, notify]);

  const guard = useCallback(
    async (action: () => Promise<void>) => {
      setPending((count) => count + 1);
      try {
        await action();
        return true;
      } catch (e) {
        notify(errorMessage(e));
        return false;
      } finally {
        await poll();
        setPending((count) => count - 1);
      }
    },
    [notify, poll],
  );

  return {
    phase,
    busy,
    start: (workspace, org, tools, config) =>
      guard(() =>
        config
          ? desktop.startCloudRun(workspace, org, tools, config)
          : tools?.length
            ? desktop.startCloudRun(workspace, org, tools)
            : desktop.startCloudRun(workspace, org),
      ),
    approve: (job) => guard(() => desktop.confirmCloudRun(job)),
    cancel: (job) => guard(() => desktop.cancelCloudRun(job)),
  };
}

export function quoteDetails({
  org,
  deadline,
}: Extract<CloudPhase, { phase: "quoted" }>): string {
  return msg(
    "Organisation : {0} · {1}",
    org,
    deadline
      ? msg(
          "Valable jusqu’au {0}",
          new Date(deadline).toLocaleString(language()),
        )
      : msg("Échéance non communiquée"),
  );
}

export function quoteExpiredMessage(org: string): string {
  return msg(
    "Le devis pour {0} a expiré. Relancez l’analyse pour obtenir un nouveau devis.",
    org,
  );
}

function megabytes(bytes: number): string {
  return bytes < 1024 * 1024
    ? msg("{0} Ko", Math.max(1, Math.round(bytes / 1024)))
    : msg("{0} Mo", (bytes / (1024 * 1024)).toFixed(1));
}

export function describe(phase: CloudPhase): string | null {
  switch (phase.phase) {
    case "packing":
      return msg(
        "Préparation de l’archive : {0} fichiers ({1})",
        phase.files,
        megabytes(phase.bytes),
      );
    case "uploading":
      return msg(
        "Envoi de {0} fichiers ({1} sur {2})",
        phase.files,
        phase.transferred ? megabytes(phase.transferred) : msg("0 Ko"),
        megabytes(phase.total),
      );
    case "verifying":
      return msg("Vérification par la plateforme");
    case "quoting":
      return msg("Calcul du coût");
    case "stop_requested":
      return msg("Arrêt demandé…");
    case "running":
      return msg("Analyse en cours dans le cloud");
    case "rejected":
      return msg("Analyse refusée. {0}", phase.reason);
    case "detached":
      return msg(
        "Suivi de l’analyse interrompu. Consultez le statut dans l’historique cloud. {0}",
        phase.reason,
      );
    case "cancelled":
      return phase.spent
        ? msg(
            "Analyse annulée. Les CTU réservés suivent les règles de la plateforme.",
          )
        : msg("Analyse annulée. Aucun CTU n’a été débité.");
    default:
      return null;
  }
}
