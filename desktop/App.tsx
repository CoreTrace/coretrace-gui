import { msg } from "./i18n";
import { useLanguage } from "./useLanguage";
import { QuoteDecision } from "./components/QuoteDecision";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Building2,
  Code2,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Home,
  LoaderCircle,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  Settings2,
  X,
} from "lucide-react";
import { desktop, errorMessage, native, type AnalyserStatus } from "./bridge";
import { invalidateCoverage } from "./components/ToolCoverage";
import { DesktopUpdate } from "./components/DesktopUpdate";
import { describeLocalRun } from "./localRunStatus";
import { Dialog, useConfirm } from "./components/Dialog";
import { describeToolIssue, prepareCoverage } from "./components/ToolCoverage";
import { displayPath, workspaceLabel } from "./pathLabels";
import { isLocalSource } from "./launch";
import {
  AnalysisLaunch,
  type LaunchOptions,
  type LaunchTarget,
} from "./features/AnalysisLaunch";
import { describe, running, useCloudRun } from "./useCloudRun";
import { Login } from "./components/Login";
import { Dashboard } from "./features/Dashboard";
import { Repositories } from "./features/Repositories";
import { Analyses } from "./features/Analyses";
import { Settings } from "./features/Settings";
import type { EditorHandle } from "./features/WorkspaceEditor";
import { useWorkspaceDiagnostics } from "./useWorkspaceDiagnostics";
import { useCloud } from "./useCloud";
import { workspaceRelativePath } from "./model";
import type {
  CloudPhase,
  Job,
  LocalFolderProgress,
  LocalResult,
  LocalRun,
  Document,
  FindingSource,
  SourceExcerpt,
  Page,
  Repository,
  Workspace,
} from "./types";
const WorkspaceEditor = lazy(() =>
  import("./features/WorkspaceEditor").then((module) => ({
    default: module.WorkspaceEditor,
  })),
);

const pages = {
  home: "Accueil",
  analyses: "Analyses",
  repositories: "Dépôts",
  workspace: "Espace de code",
  settings: "Paramètres",
};
const navigation = [
  { id: "home", icon: Home },
  { id: "analyses", icon: Activity },
  { id: "repositories", icon: FolderGit2 },
  { id: "workspace", icon: Code2 },
] as const;
type TabContext = { paths: string[]; active: string };
type EditorSession = {
  active: string;
  tabs: Record<string, TabContext>;
};

const editorSessionKey = "coretrace.editor-session";

function restoreEditorSession(): EditorSession {
  try {
    const saved = localStorage.getItem(editorSessionKey);
    if (saved) {
      const session = JSON.parse(saved) as Partial<EditorSession> | null;
      if (
        typeof session?.active === "string" &&
        session.tabs &&
        typeof session.tabs === "object"
      ) {
        return { active: session.active, tabs: session.tabs };
      }
    }
  } catch {
    // The disk session can still restore the folders.
  }
  return { active: "", tabs: {} };
}

function announceCloudRun(
  phase: CloudPhase,
  onCard: boolean,
  finishedToast: boolean,
) {
  if (running(phase)) return describe(phase);
  if (phase.phase === "quoted") return msg("Devis disponible");
  if (onCard) return null; // Terminal states have live text on the run card.
  switch (phase.phase) {
    case "done":
      return finishedToast ? null : msg("Analyse terminée");
    case "failed":
      return msg("Échec de l’analyse");
    case "expired":
      return msg("Devis expiré");
    default:
      return describe(phase);
  }
}

function makeSourceExcerpt(
  project: string,
  relative: string,
  document: Document,
  line: number,
  revision?: string,
  matchesAnalysis?: boolean,
): SourceExcerpt {
  const lines = document.content.split(/\r?\n/);
  if (!Number.isInteger(line) || line < 1 || line > lines.length) {
    throw new Error(
      msg("Le numéro de ligne est absent ou hors du fichier disponible."),
    );
  }
  const firstLine = Math.max(1, line - 4);
  return {
    project: project,
    path: relative,
    line,
    firstLine,
    lines: lines
      .slice(firstLine - 1, line + 4)
      .map((text) => (text.length > 2000 ? text.slice(0, 2000) + "…" : text)),
    revision,
    matchesAnalysis,
  };
}

export default function App() {
  useLanguage();
  const cloud = useCloud();
  const [page, setPage] = useState<Page>("home");
  const [collapsed, setCollapsed] = useState(false);
  // Several folders can be open at once; `workspace` is the one being edited.
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const openTabs = useRef<Record<string, TabContext>>({});
  const editorSession = useRef<EditorSession>({ active: "", tabs: {} });
  const rememberContext = () => {
    try {
      localStorage.setItem(
        editorSessionKey,
        JSON.stringify(editorSession.current),
      );
    } catch {
      // Storage availability does not affect the current editor.
    }
  };
  const editorHandles = useRef(new Map<string, EditorHandle>());
  const pendingOpen = useRef(
    new Map<
      string,
      {
        path: string;
        line?: number;
        verified?: Document;
        resolve: () => void;
        reject: (error: unknown) => void;
      }
    >(),
  );
  const [visited, setVisited] = useState<Set<string>>(new Set());
  const [dirtyRoots, setDirtyRoots] = useState<Set<string>>(new Set());
  const anyDirty = dirtyRoots.size > 0;
  // The folder in front right now. A closure captures the folder as it was when
  // it started, and an analysis outlives that.
  const activeWorkspace = useRef<string | undefined>(undefined);
  // What the previous session had open. Choosing the executable and reopening
  // the same folders every time is work the reader already did once.
  useEffect(() => {
    if (!native) return;
    void desktop
      .restoreSession()
      .then((session) => {
        if (session.analyser) setAnalyser(session.analyser);
        const context = restoreEditorSession();
        editorSession.current = context;
        for (const folder of session.workspaces) {
          const tabs = context.tabs?.[folder.path];
          if (
            Array.isArray(tabs?.paths) &&
            tabs.paths.every((path) => typeof path === "string") &&
            typeof tabs.active === "string"
          ) {
            openTabs.current[folder.id] = tabs;
          }
        }
        const [fallback] = session.workspaces;
        if (fallback) {
          setWorkspaces(session.workspaces);
          const first =
            session.workspaces.find(
              (folder) => folder.path === context.active,
            ) ?? fallback;
          setWorkspace(first);
          activeWorkspace.current = first.id;
        }
      })
      .catch((e) => setMessage(errorMessage(e)))
      .finally(() => setRestoring(false));
  }, []);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const dirty = !!workspace && dirtyRoots.has(workspace.id);
  useEffect(() => {
    if (page !== "workspace" || !workspace) return;
    setVisited((old) =>
      old.has(workspace.id) ? old : new Set([...old, workspace.id]),
    );
  }, [page, workspace]);
  useEffect(() => {
    if (!anyDirty) return;
    const prevent = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [anyDirty]);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  // A message is information; it leaves on its own unless the reader is
  // reading it. Decisions and offers are separate notices and stay.
  const [holdMessage, setHoldMessage] = useState(false);
  const [messageFocused, setMessageFocused] = useState(false);
  useEffect(() => {
    if (!message || holdMessage || messageFocused) return;
    const timer = setTimeout(() => setMessage(""), 8000);
    return () => clearTimeout(timer);
  }, [message, holdMessage, messageFocused]);
  useEffect(() => {
    if (!message) {
      setHoldMessage(false);
      setMessageFocused(false);
    }
  }, [message]);
  const [login, setLogin] = useState(false);
  const [cloneError, setCloneError] = useState("");
  const openCloneDialog = (name = "") => {
    setCloneError("");
    setClone(name);
  };
  const [clone, setClone] = useState<string | null>(null);
  const cloudScope = cloud.scope;
  const activeCloudScope = useRef(cloudScope);
  activeCloudScope.current = cloudScope;
  const [selection, setSelection] = useState<{
    scope: string;
    job: Job;
  } | null>(null);
  const selectedJob = selection?.scope === cloudScope ? selection.job : null;
  const setSelectedJob = (job: Job | null) =>
    setSelection(job ? { scope: cloudScope, job } : null);
  const [repoDraft, setRepoDraft] = useState<{
    scope: string;
    repo: Repository;
  } | null>(null);
  const draftRepo = repoDraft?.scope === cloudScope ? repoDraft.repo : null;
  const setDraftRepo = (repo: Repository | null) =>
    setRepoDraft(repo ? { scope: cloudScope, repo } : null);
  const [analyser, setAnalyser] = useState("");
  const [restoring, setRestoring] = useState(native);
  const [analyserInfo, setAnalyserInfo] = useState<AnalyserStatus | null>(null);
  const [analyserError, setAnalyserError] = useState("");
  const [launch, setLaunch] = useState<LaunchTarget | null>(null);
  const [installing, setInstalling] = useState(false);
  const [managedPreparing, setManagedPreparing] = useState(false);
  const managedWork = useRef<Promise<string | null> | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [launchError, setLaunchError] = useState("");
  const [localActivity, setLocalActivity] = useState<{
    workspace: Workspace;
    path?: string;
    error?: string;
  } | null>(null);
  const [cloudTarget, setCloudTarget] = useState<{
    workspace: Workspace;
    scope: string;
  } | null>(null);
  const visibleCloudTarget =
    cloudTarget?.scope === cloudScope ? cloudTarget.workspace : undefined;
  const [cloudStartFailed, setCloudStartFailed] = useState(false);
  const refreshAnalyser = async () => {
    try {
      setAnalyserInfo(await desktop.analyserStatus());
      setAnalyserError("");
    } catch (e) {
      setAnalyserError(errorMessage(e));
    }
  };
  const startManagedPreparation = () => {
    if (managedWork.current) return managedWork.current;
    setManagedPreparing(true);
    const pending = Promise.resolve()
      .then(() => desktop.prepareAnalyser())
      .then((path) => {
        if (path) setAnalyser(path);
        return path;
      })
      .finally(() => {
        managedWork.current = null;
        setManagedPreparing(false);
        void refreshAnalyser();
      });
    managedWork.current = pending;
    return pending;
  };
  useEffect(() => {
    if (native && !restoring) void startManagedPreparation().catch(() => {});
  }, [restoring]);
  useEffect(() => {
    if (!native || restoring) return;
    void refreshAnalyser();
    if (!installing && !managedPreparing) return;
    const timer = setInterval(() => void refreshAnalyser(), 300);
    return () => clearInterval(timer);
  }, [analyser, restoring, installing, managedPreparing]);
  useEffect(() => {
    if (native && !restoring && analyser)
      void prepareCoverage(analyser).catch(() => {});
  }, [analyser, restoring]);
  const [localReport, setLocal] = useState<{
    result: LocalResult;
    workspace: Workspace;
  } | null>(null);
  const local = localReport?.result ?? null;
  const [localRunning, setLocalRunning] = useState(false);
  const [localProgress, setLocalProgress] =
    useState<LocalFolderProgress | null>(null);
  // What ran on this machine in the open folder, newest first. Reloaded when
  // the folder changes and when a run finishes, which are the times it moves.
  const [history, setHistory] = useState<{
    workspace: string;
    runs: LocalRun[];
  } | null>(null);
  const localHistory =
    history?.workspace === workspace?.id ? (history?.runs ?? []) : [];
  // Runs reported this session, on top of what the history remembers.
  const [reportedNow, setReportedNow] = useState<Set<string>>(new Set());
  const reportedRuns = new Set([
    ...localHistory.filter((r) => r.reported).map((r) => r.id),
    ...reportedNow,
  ]);
  useEffect(() => {
    if (!native || !workspace) {
      setHistory(null);
      return;
    }
    let live = true;
    void desktop
      .localHistory(workspace.id)
      .then((runs) => {
        if (live) setHistory({ workspace: workspace.id, runs });
      })
      .catch(() => {
        if (live) setHistory(null);
      });
    return () => {
      live = false;
    };
  }, [workspace, localRunning]);
  const folderRunning = localRunning && !localActivity?.path;
  useEffect(() => {
    if (!native || !folderRunning) {
      setLocalProgress(null);
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const progress = await desktop.localAnalysisProgress();
        if (active) setLocalProgress(progress);
      } catch {
        // The local analysis can continue without an intermediate count.
      }
      if (active) timer = setTimeout(() => void poll(), 1000);
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [folderRunning]);
  // A cloud run started from the editor is still the reader's run when they
  // move to another tab, so it is owned here and reports itself in notices.
  const [finishedJob, setFinishedJob] = useState("");
  const cloudRun = useCloudRun({
    notify: setMessage,
    onFinished: (job) => {
      setFinishedJob(job);
      void cloud.refresh(["jobs", "limits"]);
    },
  });
  const cloudPhase = cloudRun.phase.phase;
  const latestLocalRun = localHistory.find((run) => !run.cancelled);
  const editorDiagnostics = useWorkspaceDiagnostics(
    workspace && (page === "workspace" || visited.has(workspace.id))
      ? workspace.id
      : undefined,
    latestLocalRun,
    cloud.jobs,
    cloud.org,
    cloud.scope,
    cloudRun.phase.phase === "done" ? cloudRun.phase.job : undefined,
    localReport?.workspace.id === workspace?.id &&
      local?.runId === latestLocalRun?.id
      ? local?.report
      : undefined,
  );
  const confirm = useConfirm();
  const quote = cloudRun.phase.phase === "quoted" ? cloudRun.phase : undefined;
  useEffect(() => {
    setSelectedJob(null);
    setDraftRepo(null);
  }, [cloudScope]);
  const [endingSession, setEndingSession] = useState(false);
  const exitPending = useRef(false);
  const stopAnalyserPreparation = async (includeManual = false) => {
    const pending = managedWork.current;
    if (!pending && !includeManual) return;
    await desktop.cancelAnalyserInstall();
    await pending?.catch(() => {});
  };
  const prepareExit = async (restart: boolean, finish: () => Promise<void>) => {
    if (exitPending.current) return;
    exitPending.current = true;
    try {
      const decision = await confirm(
        restart ? msg("Redémarrer CoreTrace ?") : msg("Fermer CoreTrace ?"),
        [
          installing && msg("Le téléchargement de l’analyseur est en cours."),
          localRunning && msg("Une analyse locale est en cours."),
          anyDirty && msg("Des modifications ne sont pas enregistrées."),
          restart && msg("La mise à jour sera installée."),
        ]
          .filter(Boolean)
          .join(" "),
        anyDirty
          ? restart
            ? msg("Enregistrer et redémarrer")
            : msg("Enregistrer et quitter")
          : restart
            ? msg("Redémarrer")
            : msg("Quitter"),
        anyDirty
          ? restart
            ? msg("Abandonner et redémarrer")
            : msg("Quitter")
          : undefined,
      );
      if (!decision) return;
      setEndingSession(true);
      if (anyDirty && decision === true) {
        for (const handle of editorHandles.current.values())
          await handle.saveDrafts();
      }
      await stopAnalyserPreparation(installing);
      if (localRunning) await desktop.cancelLocal();
      await finish();
    } catch (e) {
      setMessage(errorMessage(e));
    } finally {
      setEndingSession(false);
      exitPending.current = false;
    }
  };
  const exitRef = useRef(prepareExit);
  exitRef.current = prepareExit;
  // Native close requests also respect unsaved buffers; beforeunload alone is not sufficient in a WebView.
  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        const window = getCurrentWindow();
        const off = await window.onCloseRequested(async (event) => {
          if (exitPending.current) {
            event.preventDefault();
            return;
          }
          if (anyDirty || localRunning || installing || preparing) {
            event.preventDefault();
            await exitRef.current(false, () => window.destroy());
            return;
          }
          if (!managedWork.current) return;
          event.preventDefault();
          exitPending.current = true;
          try {
            await stopAnalyserPreparation();
            await window.destroy();
          } catch (e) {
            setMessage(errorMessage(e));
          } finally {
            exitPending.current = false;
          }
        });
        if (disposed) off();
        else unlisten = off;
      })
      .catch((e) => setMessage(errorMessage(e)));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [anyDirty, localRunning, installing, preparing, confirm]);
  const canSwitch = async () => {
    if (busy || localRunning || installing || preparing || restoring) {
      setMessage(
        msg(
          "Attendez la fin de l’opération en cours avant de changer de dossier.",
        ),
      );
      return false;
    }
    return true;
  };
  const rememberActive = (next: Workspace | null) => {
    activeWorkspace.current = next?.id;
    editorSession.current.active = next?.path ?? "";
    rememberContext();
  };
  const activate = (next: Workspace | null) => {
    if (!next) return;
    setWorkspaces((open) =>
      open.some((w) => w.id === next.id) ? open : [...open, next],
    );
    setWorkspace(next);
    rememberActive(next);
    setLocal(null);
    setPage("workspace");
  };
  /** Switches to a folder already open while its editor retains the draft. */
  const switchTo = async (id: string) => {
    const next = workspaces.find((w) => w.id === id);
    if (!next || next.id === workspace?.id) return false;
    if (!(await canSwitch())) return false;
    setWorkspace(next);
    rememberActive(next);
    setLocal(null);
    return true;
  };
  const closeFolder = async (id: string) => {
    if (id === workspace?.id && !(await canSwitch())) return;
    try {
      const handle = editorHandles.current.get(id);
      if (handle?.hasDrafts()) {
        const decision = await confirm(
          msg("Fermer le dossier ?"),
          msg("Ce dossier contient des modifications non enregistrées."),
          msg("Tout enregistrer"),
          msg("Abandonner"),
        );
        if (!decision) return;
        if (decision === true) {
          await handle.saveDrafts();
          if (handle.hasDrafts()) return;
        }
      }
      const open = await desktop.closeWorkspace(id);
      const closing = workspaces.find((folder) => folder.id === id);
      delete openTabs.current[id];
      if (closing) delete editorSession.current.tabs[closing.path];
      setDirtyRoots((old) => new Set([...old].filter((root) => root !== id)));
      setVisited((old) => new Set([...old].filter((root) => root !== id)));
      rememberContext();
      setWorkspaces(open);
      if (id === workspace?.id) {
        const next = open[open.length - 1] ?? null;
        setWorkspace(next);
        rememberActive(next);
        setLocal(null);
        if (open.length === 0) setPage("home");
      }
    } catch (e) {
      setMessage(errorMessage(e));
    }
  };
  /** The folder now open; null or undefined when nothing was opened. */
  const openFolder = async (): Promise<Workspace | null | undefined> => {
    if (!(await canSwitch())) return undefined;
    setBusy(msg("Ouverture du dossier…"));
    try {
      const next = await desktop.chooseWorkspace();
      activate(next);
      return next;
    } catch (e) {
      setMessage(errorMessage(e));
      return undefined;
    } finally {
      setBusy("");
    }
  };
  const cloneRepo = async (name: string, existingOnly = false) => {
    if (!(await canSwitch())) return;
    setCloneError("");
    setBusy(
      existingOnly
        ? msg("Ouverture du dépôt…")
        : msg("Clonage du dépôt GitHub…"),
    );
    try {
      const next = await desktop.cloneRepository(name, existingOnly);
      activate(next);
      if (next) setClone(null);
    } catch (e) {
      if (existingOnly) setMessage(errorMessage(e));
      else setCloneError(errorMessage(e));
    } finally {
      setBusy("");
    }
  };
  const analysisBusy =
    restoring ||
    !!busy ||
    localRunning ||
    installing ||
    preparing ||
    cloudRun.busy ||
    running(cloudRun.phase) ||
    cloudRun.phase.phase === "quoted";
  const newAnalysis = async (file?: string) => {
    if (analysisBusy) return;
    const target = workspace ?? (await openFolder());
    if (!target) return;
    setLaunchError("");
    const activeFile = file ?? openTabs.current[target.id]?.active;
    setLaunch({
      workspace: target,
      file: activeFile && isLocalSource(activeFile) ? activeFile : undefined,
    });
    void refreshAnalyser();
  };
  const changeAnalyser = (path: string) => {
    setAnalyser(path);
    invalidateCoverage();
  };
  const managedInstall = async (version: string) => {
    setInstalling(true);
    try {
      const path = await desktop.installAnalyser(version);
      changeAnalyser(path);
      return path;
    } finally {
      setInstalling(false);
    }
  };
  const runAnalysis = async (
    mode: "local" | "cloud",
    path?: string,
    tools: string[] = [],
    options?: LaunchOptions,
  ) => {
    if (!launch || analysisBusy) return;
    const target = launch.workspace;
    const org = cloud.org;
    setPreparing(true);
    setLaunchError("");
    try {
      let localAnalyser = analyserInfo?.path;
      if (mode === "local" && !analyserInfo?.path) {
        const path = managedWork.current
          ? await managedWork.current
          : analyserInfo?.available
            ? await managedInstall(analyserInfo.available.version)
            : null;
        if (!path) {
          const status = await desktop.analyserStatus();
          if (!status.path)
            throw new Error(
              status.managedError || msg("CoreTrace indisponible."),
            );
          localAnalyser = status.path;
        } else {
          localAnalyser = path;
        }
      }
      if (mode === "local" && localAnalyser) {
        await prepareCoverage(localAnalyser).catch((error) => {
          throw new Error(describeToolIssue(error));
        });
      }
      await editorHandles.current.get(target.id)?.saveDrafts(path);
      setSelectedJob(null);
      setDraftRepo(null);
      setLaunch(null);
      setPage("analyses");
      if (mode === "cloud") {
        setCloudTarget({ workspace: target, scope: cloudScope });
        setCloudStartFailed(false);
        if (!(await cloudRun.start(target.id, org, tools, options?.cloud)))
          setCloudStartFailed(true);
        return;
      }
      historyRequest.current++;
      setLocalRunning(true);
      setLocalActivity({ workspace: target, path });
      setLocal(null);
      try {
        const overrides = options?.local;
        const result = overrides
          ? path
            ? await desktop.analyseLocal(target.id, path, overrides)
            : await desktop.analyseLocalFolder(target.id, overrides)
          : path
            ? await desktop.analyseLocal(target.id, path)
            : await desktop.analyseLocalFolder(target.id);
        if (activeWorkspace.current === target.id) {
          setLocal({ result, workspace: target });
        }
      } catch (e) {
        setLocalActivity({ workspace: target, path, error: errorMessage(e) });
      } finally {
        setLocalRunning(false);
      }
    } catch (e) {
      setLaunchError(errorMessage(e));
      void refreshAnalyser();
    } finally {
      setPreparing(false);
    }
  };
  const historyRequest = useRef(0);
  const showLocalRun = async (run: LocalRun) => {
    if (!workspace) return;
    const target = workspace;
    const request = ++historyRequest.current;
    const current = () =>
      activeWorkspace.current === target.id &&
      historyRequest.current === request;
    if (!localRunning) setLocalActivity(null);
    enterReport("local");
    const result = {
      runId: run.id,
      exitCode: run.exitCode,
      stdout: "",
      stderr: "",
      report: null,
      cancelled: run.cancelled,
      warnings: run.warnings,
      coverage: run.coverage,
      historical: run,
      artifactsAvailable: run.artifactsAvailable,
    };
    setLocal({ result, workspace: target });
    if (!run.reportAvailable) return;
    try {
      const report = await desktop.localHistoryReport(target.id, run.id);
      if (current())
        setLocal({
          workspace: target,
          result:
            report === null
              ? {
                  ...result,
                  historyReportError: msg(
                    "L’aperçu n’est plus conservé dans l’historique.",
                  ),
                }
              : { ...result, report },
        });
    } catch (e) {
      if (current())
        setLocal({
          workspace: target,
          result: { ...result, historyReportError: errorMessage(e) },
        });
    }
  };
  const chooseLocalAnalyser = async () => {
    try {
      const path = await desktop.chooseAnalyser();
      if (path) changeAnalyser(path);
      await refreshAnalyser();
    } catch (e) {
      setLaunchError(errorMessage(e));
    }
  };
  const openEditorPath = (
    id: string,
    path: string,
    line?: number,
    verified?: Document,
  ) => {
    const handle = editorHandles.current.get(id);
    if (handle)
      return verified
        ? handle.open(path, line, verified)
        : handle.open(path, line);
    return new Promise<void>((resolve, reject) => {
      pendingOpen.current
        .get(id)
        ?.reject(
          new Error(msg("Une autre ouverture de fichier a été demandée.")),
        );
      pendingOpen.current.set(id, { path, line, verified, resolve, reject });
      setVisited((old) => (old.has(id) ? old : new Set([...old, id])));
    });
  };
  const reportScroll = useRef(0);
  const mainContent = useRef<HTMLElement>(null);
  const [reportEntry, setReportEntry] = useState<{ kind: "cloud" | "local" }>();
  const [findingReturn, setFindingReturn] = useState<{
    report: string;
    line: number;
  } | null>(null);
  const [restoreFindingFocus, setRestoreFindingFocus] = useState(0);
  const findingReturnSerial = useRef(0);
  const enterReport = (kind: "cloud" | "local") => {
    setFindingReturn(null);
    setRestoreFindingFocus(0);
    setReportEntry({ kind });
  };
  useLayoutEffect(() => {
    if (page !== "analyses" || !reportEntry) return;
    const main = mainContent.current;
    const title = main?.querySelector<HTMLElement>(
      `[data-report-title="${reportEntry.kind}"]`,
    );
    if (!main || !title) return;
    main.scrollTop =
      reportEntry.kind === "cloud"
        ? 0
        : main.scrollTop +
          title.getBoundingClientRect().top -
          main.getBoundingClientRect().top;
    title.focus({ preventScroll: true });
    setReportEntry(undefined);
  }, [page, reportEntry]);
  const findRequest = useRef(0);
  const registerReportFolder = (target: Workspace) => {
    setWorkspaces((current) =>
      current.some((item) => item.id === target.id)
        ? current
        : [...current, target],
    );
  };
  const uploadExcerpt = async (
    target: Workspace,
    relative: string,
    document: Document,
    line: number,
    source: Extract<FindingSource, { kind: "upload" }>,
  ) => {
    const matches = await desktop
      .verifyDiagnosticFile(
        target.id,
        source.jobId,
        relative,
        document.revision,
        source.orgId,
      )
      .catch(() => false);
    return makeSourceExcerpt(
      target.name,
      relative,
      document,
      line,
      undefined,
      matches,
    );
  };
  const linkUpload = async (
    path: string,
    line: number,
    source: Extract<FindingSource, { kind: "upload" }>,
    useActive: boolean,
  ) => {
    const target = useActive ? workspace : await desktop.chooseWorkspace();
    if (!target) return null;
    registerReportFolder(target);
    const relative = workspaceRelativePath(path, target.path);
    const document = await desktop.read(target.id, relative);
    const excerpt = await uploadExcerpt(
      target,
      relative,
      document,
      line,
      source,
    );
    if (activeCloudScope.current !== cloudScope) return null;
    await desktop.rememberReportWorkspace(
      source.orgId,
      source.jobId,
      target.id,
    );
    return excerpt;
  };
  const readFindingSource = async (
    path: string,
    source: Exclude<FindingSource, { kind: "unknown" }>,
  ) => {
    if (source.kind === "upload") {
      const target = await desktop.openReportWorkspace(
        source.orgId,
        source.jobId,
      );
      if (!target)
        throw new Error(
          msg("Associez le dossier de ce projet pour afficher le code."),
        );
      registerReportFolder(target);
      const relative = workspaceRelativePath(path, target.path);
      const document = await desktop.read(target.id, relative);
      return { workspace: target, relative, document };
    }
    const from = activeWorkspace.current;
    const candidates =
      source.kind === "workspace"
        ? workspaces.filter((item) => item.path === source.workspace.path)
        : [
            ...workspaces.filter((item) => item.id === from),
            ...workspaces.filter((item) => item.id !== from),
          ];
    let error: unknown;
    for (const candidate of candidates) {
      try {
        const relative = workspaceRelativePath(path, candidate.path);
        const document =
          source.kind === "revision"
            ? await desktop.verifyFindingSource(
                candidate.id,
                relative,
                source.repository,
                source.host,
                source.commit,
              )
            : await desktop.read(candidate.id, relative);
        return { workspace: candidate, relative, document };
      } catch (e) {
        error = e;
      }
    }
    if (error && candidates.length === 1) throw error;
    throw new Error(
      source.kind === "revision"
        ? msg(
            "Ouvrez {0} au commit {1} pour afficher ce résultat.",
            source.repository,
            source.commit,
          )
        : msg(
            "Ouvrez le dossier {0} pour afficher ce résultat.",
            source.workspace.path,
          ),
    );
  };
  const previewFinding = async (
    path: string,
    line: number,
    source: FindingSource,
  ): Promise<SourceExcerpt> => {
    if (source.kind === "unknown") {
      throw new Error(
        msg(
          "Le rapport ne permet pas de vérifier le projet ou la révision de ce fichier.",
        ),
      );
    }
    const { workspace, relative, document } = await readFindingSource(
      path,
      source,
    );
    if (source.kind === "upload")
      return uploadExcerpt(workspace, relative, document, line, source);
    const matchesAnalysis =
      source.kind === "workspace" && source.historical
        ? !!source.runId &&
          (await desktop
            .verifyDiagnosticFile(
              workspace.id,
              source.runId,
              relative,
              document.revision,
            )
            .catch(() => false))
        : undefined;
    return makeSourceExcerpt(
      workspace.name,
      relative,
      document,
      line,
      source.kind === "revision" ? source.commit : undefined,
      matchesAnalysis,
    );
  };
  const openFinding = async (
    path: string,
    line: number,
    source: FindingSource,
  ) => {
    const request = ++findRequest.current;
    const from = activeWorkspace.current;
    try {
      if (source.kind === "unknown") {
        if (!workspace)
          throw new Error(
            msg(
              "Ouvrez un dossier pour comparer ce résultat avec les fichiers locaux.",
            ),
          );
        if (
          !(await confirm(
            msg("Comparer avec le dossier ouvert ?"),
            msg(
              "Cette analyse ne permet pas de vérifier le dossier ou la révision du fichier. Ouvrir la copie dans {0} ?",
              workspace.name,
            ),
            msg("Ouvrir la copie locale"),
          ))
        )
          return;
        source = { kind: "workspace", workspace };
      } else if (source.kind === "workspace" && source.historical) {
        if (
          !(await confirm(
            msg("Ouvrir la copie locale ?"),
            msg(
              "Le rapport provient de {0}. L’historique ne conserve pas l’état du fichier au moment de l’analyse.",
              source.workspace.name,
            ),
            msg("Ouvrir la copie locale"),
          ))
        )
          return;
      }
      const {
        workspace: target,
        relative,
        document,
      } = await readFindingSource(path, source);
      const verified = source.kind === "revision" ? document : undefined;
      if (request !== findRequest.current || activeWorkspace.current !== from)
        return;
      if (from && from !== target.id && !(await canSwitch())) return;
      if (request !== findRequest.current || activeWorkspace.current !== from)
        return;
      if (
        source.kind === "revision" &&
        editorHandles.current.get(target.id)?.hasDrafts(relative)
      ) {
        throw new Error(
          msg(
            "Enregistrez ou fermez vos brouillons avant d’ouvrir le fichier à la révision analysée.",
          ),
        );
      }
      reportScroll.current = mainContent.current?.scrollTop ?? 0;
      await openEditorPath(target.id, relative, line, verified);
      if (request !== findRequest.current || activeWorkspace.current !== from)
        return;
      setWorkspace(target);
      rememberActive(target);
      setFindingReturn({
        report:
          selectedJob?.source?.repo_full_name ??
          selectedJob?.label ??
          (localReport?.workspace.name
            ? msg("Analyse locale · {0}", localReport.workspace.name)
            : msg("Rapport d’analyse")),
        line,
      });
      setPage("workspace");
    } catch (e) {
      if (request === findRequest.current) {
        setMessage(errorMessage(e));
      }
    }
  };
  const restoreReportPosition = () => {
    if (mainContent.current)
      mainContent.current.scrollTop = reportScroll.current;
  };
  const returnToReport = () => {
    setFindingReturn(null);
    setRestoreFindingFocus(++findingReturnSerial.current);
    setPage("analyses");
    requestAnimationFrame(restoreReportPosition);
  };
  const selectJob = (job: Job | null) => {
    if (activeCloudScope.current !== cloudScope) return;
    if (job) enterReport("cloud");
    setSelectedJob(job);
    setPage("analyses");
  };
  const openCloudResult = async (job: string) => {
    try {
      selectJob(await desktop.readCloud<Job>("job", cloud.org, job));
      setFinishedJob("");
    } catch (e) {
      setMessage(errorMessage(e));
    }
  };
  const analyseRepo = (repo: Repository) => {
    setDraftRepo(repo);
    setSelectedJob(null);
    setPage("analyses");
  };
  const sidebarToggleLabel = collapsed
    ? msg("Déployer le menu")
    : msg("Réduire le menu");
  const analysisOverview = page === "analyses" && !selectedJob;
  const localRunOnCard = analysisOverview && !!localActivity;
  const cloudRunOnCard =
    analysisOverview && !!visibleCloudTarget && !!cloud.org;
  const localRunInFooter = localRunning && !localRunOnCard;
  const cloudRunInFooter = running(cloudRun.phase) && !cloudRunOnCard;
  const showQuoteToast = !!quote && !cloudRunOnCard;
  const showFinishedToast =
    !!finishedJob && !!visibleCloudTarget && !analysisOverview;
  const localRunAnnouncement = localRunning
    ? describeLocalRun(localProgress)
    : "";
  const cloudRunAnnouncement = announceCloudRun(
    cloudRun.phase,
    cloudRunOnCard,
    showFinishedToast,
  );
  return (
    <div className={`app-shell ${collapsed ? "sidebar-collapsed" : ""}`}>
      <aside className="sidebar">
        <div className="brand">
          <span>
            CoreTrace<span className="brand-caption">DESKTOP</span>
          </span>
          <button
            className="icon collapse-button"
            onClick={() => setCollapsed((previous) => !previous)}
            aria-expanded={!collapsed}
            aria-label={sidebarToggleLabel}
            title={sidebarToggleLabel}
          >
            {collapsed ? (
              <PanelLeftOpen size={18} />
            ) : (
              <PanelLeftClose size={18} />
            )}
          </button>
        </div>
        <button
          className="new-analysis"
          aria-label={msg("Nouvelle analyse")}
          disabled={analysisBusy}
          onClick={() => void newAnalysis()}
        >
          <Plus size={17} />
          <span>{msg("Nouvelle analyse")}</span>
        </button>
        <div className="nav-label">{msg("ESPACE DE TRAVAIL")}</div>
        <nav aria-label={msg("Navigation principale")}>
          {navigation.map(({ id, icon: Icon }) => (
            <button
              key={id}
              title={msg(pages[id])}
              className={page === id ? "active" : ""}
              aria-current={page === id ? "page" : undefined}
              onClick={() => setPage(id)}
            >
              <Icon size={18} />
              <span>{msg(pages[id])}</span>
              {id === "analyses" && cloud.jobs.length > 0 && (
                <span className="nav-count">{cloud.jobs.length}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="nav-label">{msg("COMPTE")}</div>
        <nav aria-label={msg("Compte")}>
          <button
            title={msg("Paramètres")}
            className={page === "settings" ? "active" : ""}
            onClick={() => setPage("settings")}
          >
            <Settings2 size={18} />
            <span>{msg("Paramètres")}</span>
          </button>
        </nav>
        <div className="sidebar-bottom">
          {/* The organisation already has a picker in the header and the
              account its own button below; repeating the slug here said
              nothing the reader could act on. */}
          <button
            className="profile"
            aria-label={
              cloud.me ? msg("Compte CoreTrace") : msg("Se connecter")
            }
            onClick={() => (cloud.me ? setPage("settings") : setLogin(true))}
          >
            <span className="avatar">
              {/* The platform names API keys only, so a signed-in human has no
                  principal name; the e-mail is the identity to show. */}
              {(cloud.me?.principal.name ?? cloud.me?.email)
                ?.slice(0, 2)
                .toUpperCase() || "CT"}
            </span>
            <span>
              <strong>
                {cloud.me
                  ? (cloud.me.principal.name ??
                    cloud.me.email ??
                    msg("Compte connecté"))
                  : msg("Se connecter")}
              </strong>
              <small>
                {cloud.me
                  ? cloud.org || msg("Aucune organisation")
                  : msg("Accéder à CoreTrace Cloud")}
              </small>
            </span>
          </button>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumbs">
            {page === "workspace" && workspace && (
              <>
                <label className="active-project">
                  <FolderOpen size={15} aria-hidden="true" />
                  <span>{msg("Projet actif")}</span>
                  <select
                    aria-label={msg("Dossier actif")}
                    className="folder-picker"
                    title={displayPath(workspace.path)}
                    value={workspace.id}
                    onChange={(e) => void switchTo(e.target.value)}
                  >
                    {workspaces.map((w) => (
                      <option key={w.id} value={w.id}>
                        {workspaceLabel(w, workspaces)}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  className="text-button"
                  title={msg(
                    "Ouvrir un autre dossier dans cet espace de travail",
                  )}
                  onClick={() => void openFolder()}
                >
                  <FolderPlus size={15} />
                </button>
                <button
                  className="text-button"
                  title={msg("Fermer {0}", workspace.name)}
                  onClick={() => void closeFolder(workspace.id)}
                >
                  <X size={15} />
                </button>
              </>
            )}
          </div>
          <div className="inline">
            {cloud.me && (
              <label className="org-picker">
                <Building2 size={14} />
                <select
                  aria-label={msg("Organisation active")}
                  disabled={
                    cloudRun.busy ||
                    running(cloudRun.phase) ||
                    cloudRun.phase.phase === "quoted"
                  }
                  value={cloud.org}
                  onChange={(e) => {
                    setSelectedJob(null);
                    setDraftRepo(null);
                    cloud.setOrg(e.target.value);
                  }}
                >
                  {cloud.me.orgs.map((org) => (
                    <option key={org.id} value={org.slug}>
                      {org.slug}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              className="icon"
              disabled={cloud.loading}
              onClick={() => void cloud.refresh()}
              aria-label={msg("Actualiser les données")}
            >
              <RefreshCw size={16} className={cloud.loading ? "spin" : ""} />
            </button>
            <button
              className="text-button web-link"
              onClick={() =>
                void desktop
                  .openAccount("dashboard")
                  .catch((e) => setMessage(errorMessage(e)))
              }
            >
              {msg("Ouvrir sur le web ")}
              <ArrowUpRight size={14} />
            </button>
          </div>
        </header>
        <DesktopUpdate
          blocked={
            localRunning ||
            preparing ||
            installing ||
            !!busy ||
            restoring ||
            endingSession
          }
          restart={(version) =>
            prepareExit(true, () => desktop.installUpdate(version))
          }
        />
        {!native && (
          <div className="preview-notice">
            {msg(
              "Aperçu navigateur · Ouvrez l’application desktop pour accéder aux dossiers, à GitHub et à votre compte.",
            )}
          </div>
        )}
        {cloud.error && (
          <div className="global-error" role="alert">
            {cloud.error}
            <button onClick={() => void cloud.retry()}>
              {msg("Réessayer")}
            </button>
          </div>
        )}
        <main
          ref={mainContent}
          className={
            page === "workspace"
              ? "main-content workspace-content"
              : "main-content"
          }
        >
          {page === "home" && (
            <Dashboard
              localHistory={localHistory}
              openLocalRun={(run) => {
                setSelectedJob(null);
                setPage("analyses");
                void showLocalRun(run);
              }}
              cloud={cloud}
              workspace={workspace}
              navigate={setPage}
              openFolder={() => void openFolder()}
              clone={() => openCloneDialog()}
              analyse={() => void newAnalysis()}
              login={() => setLogin(true)}
              selectJob={selectJob}
            />
          )}
          {page === "repositories" && (
            <Repositories
              cloud={cloud}
              clone={openCloneDialog}
              openCopy={(name) => void cloneRepo(name, true)}
              analyse={analyseRepo}
              notify={setMessage}
            />
          )}
          <div hidden={page !== "analyses"}>
            <Analyses
              key={cloudScope}
              cloud={cloud}
              selected={selectedJob}
              select={selectJob}
              initialRepository={draftRepo}
              initialRef=""
              clearDraft={() => {
                if (activeCloudScope.current === cloudScope) setDraftRepo(null);
              }}
              notify={setMessage}
              visible={page === "analyses"}
              restoreFocus={restoreFindingFocus}
              restorePosition={restoreReportPosition}
              previewFinding={previewFinding}
              openFinding={(path, line, source) =>
                void openFinding(path, line, source)
              }
              linkUpload={linkUpload}
              local={local}
              localWorkspace={localReport?.workspace}
              localRunning={localRunning}
              localProgress={localProgress}
              launchBusy={analysisBusy}
              activity={
                localRunning || localActivity?.workspace.id === workspace?.id
                  ? localActivity
                  : null
              }
              retryLocal={() => void newAnalysis(localActivity?.path)}
              cloudTarget={visibleCloudTarget?.name}
              cloudStartFailed={!!visibleCloudTarget && cloudStartFailed}
              retryCloudLocally={
                visibleCloudTarget && visibleCloudTarget.id === workspace?.id
                  ? () => void newAnalysis()
                  : undefined
              }
              openCloudResult={(job) => void openCloudResult(job)}
              workspaceRoot={workspace?.path}
              newAnalysis={() => void newAnalysis()}
              workspaceName={workspace?.name}
              cloudRun={cloudRun}
              localHistory={localHistory}
              workspaceId={localReport?.workspace.id ?? workspace?.id}
              reportedRuns={reportedRuns}
              markReported={(id) =>
                setReportedNow((old) => new Set([...old, id]))
              }
              login={() => setLogin(true)}
              showLocalRun={(run) => void showLocalRun(run)}
            />
          </div>
          {page === "settings" && (
            <Settings
              key={cloud.scope}
              cloud={cloud}
              analyser={analyser}
              setAnalyser={changeAnalyser}
              analyserInfo={analyserInfo}
              installing={
                installing || managedPreparing || localRunning || preparing
              }
              installAnalyser={managedInstall}
              prepareAnalyser={startManagedPreparation}
              login={() => setLogin(true)}
              notify={setMessage}
            />
          )}
          <div
            className={`workspace-host${findingReturn ? " workspace-with-return" : ""}`}
            hidden={page !== "workspace"}
          >
            {findingReturn && (
              <nav
                className="source-navigation"
                aria-label={msg("Retour au rapport")}
              >
                <button className="text-button" onClick={returnToReport}>
                  <ArrowLeft size={15} />
                  {msg(" Revenir aux résultats")}
                </button>
                <span title={findingReturn.report}>{findingReturn.report}</span>
                {findingReturn.line > 0 && (
                  <span className="source-line-label">
                    {msg("Ligne signalée ")}
                    {findingReturn.line}
                  </span>
                )}
              </nav>
            )}
            {workspaces
              .filter(
                (folder) =>
                  visited.has(folder.id) ||
                  (page === "workspace" && workspace?.id === folder.id),
              )
              .map((folder) => (
                <div
                  key={folder.id}
                  className="workspace-host"
                  hidden={folder.id !== workspace?.id}
                >
                  <Suspense
                    fallback={
                      <div className="empty">
                        {msg("Chargement de l’éditeur…")}
                      </div>
                    }
                  >
                    <WorkspaceEditor
                      ref={(handle) => {
                        if (!handle) {
                          editorHandles.current.delete(folder.id);
                          return;
                        }
                        editorHandles.current.set(folder.id, handle);
                      }}
                      onReady={() => {
                        const pending = pendingOpen.current.get(folder.id);
                        if (!pending) return;
                        pendingOpen.current.delete(folder.id);
                        void openEditorPath(
                          folder.id,
                          pending.path,
                          pending.line,
                          pending.verified,
                        ).then(pending.resolve, pending.reject);
                      }}
                      workspace={folder}
                      diagnostics={
                        workspace?.id === folder.id
                          ? editorDiagnostics
                          : undefined
                      }
                      workspaces={workspaces}
                      visible={
                        page === "workspace" && folder.id === workspace?.id
                      }
                      openIn={async (id, path) => {
                        if (await switchTo(id)) {
                          void openEditorPath(id, path).catch((e) =>
                            setMessage(errorMessage(e)),
                          );
                        }
                      }}
                      restore={openTabs.current[folder.id]}
                      tabsChanged={(paths, active) => {
                        const tabs = { paths, active };
                        openTabs.current[folder.id] = tabs;
                        editorSession.current.tabs[folder.path] = tabs;
                        rememberContext();
                      }}
                      dirtyChanged={(value) => {
                        setDirtyRoots((old) => {
                          if (old.has(folder.id) === value) return old;
                          const next = new Set(old);
                          if (value) next.add(folder.id);
                          else next.delete(folder.id);
                          return next;
                        });
                      }}
                      run={(path) => void newAnalysis(path)}
                      busy={analysisBusy}
                      notify={setMessage}
                    />
                  </Suspense>
                </div>
              ))}
            {!workspace && (
              <div className="empty centered">
                <Code2 size={45} />
                <h1>{msg("Un espace pour votre code.")}</h1>
                <p>
                  {msg(
                    "Ouvrez un dossier local ou clonez un dépôt GitHub pour commencer.",
                  )}
                </p>
                <div className="inline">
                  <button className="primary" onClick={() => void openFolder()}>
                    <FolderOpen size={16} />
                    {msg("Ouvrir un dossier")}
                  </button>
                  <button onClick={() => openCloneDialog()}>
                    <FolderGit2 size={16} />
                    {msg("Cloner depuis GitHub")}
                  </button>
                </div>
              </div>
            )}
          </div>
        </main>
        {/* Keep run controls available when their cards are out of view. */}
        <footer className="app-status">
          {/* Keep announcements mounted while the visible controls move. */}
          <span className="sr-only" role="status">
            {localRunAnnouncement}
          </span>
          <span className="sr-only" role="status">
            {cloudRunAnnouncement}
          </span>
          <span className="grow">
            {cloudRunInFooter && (
              <span className="footer-run">
                <LoaderCircle className="spin" size={13} />
                <span>{describe(cloudRun.phase)}</span>
                {cloudPhase !== "stop_requested" && (
                  <button
                    className="text-button"
                    onClick={() => void cloudRun.cancel()}
                  >
                    {msg("Annuler")}
                  </button>
                )}
              </span>
            )}
            {localRunInFooter && (
              <span className="footer-run">
                <LoaderCircle className="spin" size={13} />
                <span>{localRunAnnouncement}</span>
                <button
                  className="text-button"
                  onClick={() =>
                    void desktop
                      .cancelLocal()
                      .catch((e) => setMessage(errorMessage(e)))
                  }
                >
                  {msg("Arrêter")}
                </button>
              </span>
            )}
            {!cloudRunInFooter &&
              !localRunInFooter &&
              (busy ? (
                <>
                  <LoaderCircle className="spin" size={13} />
                  <span role="status">{busy}</span>
                </>
              ) : !cloudRunOnCard &&
                (cloudPhase === "cancelled" ||
                  cloudPhase === "rejected" ||
                  cloudPhase === "detached") ? (
                <>
                  <span>{describe(cloudRun.phase)}</span>
                  {cloudRun.phase.phase === "detached" &&
                    visibleCloudTarget && (
                      <button
                        className="text-button"
                        onClick={() => {
                          if (cloudRun.phase.phase === "detached") {
                            void openCloudResult(cloudRun.phase.job);
                          }
                        }}
                      >
                        {msg("Voir le statut")}
                      </button>
                    )}
                </>
              ) : !native ? (
                msg("Aperçu de l’interface")
              ) : null)}
          </span>
          <span>
            {workspace ? workspace.name : msg("Aucun dossier ouvert")}
          </span>
        </footer>
      </div>
      {/* A quote is a decision, not news: nothing is spent until it is taken,
          so it is offered wherever the reader happens to be. */}
      {quote && showQuoteToast && (
        <div className="toast decision">
          <QuoteDecision quote={quote} run={cloudRun} />
        </div>
      )}
      {showFinishedToast && (
        <div className="toast decision" role="status">
          <span>
            <strong>{msg("Analyse terminée")}</strong>
            <small>{msg("Ses résultats sont prêts.")}</small>
          </span>
          <button
            className="primary"
            onClick={() => void openCloudResult(finishedJob)}
          >
            {msg("Voir les résultats")}
          </button>
          <button
            className="icon"
            aria-label={msg("Fermer la notification")}
            onClick={() => setFinishedJob("")}
          >
            <X size={17} />
          </button>
        </div>
      )}
      {message && (
        <div
          className="toast"
          role="status"
          onFocus={() => setMessageFocused(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget))
              setMessageFocused(false);
          }}
          onMouseEnter={() => setHoldMessage(true)}
          onMouseLeave={() => setHoldMessage(false)}
        >
          <span>{message}</span>
          <button
            className="icon"
            aria-label={msg("Fermer le message")}
            onClick={() => setMessage("")}
          >
            <X size={17} />
          </button>
        </div>
      )}
      {endingSession && (
        <Dialog title={msg("Fermeture de la session")} close={() => {}}>
          <p role="status">{msg("Finalisation en cours…")}</p>
        </Dialog>
      )}
      {login && (
        <Login
          close={() => setLogin(false)}
          connected={async () => {
            await cloud.reconnect();
          }}
        />
      )}
      {launch && !login && (
        <AnalysisLaunch
          launch={launch}
          chooseMode={(mode) => {
            setLaunchError("");
            setLaunch((target) => target && { ...target, mode });
          }}
          signIn={cloud.me ? undefined : () => setLogin(true)}
          analyserInfo={analyserInfo}
          analyserError={analyserError}
          installing={installing || managedPreparing}
          preparing={preparing}
          dirty={dirty}
          fileDirty={
            !!(
              launch.file &&
              editorHandles.current
                .get(launch.workspace.id)
                ?.hasDrafts(launch.file)
            )
          }
          org={cloud.me ? cloud.org : undefined}
          cloudTools={cloud.me ? cloud.tools : []}
          cloudPlans={cloud.plans}
          cloudScope={cloud.scope}
          cloudEntitlements={
            cloud.plans?.find((plan) => plan.name === cloud.limits?.plan)
              ?.entitlements
          }
          launchError={launchError}
          runAnalysis={runAnalysis}
          refreshAnalyser={refreshAnalyser}
          chooseLocalAnalyser={chooseLocalAnalyser}
          cancelInstall={() =>
            void desktop
              .cancelAnalyserInstall()
              .catch((e) => setLaunchError(errorMessage(e)))
          }
          close={() => {
            if (!preparing) setLaunch(null);
          }}
          chooseFolder={() => {
            setLaunch(null);
            void openFolder().then((target) => {
              if (target) {
                setLaunchError("");
                setLaunch({ workspace: target });
              }
            });
          }}
        />
      )}
      {clone !== null && (
        <Dialog
          title={msg("Cloner un dépôt GitHub")}
          close={() => {
            if (!busy) setClone(null);
          }}
        >
          <p>
            {msg("Choisissez un dépôt connecté ou saisissez")}{" "}
            <code>{msg("propriétaire/dépôt")}</code>
            {msg(
              ". CoreTrace le clone et le range avec les autres ; le dossier est indiqué dans les paramètres.",
            )}
          </p>
          <label>
            {msg("Dépôt GitHub")}
            <input
              autoFocus
              list="connected-repositories"
              value={clone}
              placeholder="CoreTrace/coretrace-gui"
              disabled={!!busy}
              onChange={(e) => setClone(e.target.value)}
            />
            {/* The field looked like a search that did nothing. The repositories
                already connected are the ones most likely wanted, so it suggests
                them while still accepting any owner/repository. */}
            <datalist id="connected-repositories">
              {cloud.repositories.map((r) => (
                <option key={r.id} value={r.full_name} />
              ))}
            </datalist>
          </label>
          {cloneError && (
            <p role="alert" className="error">
              {cloneError}
            </p>
          )}
          {busy ? (
            <p className="operation">
              <LoaderCircle className="spin" size={16} />
              {busy}
            </p>
          ) : (
            <p className="muted small">
              {msg(
                "Les dépôts privés utilisent votre connexion Git locale. Si nécessaire, connectez Git Credential Manager ou exécutez gh auth setup-git.",
              )}
            </p>
          )}
          <footer>
            <button
              onClick={() =>
                busy
                  ? void desktop
                      .cancelClone()
                      .catch((e) => setCloneError(errorMessage(e)))
                  : setClone(null)
              }
            >
              {msg("Annuler")}
            </button>
            <button
              className="primary"
              disabled={!clone.trim() || !!busy}
              onClick={() => void cloneRepo(clone)}
            >
              {busy ? msg("Clonage…") : msg("Cloner")}
            </button>
          </footer>
        </Dialog>
      )}
    </div>
  );
}
