import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, test, vi } from "vitest";
import App from "./App";
import { ConfirmProvider } from "./components/Dialog";
import { desktop } from "./bridge";
import type { Job, Workspace } from "./types";

const workspaceA: Workspace = { id: "w1", name: "alpha", path: "/work/alpha" };
const workspaceB: Workspace = { id: "w2", name: "beta", path: "/work/beta" };
const cloudReport: Job = {
  id: "job-report",
  label: "Rapport cloud",
  status: "completed",
  runs: [],
  created_at: "2026-01-01T10:00:00Z",
};
let renderRealAnalyses = false;

type CloseHandler = (event: {
  preventDefault: () => void;
}) => void | Promise<void>;
let closeHandler: CloseHandler | undefined;
const destroy = vi.fn(() => Promise.resolve());
const saveDrafts = vi.fn<() => Promise<void>>();
const editorOpen = vi.fn<(path: string, line: number) => Promise<void>>();

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: (handler: CloseHandler) => {
      closeHandler = handler;
      return Promise.resolve(() => {});
    },
    destroy,
  }),
}));
// A stand-in for the real, Monaco-backed editor: only what these tests drive
// — dirtying the buffer, and asking to run a file — matters here.
vi.mock("./features/WorkspaceEditor", () => ({
  WorkspaceEditor: forwardRef(function FakeEditor(
    props: {
      dirtyChanged: (dirty: boolean) => void;
      workspace: Workspace;
      restore?: { paths: string[]; active: string };
      onReady?: () => void;
      run: (path?: string) => void;
    },
    ref: React.Ref<{ open: (path: string, line: number) => Promise<void> }>,
  ) {
    const [modified, setModified] = useState(false);
    const draft = useRef(false);
    useEffect(() => props.onReady?.(), []);
    useImperativeHandle(ref, () => ({
      open: editorOpen,
      saveDrafts: async () => {
        await saveDrafts();
        draft.current = false;
        setModified(false);
        props.dirtyChanged(false);
      },
      hasDrafts: () => draft.current,
    }));
    return (
      <>
        <button
          onClick={() => {
            draft.current = true;
            setModified(true);
            props.dirtyChanged(true);
          }}
        >
          Modifier le fichier
        </button>
        <span>
          {props.workspace.name}: {modified ? "brouillon" : "inchangé"}
        </span>
        {props.restore?.active && <span>Onglet {props.restore.active}</span>}
        <button onClick={() => props.run("main.c")}>
          Lancer l’analyse sur ce fichier
        </button>
      </>
    );
  }),
}));
vi.mock("./features/Dashboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./features/Dashboard")>()),
  Dashboard: (props: {
    openFolder: () => void;
    selectJob: (job: Job) => void;
  }) => (
    <>
      <button onClick={props.openFolder}>
        Ouvrir depuis le tableau de bord
      </button>
      <button onClick={() => props.selectJob(cloudReport)}>
        Ouvrir le rapport cloud
      </button>
    </>
  ),
}));
vi.mock("./features/Repositories", () => ({ Repositories: () => null }));
vi.mock("./features/Analyses", async (importOriginal) => {
  const { Analyses } =
    await importOriginal<typeof import("./features/Analyses")>();
  return {
    Analyses: (props: React.ComponentProps<typeof Analyses>) =>
      renderRealAnalyses ? (
        <Analyses {...props} />
      ) : (
        <button
          onClick={() =>
            props.openFinding("src/main.cpp", 21, {
              kind: "workspace",
              workspace: workspaceB,
            })
          }
        >
          Ouvrir le résultat de beta
        </button>
      ),
  };
});
vi.mock("./features/Settings", () => ({ Settings: () => null }));
vi.mock("./bridge", () => ({
  native: true,
  desktop: {
    status: vi.fn(),
    readCloud: vi.fn(),
    login: vi.fn(),
    pollLogin: vi.fn(),
    cancelLogin: vi.fn(),
    startCloudRun: vi.fn(),
    restoreSession: vi.fn(),
    checkUpdate: vi.fn(),
    downloadUpdate: vi.fn(),
    installUpdate: vi.fn(),
    cloudRunStatus: vi.fn(),
    confirmCloudRun: vi.fn(),
    cancelCloudRun: vi.fn(),
    chooseWorkspace: vi.fn(),
    closeWorkspace: vi.fn(),
    cancelLocal: vi.fn(),
    workspaceRepositoryOrigin: vi.fn(),
    workspaceDiagnosticUploads: vi.fn(),
    report: vi.fn(),
    openReportWorkspace: vi.fn(),
    rememberReportWorkspace: vi.fn(),
    verifyDiagnosticFile: vi.fn(),
    localHistory: vi.fn(),
    read: vi.fn(),
    analyserStatus: vi.fn(),
    installAnalyser: vi.fn(),
    analyseLocalFolder: vi.fn(),
    localAnalysisProgress: vi.fn(),
    prepareAnalyser: vi.fn(),
    cancelAnalyserInstall: vi.fn(),
    probeTools: vi.fn(),
  },
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
}));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});
beforeEach(() => {
  renderRealAnalyses = false;
  vi.resetAllMocks();
  localStorage.clear();
  saveDrafts.mockResolvedValue(undefined);
  vi.mocked(desktop.checkUpdate).mockResolvedValue(null);
  editorOpen.mockResolvedValue(undefined);
  vi.mocked(desktop.status).mockResolvedValue({
    signedIn: false,
    baseUrl: "https://api.coretrace.fr/v1",
  });
  // A session that cannot be restored is a first run, not a failure.
  vi.mocked(desktop.restoreSession).mockRejectedValue(new Error("no session"));
  vi.mocked(desktop.cloudRunStatus).mockResolvedValue({ phase: "idle" });
  vi.mocked(desktop.readCloud).mockImplementation(async (resource) =>
    resource === "job" ? cloudReport : [],
  );
  vi.mocked(desktop.workspaceRepositoryOrigin).mockResolvedValue(null);
  vi.mocked(desktop.workspaceDiagnosticUploads).mockResolvedValue([]);
  vi.mocked(desktop.localHistory).mockResolvedValue([]);
  vi.mocked(desktop.analyserStatus).mockResolvedValue({
    available: { version: "v0.85.0", bytes: 96_946_015 },
    path: null,
    installedVersion: null,
    received: null,
  });
  vi.mocked(desktop.probeTools).mockResolvedValue([
    { name: "cppcheck", found: true },
  ]);
  vi.mocked(desktop.cancelLogin).mockResolvedValue(undefined);
  vi.mocked(desktop.analyseLocalFolder).mockResolvedValue({
    runId: "1",
    exitCode: 0,
    report: null,
    warnings: [],
    stdout: "",
    stderr: "",
    cancelled: false,
  });
  vi.mocked(desktop.localAnalysisProgress).mockResolvedValue(null);
  vi.mocked(desktop.prepareAnalyser).mockResolvedValue(null);
  vi.mocked(desktop.cancelAnalyserInstall).mockResolvedValue(undefined);
  vi.mocked(desktop.closeWorkspace).mockResolvedValue([]);
  vi.mocked(desktop.cancelLocal).mockResolvedValue();
  closeHandler = undefined;
});
afterEach(cleanup);

async function openWorkspaceA(user: ReturnType<typeof userEvent.setup>) {
  vi.mocked(desktop.chooseWorkspace).mockResolvedValueOnce(workspaceA);
  await user.click(await screen.findByText("Ouvrir depuis le tableau de bord"));
  await screen.findByText("Modifier le fichier");
}

it("preserves dirty buffers while switching between roots and offers save all on close", async () => {
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);
  await user.click(screen.getByRole("button", { name: "Modifier le fichier" }));
  vi.mocked(desktop.chooseWorkspace).mockResolvedValueOnce(workspaceB);
  await user.click(
    screen.getByTitle("Ouvrir un autre dossier dans cet espace de travail"),
  );
  await screen.findByText("beta: inchangé");
  await user.click(screen.getByRole("button", { name: "Modifier le fichier" }));
  const selector = screen.getByRole("combobox", { name: "Dossier actif" });
  await user.selectOptions(selector, "w1");
  expect(screen.getByText("alpha: brouillon")).toBeDefined();
  await user.selectOptions(selector, "w2");
  expect(screen.getByText("beta: brouillon")).toBeDefined();
  expect(screen.queryByRole("dialog")).toBeNull();

  const close = screen.getByTitle("Fermer beta");
  await user.click(close);
  let dialog = await screen.findByRole("dialog", {
    name: "Fermer le dossier ?",
  });
  await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
  expect(desktop.closeWorkspace).not.toHaveBeenCalled();
  await user.click(close);
  dialog = await screen.findByRole("dialog", { name: "Fermer le dossier ?" });
  expect(
    within(dialog).getByRole("button", { name: "Abandonner" }),
  ).toBeDefined();
  await user.click(
    within(dialog).getByRole("button", { name: "Tout enregistrer" }),
  );
  expect(saveDrafts).toHaveBeenCalledOnce();
  await waitFor(() =>
    expect(desktop.closeWorkspace).toHaveBeenCalledWith("w2"),
  );
});

it("restores active root and tab after loading Home without mounting the editor", async () => {
  localStorage.setItem(
    "coretrace.editor-session",
    JSON.stringify({
      active: workspaceB.path,
      tabs: { [workspaceB.path]: { paths: ["main.c"], active: "main.c" } },
    }),
  );
  vi.mocked(desktop.restoreSession).mockResolvedValue({
    workspaces: [workspaceA, workspaceB],
    analyser: null,
  });
  const user = userEvent.setup();
  const { container } = render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(desktop.localHistory).toHaveBeenCalledWith("w2"));
  expect(container.textContent).not.toContain("Modifier le fichier");
  expect(container.querySelector("[hidden] .job-rows")).toBeNull();
  expect(container.querySelector("[hidden] .page-heading")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Espace de code" }));
  expect(
    (
      screen.getByRole("combobox", {
        name: "Dossier actif",
      }) as HTMLSelectElement
    ).value,
  ).toBe("w2");
  expect(await screen.findByText("Onglet main.c")).toBeDefined();
});

it("blocks a native close request while work would be lost, and closes once confirmed", async () => {
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);
  await user.click(screen.getByText("Modifier le fichier"));
  await waitFor(() => expect(closeHandler).toBeDefined());

  const event = { preventDefault: vi.fn() };
  void closeHandler!(event);
  expect(event.preventDefault).toHaveBeenCalled();
  const dialog = await screen.findByRole("dialog", {
    name: "Fermer CoreTrace ?",
  });
  await user.click(within(dialog).getByText("Quitter"));

  await waitFor(() => expect(destroy).toHaveBeenCalled());
});

it("lets the user keep editing during an update and rechecks drafts before installing", async () => {
  vi.mocked(desktop.checkUpdate).mockResolvedValue("9.0.0");
  let finishDownload!: () => void;
  vi.mocked(desktop.downloadUpdate).mockImplementation((_version, progress) => {
    progress({ received: 1024, total: 2048 });
    return new Promise((resolve) => {
      finishDownload = resolve;
    });
  });
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);
  await user.click(await screen.findByText("Télécharger la mise à jour"));
  expect(screen.getByRole("progressbar")).toBeDefined();
  await user.click(screen.getByText("Modifier le fichier"));
  await act(async () => finishDownload());
  const install = await screen.findByRole("button", {
    name: "Installer et redémarrer",
  });
  await user.click(install);
  await user.click(within(screen.getByRole("dialog")).getByText("Annuler"));
  expect(desktop.installUpdate).not.toHaveBeenCalled();
  await user.click(install);
  saveDrafts.mockRejectedValueOnce(new Error("Conflit sur disque"));
  await user.click(screen.getByText("Enregistrer et redémarrer"));
  expect(await screen.findByText("Conflit sur disque")).toBeDefined();
  expect(desktop.installUpdate).not.toHaveBeenCalled();
  await user.click(install);
  await user.click(screen.getByText("Enregistrer et redémarrer"));
  expect(desktop.installUpdate).toHaveBeenCalledWith("9.0.0");
});

it("lets a native close request through when nothing would be lost", async () => {
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(closeHandler).toBeDefined());

  const event = { preventDefault: vi.fn() };
  await closeHandler!(event);

  expect(event.preventDefault).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(destroy).not.toHaveBeenCalled();
});

it("offers to open a different folder instead of analysing, from the sidebar's confirm dialog", async () => {
  // "Nouvelle analyse" from the sidebar names no folder on screen, so it asks
  // first — and, since the reader may not have meant the open folder, offers
  // opening a different one as the other thing "new" can mean.
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);

  await user.click(screen.getByRole("button", { name: /Nouvelle analyse/ }));
  const dialog = await screen.findByRole("dialog", {
    name: "Analyser alpha ?",
  });

  vi.mocked(desktop.chooseWorkspace).mockResolvedValueOnce(workspaceB);
  await user.click(within(dialog).getByText("Ouvrir un autre dossier"));

  await waitFor(() =>
    expect(
      (
        screen.getByRole("combobox", {
          name: "Dossier actif",
        }) as HTMLSelectElement
      ).value,
    ).toBe("w2"),
  );
});

it("blocks a folder switch while an operation is already running, without asking to discard anything", async () => {
  // Starting a second operation mid-flight would race the first; the busy
  // guard has to be checked before the dirty one, or it would ask to discard
  // work instead of simply saying to wait.
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);

  vi.mocked(desktop.chooseWorkspace).mockReturnValueOnce(new Promise(() => {}));
  await user.click(
    screen.getByTitle("Ouvrir un autre dossier dans cet espace de travail"),
  );
  await user.click(
    screen.getByTitle("Ouvrir un autre dossier dans cet espace de travail"),
  );

  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    await screen.findByText(
      "Attendez la fin de l’opération en cours avant de changer de dossier.",
    ),
  ).toBeDefined();
  // openWorkspaceA already made one call; the pending one here is the only
  // other — the second click never reached the bridge at all.
  expect(desktop.chooseWorkspace).toHaveBeenCalledTimes(2);
});

it("offers a manual retry after automatic preparation leaves the analyser unavailable", async () => {
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  vi.mocked(desktop.chooseWorkspace).mockResolvedValueOnce(workspaceA);
  vi.mocked(desktop.installAnalyser).mockResolvedValueOnce(
    "/app/analyser/bin/ctrace",
  );
  await user.click(
    await screen.findByRole("button", { name: /Nouvelle analyse/ }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Analyser alpha ?",
  });
  expect(
    await within(dialog).findByText(
      /doit télécharger son analyseur officiel.*v0.85.0.*97 Mo/,
    ),
  ).toBeDefined();
  expect(desktop.installAnalyser).not.toHaveBeenCalled();
  expect(desktop.analyseLocalFolder).not.toHaveBeenCalled();
  await user.click(
    within(dialog).getByRole("button", {
      name: "Télécharger et analyser le dossier",
    }),
  );
  await waitFor(() =>
    expect(desktop.analyseLocalFolder).toHaveBeenCalledWith("w1"),
  );
  expect(desktop.installAnalyser).toHaveBeenCalledWith("v0.85.0");
});

it("starts managed preparation after restoring and shares it with the first local launch", async () => {
  let finish = () => {};
  vi.mocked(desktop.prepareAnalyser).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () => resolve("C:/managed/ctrace.exe");
    }),
  );
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(desktop.prepareAnalyser).toHaveBeenCalledOnce());
  await openWorkspaceA(user);
  await user.click(screen.getByRole("button", { name: /Nouvelle analyse/ }));
  const dialog = await screen.findByRole("dialog", {
    name: "Analyser alpha ?",
  });
  await user.click(
    within(dialog).getByRole("button", {
      name: "Analyser après la préparation",
    }),
  );
  expect(desktop.analyseLocalFolder).not.toHaveBeenCalled();
  expect(desktop.installAnalyser).not.toHaveBeenCalled();
  await act(async () => finish());
  await waitFor(() =>
    expect(desktop.analyseLocalFolder).toHaveBeenCalledWith("w1"),
  );
  expect(desktop.prepareAnalyser).toHaveBeenCalledOnce();
});

it("shows folder progress and defers update installation until local work finishes", async () => {
  renderRealAnalyses = true;
  const cloudStatus = vi.mocked(desktop.cloudRunStatus);
  cloudStatus.mockRejectedValue(new Error("Status temporarily unavailable"));
  vi.mocked(desktop.checkUpdate).mockResolvedValue("9.0.0");
  vi.mocked(desktop.downloadUpdate).mockResolvedValue(undefined);
  vi.mocked(desktop.analyserStatus).mockResolvedValue({
    available: { version: "v0.85.0", bytes: 96_946_015 },
    path: "/app/analyser/bin/ctrace",
    installedVersion: "v0.84.0",
    received: null,
  });
  let finish = () => {};
  vi.mocked(desktop.analyseLocalFolder).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = () =>
        resolve({
          runId: "run",
          exitCode: 0,
          report: null,
          stdout: "",
          stderr: "",
          cancelled: false,
        });
    }),
  );
  const progress = vi.mocked(desktop.localAnalysisProgress);
  progress.mockResolvedValue({
    discovering: true,
    counts: { discovered: 14, completed: 0, skipped: 0, failed: 0 },
  });
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);
  await user.click(screen.getByRole("button", { name: /Nouvelle analyse/ }));
  const dialog = await screen.findByRole("dialog", {
    name: "Analyser alpha ?",
  });
  await user.click(
    within(dialog).getByRole("button", { name: "Analyser le dossier" }),
  );
  await waitFor(() =>
    expect(desktop.analyseLocalFolder).toHaveBeenCalledWith("w1"),
  );
  await user.click(await screen.findByText("Télécharger la mise à jour"));
  const restart = await screen.findByRole("button", {
    name: "Installer et redémarrer",
  });
  expect((restart as HTMLButtonElement).disabled).toBe(true);
  await user.click(restart);
  expect(desktop.installUpdate).not.toHaveBeenCalled();
  expect(desktop.installAnalyser).not.toHaveBeenCalled();
  const footer = screen.getByRole("contentinfo");
  const localCard = screen
    .getByRole("heading", {
      name: "Analyse sur cette machine · alpha",
    })
    .closest("section")!;
  expect(
    await within(localCard).findByText(/Découverte des sources.*14 découverts/),
  ).toBeDefined();
  const liveLocalStatus = within(footer).getByText(
    /Découverte des sources.*14 découverts/,
  );
  expect(liveLocalStatus.getAttribute("role")).toBe("status");
  expect(
    within(localCard).getByRole("button", { name: "Arrêter" }),
  ).toBeDefined();
  expect(within(footer).queryByRole("button", { name: "Arrêter" })).toBeNull();
  progress.mockResolvedValue({
    discovering: false,
    counts: { discovered: 14, completed: 3, skipped: 1, failed: 2 },
  });
  expect(
    await within(localCard).findByText(
      /3 terminés.*1 ignorés.*2 en échec/,
      {},
      { timeout: 2500 },
    ),
  ).toBeDefined();
  expect(liveLocalStatus.textContent).toContain("3 terminés");
  cloudStatus.mockResolvedValue({ phase: "running", job: "restored-job" });
  await user.click(screen.getByRole("button", { name: "Accueil" }));
  expect(within(footer).getByRole("button", { name: "Arrêter" })).toBeDefined();
  await within(footer).findByRole("button", { name: "Annuler" });
  await user.click(
    screen.getByRole("button", { name: "Ouvrir le rapport cloud" }),
  );
  expect(within(footer).getByRole("button", { name: "Arrêter" })).toBeDefined();
  expect(within(footer).getByRole("button", { name: "Annuler" })).toBeDefined();
  await user.click(within(footer).getByRole("button", { name: "Arrêter" }));
  expect(desktop.cancelLocal).toHaveBeenCalledOnce();
  await act(async () => finish());
  expect(screen.queryByText(/14 découverts/)).toBeNull();
  expect((restart as HTMLButtonElement).disabled).toBe(false);
});

it("resets the shared scroll and focuses a cloud report opened from Home", async () => {
  renderRealAnalyses = true;
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  const main = screen.getByRole("main");
  main.scrollTop = 850;
  await user.click(
    screen.getByRole("button", { name: "Ouvrir le rapport cloud" }),
  );
  expect(main.scrollTop).toBe(0);
  expect(document.activeElement).toBe(
    screen.getByRole("heading", { name: "Rapport cloud" }),
  );
});

it("links a legacy upload to the chosen folder and resolves the source on the next launch", async () => {
  renderRealAnalyses = true;
  vi.mocked(desktop.restoreSession).mockResolvedValue({
    workspaces: [workspaceA],
    analyser: null,
  });
  vi.mocked(desktop.status).mockResolvedValue({
    signedIn: true,
    baseUrl: "https://api.coretrace.fr/v1",
  });
  vi.mocked(desktop.readCloud).mockImplementation(async (resource) => {
    if (resource === "me")
      return {
        user_id: "reader",
        principal: { kind: "user" },
        orgs: [{ id: "org", slug: "alpha-cloud" }],
      };
    return resource === "job"
      ? { ...cloudReport, runs: [{ id: "tool-run", tool: "ctrace" }] }
      : [];
  });
  vi.mocked(desktop.report).mockResolvedValue({
    kind: "available",
    text: JSON.stringify({
      findings: [
        { message: "inspect variable", location: { path: "src.c", line: 2 } },
      ],
    }),
  });
  vi.mocked(desktop.read).mockResolvedValue({
    content: "int a;\nint b;",
    revision: "sha",
  });
  vi.mocked(desktop.openReportWorkspace).mockResolvedValue(null);
  vi.mocked(desktop.verifyDiagnosticFile).mockResolvedValue(false);
  vi.mocked(desktop.rememberReportWorkspace).mockResolvedValue(undefined);
  const user = userEvent.setup();
  async function openLocation() {
    const app = render(
      <ConfirmProvider>
        <App />
      </ConfirmProvider>,
    );
    await screen.findByText("alpha-cloud", { selector: "option" });
    await user.click(
      screen.getByRole("button", { name: "Ouvrir le rapport cloud" }),
    );
    await user.click(await screen.findByRole("button", { name: "src.c:2" }));
    return app;
  }
  const first = await openLocation();
  const link = await screen.findByRole("button", {
    name: "Associer le dossier ouvert « alpha »",
  });
  expect(desktop.read).not.toHaveBeenCalled();
  vi.mocked(desktop.chooseWorkspace).mockResolvedValueOnce(null);
  await user.click(
    screen.getByRole("button", { name: "Choisir le dossier du projet" }),
  );
  expect(
    await screen.findByRole("button", { name: link.textContent! }),
  ).toBeDefined();
  await user.click(
    screen.getByRole("button", {
      name: "Associer le dossier ouvert « alpha »",
    }),
  );
  expect(await screen.findByText(/Copie locale actuelle/)).toBeDefined();
  expect(
    screen.getByLabelText("Ligne 2 signalée").parentElement?.textContent,
  ).toBe("2int b;");
  expect(desktop.rememberReportWorkspace).toHaveBeenCalledWith(
    "alpha-cloud",
    "job-report",
    "w1",
  );
  first.unmount();
  vi.mocked(desktop.restoreSession).mockResolvedValue({
    workspaces: [workspaceB],
    analyser: null,
  });
  vi.mocked(desktop.openReportWorkspace).mockResolvedValue(workspaceA);
  vi.mocked(desktop.verifyDiagnosticFile).mockResolvedValue(true);
  await openLocation();
  expect(
    await screen.findByText(/Fichier identique à la version analysée/),
  ).toBeDefined();
  expect(desktop.verifyDiagnosticFile).toHaveBeenLastCalledWith(
    "w1",
    "job-report",
    "src.c",
    "sha",
    "alpha-cloud",
  );
  await user.click(
    screen.getByRole("button", { name: "Ouvrir dans l’éditeur" }),
  );
  await waitFor(() => expect(editorOpen).toHaveBeenCalledWith("src.c", 2));
});

it("shows a cloud stop control on its card and moves it to the footer in report details", async () => {
  renderRealAnalyses = true;
  vi.mocked(desktop.status).mockResolvedValue({
    signedIn: true,
    baseUrl: "https://api.coretrace.fr/v1",
  });
  vi.mocked(desktop.readCloud).mockImplementation(async (resource) => {
    if (resource === "me") {
      return {
        principal: { kind: "user" },
        orgs: [{ id: "org", slug: "alpha-cloud" }],
      };
    }
    return resource === "job" ? cloudReport : [];
  });
  vi.mocked(desktop.startCloudRun).mockImplementation(async () => {
    vi.mocked(desktop.cloudRunStatus).mockResolvedValue({
      phase: "running",
      job: "active-job",
    });
  });
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);
  await user.click(screen.getByText("Lancer l’analyse sur ce fichier"));
  const launch = await screen.findByRole("dialog", {
    name: "Analyser alpha ?",
  });
  await user.click(
    within(launch).getByRole("radio", { name: "Dans le cloud" }),
  );
  await user.click(
    await within(launch).findByRole("button", {
      name: /calculer le devis.*alpha-cloud/,
    }),
  );
  const card = (
    await screen.findByRole("heading", {
      name: "Analyse dans le cloud · alpha",
    })
  ).closest("section")!;
  const footer = screen.getByRole("contentinfo");
  expect(
    within(card).getByText("Analyse en cours dans le cloud"),
  ).toBeDefined();
  expect(within(card).queryByRole("status")).toBeNull();
  expect(within(card).getByRole("button", { name: "Annuler" })).toBeDefined();
  expect(within(footer).queryByRole("button", { name: "Annuler" })).toBeNull();
  const liveCloudStatus = within(footer).getByText(
    "Analyse en cours dans le cloud",
  );
  expect(liveCloudStatus.getAttribute("role")).toBe("status");

  await user.click(screen.getByRole("button", { name: "Accueil" }));
  await user.click(
    screen.getByRole("button", { name: "Ouvrir le rapport cloud" }),
  );
  await user.click(within(footer).getByRole("button", { name: "Annuler" }));
  expect(desktop.cancelCloudRun).toHaveBeenCalledWith(undefined);
  expect(liveCloudStatus.isConnected).toBe(true);
});

it("keeps the launch dialog and stops the run when saving fails", async () => {
  vi.mocked(desktop.analyserStatus).mockResolvedValue({
    available: null,
    path: "/usr/local/bin/ctrace",
    installedVersion: null,
    received: null,
  });
  saveDrafts.mockRejectedValueOnce(new Error("Conflit d’enregistrement"));
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);
  await user.click(screen.getByText("Modifier le fichier"));
  await user.click(screen.getByRole("button", { name: /Nouvelle analyse/ }));
  const dialog = await screen.findByRole("dialog", {
    name: "Analyser alpha ?",
  });
  await user.click(
    await within(dialog).findByRole("button", {
      name: "Enregistrer et analyser le dossier",
    }),
  );
  expect(
    await within(dialog).findByText("Conflit d’enregistrement"),
  ).toBeDefined();
  expect(desktop.analyseLocalFolder).not.toHaveBeenCalled();
});

it("shows the reviewed quote in the global toast and dismisses its expiry notice", async () => {
  const expiry = Date.now() + 60_000;
  vi.mocked(desktop.cloudRunStatus).mockResolvedValue({
    phase: "quoted",
    org: "quote-org",
    job: "job-42",
    ctu: 0,
    deadline: new Date(expiry).toISOString(),
  });
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  expect(
    (await screen.findByText(/Cette analyse coûtera 0 CTU/)).textContent,
  ).toBeDefined();
  expect(
    screen.getByText(/Organisation : quote-org.*Valable jusqu’au/),
  ).toBeDefined();
  const liveCloudStatus = within(screen.getByRole("contentinfo")).getByText(
    "Devis disponible",
  );
  expect(liveCloudStatus.getAttribute("role")).toBe("status");
  const now = vi.spyOn(Date, "now").mockReturnValue(expiry);
  try {
    await act(() => window.dispatchEvent(new Event("focus")));
  } finally {
    now.mockRestore();
  }
  vi.mocked(desktop.cloudRunStatus).mockResolvedValue({
    phase: "expired",
    org: "quote-org",
    job: "job-42",
  });
  const expired = await screen.findByText(/Le devis pour quote-org a expiré/);
  expect(liveCloudStatus.textContent).toBe("Devis expiré");
  expect(screen.queryByText(/Cette analyse coûtera 0 CTU/)).toBeNull();
  expect(desktop.confirmCloudRun).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Fermer le message" }));
  expect(expired.isConnected).toBe(false);
});

it.each([
  [{ phase: "done", job: "restored-job" }, "Analyse terminée"],
  [{ phase: "failed", reason: "Commande refusée" }, "Échec de l’analyse"],
] as const)(
  "announces a restored $0.phase cloud phase off-card",
  async (phase, message) => {
    vi.mocked(desktop.cloudRunStatus).mockResolvedValue(phase);
    render(
      <ConfirmProvider>
        <App />
      </ConfirmProvider>,
    );
    const region = await within(screen.getByRole("contentinfo")).findByText(
      message,
    );
    expect(region.getAttribute("role")).toBe("status");
  },
);

it("can stop a cloud run from the footer while confirmation is pending", async () => {
  const status = vi.mocked(desktop.cloudRunStatus);
  status.mockResolvedValue({
    phase: "quoted",
    org: "quote-org",
    job: "job-42",
    ctu: 3,
    deadline: null,
  });
  let finishConfirmation = () => {};
  vi.mocked(desktop.confirmCloudRun).mockReturnValue(
    new Promise((resolve) => {
      finishConfirmation = resolve;
    }),
  );
  vi.mocked(desktop.cancelCloudRun).mockImplementation(async () => {
    status.mockResolvedValue({ phase: "stop_requested" });
  });
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole("button", { name: "Confirmer le devis" }),
  );
  status.mockResolvedValue({ phase: "running", job: "job-42" });
  const stop = await screen.findByRole(
    "button",
    { name: "Annuler" },
    { timeout: 2500 },
  );
  await user.click(stop);
  expect(desktop.cancelCloudRun).toHaveBeenCalledWith(undefined);
  await waitFor(() => {
    expect(
      screen
        .getAllByRole("status")
        .filter((region) => region.textContent === "Arrêt demandé…"),
    ).toHaveLength(1);
  });
  expect(screen.queryByRole("button", { name: "Annuler" })).toBeNull();
  status.mockResolvedValue({ phase: "cancelled", spent: true });
  await act(async () => finishConfirmation());
  expect(
    (
      await screen.findAllByText(
        /Les CTU réservés suivent les règles de la plateforme/,
      )
    ).find((element) => element.getAttribute("role") === "status"),
  ).toBeDefined();
});

it("opens a finding in its producing workspace and preserves the report on failure", async () => {
  vi.mocked(desktop.restoreSession).mockResolvedValue({
    analyser: null,
    workspaces: [workspaceA, workspaceB],
  });
  vi.mocked(desktop.read).mockResolvedValue({
    content: "int main() {}",
    revision: "x",
  });
  editorOpen.mockRejectedValueOnce(
    new Error("Le fichier ne peut pas être ouvert"),
  );
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "Analyses" }));
  await user.click(
    screen.getByRole("button", { name: "Ouvrir le résultat de beta" }),
  );
  await screen.findByText("Le fichier ne peut pas être ouvert");
  expect(desktop.read).toHaveBeenCalledWith(workspaceB.id, "src/main.cpp");
  expect(editorOpen).toHaveBeenCalledWith("src/main.cpp", 21);
  const main = screen.getByRole("main");
  main.scrollTop = 400;
  await user.click(
    screen.getByRole("button", { name: "Ouvrir le résultat de beta" }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Revenir aux résultats" }),
  );
  await waitFor(() => expect(main.scrollTop).toBe(400));
  expect(
    screen.getByRole("button", { name: "Ouvrir le résultat de beta" }),
  ).toBeDefined();
});

it("returns from device sign-in to the same cloud launch before sending any files", async () => {
  vi.mocked(desktop.status)
    .mockResolvedValueOnce({
      signedIn: false,
      baseUrl: "https://api.coretrace.fr/v1",
    })
    .mockResolvedValueOnce({
      signedIn: true,
      baseUrl: "https://api.coretrace.fr/v1",
    });
  vi.mocked(desktop.readCloud).mockImplementation(async (resource) =>
    resource === "me"
      ? {
          principal: { kind: "user" },
          orgs: [{ id: "org", slug: "alpha-cloud" }],
        }
      : [],
  );
  vi.mocked(desktop.login).mockResolvedValue({
    userCode: "XXXX-XXXX",
    verificationUri: "https://example.test/verify",
    interval: 1,
    expiresIn: 60,
  });
  vi.mocked(desktop.pollLogin).mockResolvedValueOnce(true);
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);
  await user.click(screen.getByText("Lancer l’analyse sur ce fichier"));
  let launch = await screen.findByRole("dialog", { name: "Analyser alpha ?" });
  expect(launch.textContent).toContain("/work/alpha");
  expect(
    within(launch).queryByRole("button", { name: "Se connecter à CoreTrace" }),
  ).toBeNull();
  within(launch).getByRole("radio", { name: "Dans le cloud" }).focus();
  await user.keyboard(" ");
  expect(
    within(launch).getByRole("radio", { name: "Dans le cloud", checked: true }),
  ).toBeDefined();
  await user.click(
    within(launch).getByRole("button", { name: "Se connecter à CoreTrace" }),
  );
  expect(screen.queryByRole("dialog", { name: "Analyser alpha ?" })).toBeNull();
  expect(
    screen.getByRole("dialog", { name: "Connexion à CoreTrace" }),
  ).toBeDefined();
  launch = await screen.findByRole(
    "dialog",
    { name: "Analyser alpha ?" },
    { timeout: 3000 },
  );
  expect(launch.textContent).not.toContain("main.c");
  const quote = within(launch).getByRole("button", {
    name: /calculer le devis.*alpha-cloud/,
  });
  const notice = document.getElementById(
    quote.getAttribute("aria-describedby")!,
  );
  expect(notice?.textContent).toContain("avant le calcul du devis");
  expect(launch.textContent).toContain("Vous confirmez les CTU");
  await user.click(
    within(launch).getByRole("radio", { name: "Sur cette machine" }),
  );
  expect(launch.textContent).toContain("main.c");
  expect(desktop.startCloudRun).not.toHaveBeenCalled();
  expect(desktop.confirmCloudRun).not.toHaveBeenCalled();
});

it("can cancel a queued local launch before a managed package is discovered", async () => {
  let cancel!: (error: Error) => void;
  vi.mocked(desktop.prepareAnalyser).mockReturnValueOnce(
    new Promise((_, reject) => {
      cancel = reject;
    }),
  );
  vi.mocked(desktop.cancelAnalyserInstall).mockImplementationOnce(async () =>
    cancel(new Error("CoreTrace setup cancelled.")),
  );
  vi.mocked(desktop.analyserStatus).mockResolvedValue({
    path: null,
    installedVersion: null,
    available: null,
    received: null,
  });
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);
  await user.click(screen.getByRole("button", { name: /Nouvelle analyse/ }));
  const launch = await screen.findByRole("dialog", {
    name: "Analyser alpha ?",
  });
  await user.click(
    within(launch).getByRole("button", {
      name: "Analyser après la préparation",
    }),
  );
  expect(within(launch).queryByRole("progressbar")).toBeNull();
  await user.click(
    within(launch).getByRole("button", { name: "Annuler le téléchargement" }),
  );
  expect(desktop.cancelAnalyserInstall).toHaveBeenCalledOnce();
  expect(await within(launch).findByText(/setup cancelled/)).toBeDefined();
  expect(desktop.analyseLocalFolder).not.toHaveBeenCalled();
  expect(
    within(launch).getByRole("button", { name: "Choisir ctrace" }),
  ).toBeDefined();
});

it("waits for automatic preparation to clean up before closing an otherwise idle desktop", async () => {
  let finish!: (error: Error) => void;
  vi.mocked(desktop.prepareAnalyser).mockReturnValueOnce(
    new Promise((_, reject) => {
      finish = reject;
    }),
  );
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(desktop.prepareAnalyser).toHaveBeenCalledOnce());
  await waitFor(() => expect(closeHandler).toBeDefined());
  const event = { preventDefault: vi.fn() };
  let closed!: void | Promise<void>;
  await act(async () => {
    closed = closeHandler!(event);
  });
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(desktop.cancelAnalyserInstall).toHaveBeenCalledOnce();
  expect(destroy).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => {
    finish(new Error("CoreTrace setup cancelled."));
    await closed;
  });
  expect(destroy).toHaveBeenCalledOnce();
});

it("uses the current managed analyser while update discovery is pending and after it fails", async () => {
  let fail!: (error: Error) => void;
  vi.mocked(desktop.prepareAnalyser).mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = reject;
    }),
  );
  const working = {
    path: "C:/managed/ctrace.exe",
    installedVersion: "v0.85.0",
    available: null,
    received: null,
  };
  vi.mocked(desktop.analyserStatus).mockResolvedValue(working);
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <App />
    </ConfirmProvider>,
  );
  await openWorkspaceA(user);
  const launchFolder = async () => {
    await user.click(screen.getByRole("button", { name: /Nouvelle analyse/ }));
    const launch = await screen.findByRole("dialog", {
      name: "Analyser alpha ?",
    });
    await user.click(
      within(launch).getByRole("button", { name: "Analyser le dossier" }),
    );
  };
  await launchFolder();
  await waitFor(() =>
    expect(desktop.analyseLocalFolder).toHaveBeenCalledOnce(),
  );
  vi.mocked(desktop.analyserStatus).mockResolvedValue({
    ...working,
    managedError: "Update verification failed.",
  });
  await act(async () => fail(new Error("Update verification failed.")));
  await launchFolder();
  await waitFor(() =>
    expect(desktop.analyseLocalFolder).toHaveBeenCalledTimes(2),
  );
  expect(desktop.installAnalyser).not.toHaveBeenCalled();
});
