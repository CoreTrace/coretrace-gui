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
  /** Seconds since the current phase began. */
  seconds: number;
  busy: boolean;
  /** Each resolves to whether the platform accepted the action; the reason
      for a refusal has already been shown. */
  start: (workspace: string, org: string) => Promise<boolean>;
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
    startedAt: number;
    needsRefresh: boolean;
  } | null>(null);
  const [pending, setPending] = useState(0);
  const [clock, setClock] = useState(0);
  const statusRequest = useRef(0);
  const phase = status?.phase ?? IDLE;
  const startedAt = running(phase) ? status?.startedAt : undefined;
  const busy = pending > 0;
  const watching =
    status === null || status.needsRefresh || busy || startedAt !== undefined;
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
      const observedAt = Date.now();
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
        const samePhase =
          current?.phase.phase === next.phase &&
          (next.phase !== "running" ||
            (current.phase.phase === "running" &&
              current.phase.job === next.job));
        return {
          phase: next,
          startedAt: samePhase ? current.startedAt : observedAt,
          needsRefresh: false,
        };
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
    if (startedAt === undefined) return;
    // Animations may be switched off system-wide, and then nothing can turn. A
    // count that ticks every second is motion the reader can trust: it is the
    // real elapsed time, not decoration.
    const tick = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [startedAt]);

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
    seconds:
      startedAt === undefined
        ? 0
        : Math.max(0, Math.floor((clock - startedAt) / 1000)),
    busy,
    start: (workspace, org) =>
      guard(() => desktop.startCloudRun(workspace, org)),
    approve: (job) => guard(() => desktop.confirmCloudRun(job)),
    cancel: (job) => guard(() => desktop.cancelCloudRun(job)),
  };
}

export function quoteDetails({
  org,
  deadline,
}: Extract<CloudPhase, { phase: "quoted" }>): string {
  return `Organisation : ${org} · ${
    deadline
      ? `Valable jusqu’au ${new Date(deadline).toLocaleString("fr-FR")}`
      : "Échéance non communiquée"
  }`;
}

export function quoteExpiredMessage(org: string): string {
  return `Le devis pour ${org} a expiré. Relancez l’analyse pour obtenir un nouveau devis.`;
}

function megabytes(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${Math.max(1, Math.round(bytes / 1024))} Ko`
    : `${(bytes / (1024 * 1024)).toFixed(1)} Mo`;
}

/** mm:ss since a phase began. */
export function elapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m} min ${String(s).padStart(2, "0")} s` : `${s} s`;
}

/**
 * What the run is doing right now, in one line, or null when nothing is.
 * Shared by the panel in the Analyses tab and the notice everywhere else, so
 * the reader is told the same thing wherever they look.
 *
 * Every line carries a figure that changes — a count, a size, the seconds —
 * because animations may be switched off system-wide, and a line that changes
 * is the only proof that anything is still happening.
 */
export function describe(
  phase: CloudPhase,
  seconds: number,
  typical?: number,
): string | null {
  const time = elapsed(seconds);
  switch (phase.phase) {
    case "packing":
      return `Préparation de l’archive : ${phase.files} fichiers (${megabytes(phase.bytes)}) · ${time}`;
    case "uploading":
      return `Envoi de ${phase.files} fichiers (${phase.transferred ? megabytes(phase.transferred) : "0 Ko"} sur ${megabytes(phase.total)}) · ${time}`;
    case "verifying":
      return `Vérification par la plateforme · ${time}`;
    case "quoting":
      return `Calcul du coût · ${time}`;
    case "stop_requested":
      return "Arrêt demandé…";
    case "running": {
      const base = `Analyse en cours dans le cloud · ${time}`;
      if (typical === undefined) return base;
      return seconds < typical
        ? `${base} · environ ${elapsed(typical - seconds)} restant`
        : `${base} · plus longue que d’habitude`;
    }
    case "rejected":
      return `Analyse refusée. ${phase.reason}`;
    case "detached":
      return `Suivi de l’analyse interrompu. Consultez le statut dans l’historique cloud. ${phase.reason}`;
    case "cancelled":
      return phase.spent
        ? "Analyse annulée. Les CTU réservés suivent les règles de la plateforme."
        : "Analyse annulée. Aucun CTU n’a été débité.";
    default:
      return null;
  }
}
