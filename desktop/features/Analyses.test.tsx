import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { Analyses, Findings } from "./Analyses";
import { ConfirmProvider } from "../components/Dialog";
import { desktop } from "../bridge";
import type { CloudModel } from "../useCloud";
import type { CloudRunModel } from "../useCloudRun";
import type { Job, LocalResult, LocalRun } from "../types";
vi.mock("../bridge", () => ({
  desktop: {
    analyseCloud: vi.fn(),
    readCloud: vi.fn(),
    startCloudRun: vi.fn(),
    cloudRunStatus: vi.fn().mockResolvedValue({ phase: "idle" }),
  },
  errorMessage: (e: unknown) => String(e),
  // CloudRun only polls the platform when it is running natively.
  native: false,
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});
const repo = {
  id: "repo",
  installation: "installation",
  full_name: "CoreTrace/project",
  default_branch: "main",
  enabled: true,
  external_repo_id: "1",
  summary_comments: false,
};
/** A cloud run with nothing happening, which is most of the time. */
const idleRun = {
  phase: { phase: "idle" },
  seconds: 0,
  busy: false,
  start: vi.fn(),
  approve: vi.fn(),
  cancel: vi.fn(),
} as unknown as CloudRunModel;
const cloud = {
  org: "alpha",
  me: { principal: { kind: "user" } },
  repositories: [repo],
  jobs: [],
  refresh: vi.fn(),
} as unknown as CloudModel;
function form(
  local: LocalResult | null = null,
  model = cloud,
  overrides: Partial<React.ComponentProps<typeof Analyses>> = {},
) {
  const select = vi.fn();
  const notify = vi.fn();
  render(
    <ConfirmProvider>
      <Analyses
        cloud={model}
        selected={null}
        select={select}
        initialRepository={repo}
        initialRef=""
        clearDraft={vi.fn()}
        notify={notify}
        openFinding={vi.fn()}
        local={local}
        localRunning={false}
        openWorkspace={vi.fn()}
        newAnalysis={vi.fn()}
        cloudRun={idleRun}
        localHistory={[]}
        showLocalRun={vi.fn()}
        reportedRuns={new Set<string>()}
        markReported={vi.fn()}
        login={vi.fn()}
        {...overrides}
      />
    </ConfirmProvider>,
  );
  return { select, notify };
}
it("uses the historical report's workspace while a different workspace is running", async () => {
  const workspace = { id: "history", name: "history", path: "/work/history" };
  const previewFinding = vi.fn().mockResolvedValue(null);
  form(
    {
      runId: "past",
      exitCode: 0,
      cancelled: false,
      stdout: "",
      stderr: "",
      report: JSON.stringify({
        findings: [
          {
            message: "Finding from history",
            location: { path: "main.c", line: 5 },
          },
        ],
      }),
      historical: {
        id: "past",
        startedAt: 0,
        label: workspace.name,
        files: 1,
        exitCode: 0,
        cancelled: false,
        warnings: [],
        reportAvailable: true,
        reported: false,
      },
    },
    cloud,
    {
      localWorkspace: workspace,
      localRunning: true,
      activity: {
        workspace: { id: "active", name: "active", path: "/work/active" },
      },
      previewFinding,
    },
  );
  expect(
    screen.getByRole("heading", {
      name: "Analyse sur cette machine · active",
    }),
  ).toBeDefined();
  await userEvent.click(
    await screen.findByRole("button", { name: "main.c:5" }),
  );
  expect(previewFinding).toHaveBeenCalledWith("main.c", 5, {
    kind: "workspace",
    workspace,
    historical: true,
    runId: "past",
  });
});
it("shows incomplete execution even when ctrace exits successfully", () => {
  form({
    runId: "run-1",
    exitCode: 0,
    stdout: "Failed to create process",
    stderr: "",
    report: null,
    cancelled: false,
    warnings: ["Outil indisponible"],
  });
  expect(screen.getByText("Rapport indisponible")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toContain("Outil indisponible");
  expect(
    screen.getByText("Sortie de ctrace").parentElement?.hasAttribute("open"),
  ).toBe(true);
});
it("does not submit a paid cloud run when confirmation is dismissed", async () => {
  form();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Lancer l’analyse" }));
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain("CoreTrace/project · main");
  await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
  expect(desktop.analyseCloud).not.toHaveBeenCalled();
});
it("reuses the idempotency key on retry after an uncertain network failure", async () => {
  vi.mocked(desktop.analyseCloud).mockRejectedValue(
    new Error("Network interrupted"),
  );
  const { notify } = form();
  const user = userEvent.setup();
  for (let count = 1; count <= 2; count++) {
    await user.click(screen.getByRole("button", { name: "Lancer l’analyse" }));
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Lancer l’analyse",
      }),
    );
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(count));
  }
  const calls = vi.mocked(desktop.analyseCloud).mock.calls;
  expect(calls[0].slice(0, 5)).toEqual([
    "alpha",
    "installation",
    "repo",
    "main",
    false,
  ]);
  expect(calls[0][5]).toBe(calls[1][5]);
});
it("renders report messages as text and sends a location to the editor", async () => {
  const open = vi.fn();
  render(
    <Findings
      findings={[
        {
          rule: "bounds",
          level: "error",
          path: "src/main.c",
          line: 14,
          message: "<img src=x onerror=alert(1)>",
        },
      ]}
      open={open}
    />,
  );
  expect(document.querySelector("img")).toBeNull();
  expect(screen.queryByRole("navigation")).toBeNull();
  // The whole row is the target now; its name carries the location first.
  await userEvent.click(
    screen.getByRole("button", { name: /src\/main\.c:14/ }),
  );
  expect(open).toHaveBeenCalledWith("src/main.c", 14);
});

it("opens the analysis that already covers the commit", async () => {
  // The platform answers 409 naming the job that already exists. Reporting only
  // "Conflict (HTTP 409)" threw that away and left the reader with nowhere to go.
  const existing = {
    id: "job-9",
    status: "succeeded",
    created_at: "2026-01-01T00:00:00Z",
    runs: [],
  };
  vi.mocked(desktop.analyseCloud).mockResolvedValue({
    existing_job: "job-9",
  } as never);
  vi.mocked(desktop.readCloud).mockResolvedValue(existing as never);
  const { select, notify } = form();

  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Lancer l’analyse" }));
  await user.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Lancer l’analyse",
    }),
  );

  await waitFor(() => expect(select).toHaveBeenCalledWith(existing));
  expect(notify).toHaveBeenCalledWith(
    expect.stringContaining("déjà été analysé"),
  );
});

it("counts what the search actually shows", async () => {
  // The heading counted every finding while the list showed the filtered ones,
  // so searching left a number that described nothing on screen.
  render(
    <Findings
      open={vi.fn()}
      findings={[
        {
          rule: "r1",
          level: "error",
          path: "a.c",
          line: 1,
          message: "buffer overflow",
        },
        {
          rule: "r2",
          level: "warning",
          path: "b.c",
          line: 2,
          message: "unused variable",
        },
        { rule: "r3", level: "note", path: "c.c", line: 3, message: "style" },
      ]}
    />,
  );
  expect(screen.getByRole("heading", { name: /Résultats 3/ })).toBeDefined();
  await userEvent.type(
    screen.getByLabelText("Filtrer les résultats"),
    "overflow",
  );
  expect(screen.getByRole("heading", { name: /1 sur 3/ })).toBeDefined();
});

it("keeps a 5,000-finding report bounded while paging and searching", async () => {
  const findings = Array.from({ length: 5_000 }, (_, i) => ({
    rule: i >= 4_876 ? "late-match" : "ordinary",
    level: i < 53 ? "error" : "warning",
    path: "src/large.c",
    line: i + 1,
    message: `Diagnostic ${i + 1}`,
  })).reverse();
  const open = vi.fn();
  const { container } = render(<Findings findings={findings} open={open} />);
  const user = userEvent.setup();
  const pagination = screen.getByRole("navigation", {
    name: "Pagination des résultats",
  });
  const next = within(pagination).getByRole("button", { name: "Suivant" });
  const previous = within(pagination).getByRole("button", {
    name: "Précédent",
  });
  const expectPage = (range: string, rows = 50) => {
    expect(within(pagination).getByRole("status").textContent).toBe(range);
    expect(container.querySelectorAll("article.finding")).toHaveLength(rows);
  };

  expect(screen.getByRole("heading", { name: "Résultats 5000" })).toBeDefined();
  expect(screen.getByRole("heading", { name: "Erreurs · 53" })).toBeDefined();
  expect(screen.queryByText("Diagnostic 5000")).toBeNull();
  expect(previous.getAttribute("aria-disabled")).toBe("true");
  expectPage("1–50 sur 5000");
  next.focus();
  await user.keyboard("{Enter}");
  expect(document.activeElement).toBe(next);
  expectPage("51–100 sur 5000");
  expect(screen.getByRole("heading", { name: "Erreurs · 53" })).toBeDefined();
  expect(
    screen.getByRole("heading", { name: "Avertissements · 4947" }),
  ).toBeDefined();
  await user.click(next);
  expectPage("101–150 sur 5000");
  await user.click(previous);
  expectPage("51–100 sur 5000");

  await user.type(screen.getByLabelText("Filtrer les résultats"), "late-match");
  expect(
    screen.getByRole("heading", { name: "Résultats 124 sur 5000" }),
  ).toBeDefined();
  expectPage("1–50 sur 124");
  await user.click(screen.getByRole("button", { name: /src\/large\.c:5000/ }));
  expect(open).toHaveBeenCalledWith("src/large.c", 5000);
  await user.click(next);
  await user.click(next);
  expectPage("101–124 sur 124", 24);
  expect(next.getAttribute("aria-disabled")).toBe("true");
  await user.keyboard("{Enter}");
  expectPage("101–124 sur 124", 24);
  await user.click(screen.getByRole("button", { name: "Effacer le filtre" }));
  expectPage("1–50 sur 5000");
});

it("marks a level with its letter, not its name", () => {
  render(
    <Findings
      open={vi.fn()}
      findings={[
        { rule: "r", level: "error", path: "a.c", line: 1, message: "m" },
      ]}
    />,
  );
  const mark = screen.getByLabelText("Erreur");
  expect(mark.textContent).toBe("E");
});

it("shows a fast report while a slow one is pending and retries only the failed tool", async () => {
  // The listing carries no runs, so a job picked from the history arrives with
  // an empty run list and the detail follows a moment later. Fetching reports
  // only on the first render left every past analysis reading "Résultats 0".
  const listed = {
    id: "job-1",
    status: "completed",
    conclusion: "findings",
    created_at: "2026-09-01T10:00:00Z",
    runs: [],
  };
  const detailed = {
    ...listed,
    runs: [
      { id: "run-1", tool: "ctrace", execution_status: "finished" },
      { id: "run-2", tool: "cppcheck", execution_status: "finished" },
    ],
  };
  vi.mocked(desktop.readCloud).mockResolvedValue(detailed as never);
  let finishSlow!: (value: { kind: "unavailable"; reason: string }) => void;
  const slow = new Promise((resolve) => {
    finishSlow = resolve;
  });
  let finishFast!: (value: { kind: "available"; text: string }) => void;
  const fast = new Promise((resolve) => {
    finishFast = resolve;
  });
  const result = {
    kind: "available" as const,
    text: JSON.stringify({
      findings: [
        {
          rule_id: "uninitvar",
          level: "warning",
          message: "Uninitialized variable: name",
          location: { path: "src/main.c", line: 11 },
        },
      ],
    }),
  };
  const report = vi
    .fn()
    .mockReturnValueOnce(fast)
    .mockReturnValueOnce(slow)
    .mockResolvedValueOnce({ kind: "available", text: '{"runs":[]}' });
  (desktop as unknown as { report: unknown }).report = report;

  render(
    <ConfirmProvider>
      <Analyses
        cloud={cloud}
        selected={listed as never}
        select={vi.fn()}
        initialRepository={repo}
        initialRef=""
        clearDraft={vi.fn()}
        notify={vi.fn()}
        openFinding={vi.fn()}
        local={null}
        localRunning={false}
        openWorkspace={vi.fn()}
        newAnalysis={vi.fn()}
        cloudRun={idleRun}
        localHistory={[]}
        showLocalRun={vi.fn()}
        reportedRuns={new Set<string>()}
        markReported={vi.fn()}
        login={vi.fn()}
      />
    </ConfirmProvider>,
  );

  await waitFor(() =>
    expect(report).toHaveBeenCalledWith("alpha", "job-1", "run-1"),
  );
  expect(
    await screen.findByText(/Chargement des résultats des outils/),
  ).toBeDefined();
  expect(document.querySelectorAll(".finding.placeholder")).toHaveLength(3);
  finishFast(result);
  await screen.findByText("Uninitialized variable: name");
  expect(
    screen.getByText(/1 \/ 2 rapports d’outils valides .*En attente/),
  ).toBeDefined();
  expect(document.querySelectorAll(".finding.placeholder")).toHaveLength(0);
  finishSlow({ kind: "unavailable", reason: "Rapport introuvable" });
  await userEvent.click(
    await screen.findByRole("button", { name: "Réessayer cppcheck" }),
  );
  await screen.findByText("2 / 2 rapports d’outils valides");
  expect(report.mock.calls.map((call) => call[2])).toEqual([
    "run-1",
    "run-2",
    "run-2",
  ]);
});

it("the one button starts whatever analysis the application decides", async () => {
  const newAnalysis = vi.fn();
  render(
    <ConfirmProvider>
      <Analyses
        cloud={cloud}
        selected={null}
        select={vi.fn()}
        initialRepository={null}
        initialRef=""
        clearDraft={vi.fn()}
        notify={vi.fn()}
        openFinding={vi.fn()}
        local={null}
        localRunning={false}
        openWorkspace={vi.fn()}
        workspaceRoot="/work"
        newAnalysis={newAnalysis}
        cloudRun={idleRun}
        localHistory={[]}
        showLocalRun={vi.fn()}
        reportedRuns={new Set<string>()}
        markReported={vi.fn()}
        login={vi.fn()}
      />
    </ConfirmProvider>,
  );
  await userEvent.click(
    screen.getByRole("button", { name: /Nouvelle analyse/ }),
  );
  expect(newAnalysis).toHaveBeenCalledTimes(1);
});

it("keeps locationless messages selectable and preserves filters when a report is remounted", async () => {
  const view = { search: "", severity: "", tool: "", page: 0, selected: "" };
  const findings = [
    {
      rule: "r",
      level: "warning",
      path: "",
      line: 1,
      tool: "stack",
      message: "No location",
    },
    {
      id: "original-tool/0",
      rule: "s",
      level: "error",
      path: "main.c",
      line: 14,
      tool: "ctrace",
      message: "Has location",
    },
  ];
  const open = vi.fn();
  const user = userEvent.setup();
  const first = render(
    <Findings findings={findings} open={open} view={view} />,
  );
  expect(screen.getByText("No location").closest("button")).toBeNull();
  await user.selectOptions(
    screen.getByLabelText("Filtrer par sévérité"),
    "error",
  );
  await user.selectOptions(
    screen.getByLabelText("Filtrer par outil"),
    "ctrace",
  );
  await user.click(screen.getByRole("button", { name: "main.c:14" }));
  first.unmount();
  const finishedLater = Array.from({ length: 60 }, (_, i) => ({
    id: `new-tool/${i}`,
    rule: "extra",
    level: "error",
    path: "other.c",
    line: i + 1,
    tool: "ctrace",
    message: "Downloaded later",
  }));
  render(
    <Findings
      findings={[...finishedLater, ...findings]}
      open={open}
      view={view}
      restoreFocus={1}
    />,
  );
  expect(
    (screen.getByLabelText("Filtrer par sévérité") as HTMLSelectElement).value,
  ).toBe("error");
  expect(
    (screen.getByLabelText("Filtrer par outil") as HTMLSelectElement).value,
  ).toBe("ctrace");
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "main.c:14" }),
  );
});

it("reuses a report within an account and organisation and refreshes it across either boundary", async () => {
  const job = {
    id: "shared-id",
    status: "completed",
    created_at: "2026-09-01T10:00:00Z",
    runs: [{ id: "shared-run", tool: "ctrace", execution_status: "finished" }],
  } as unknown as NonNullable<
    React.ComponentProps<typeof Analyses>["selected"]
  >;
  vi.mocked(desktop.readCloud).mockResolvedValue(job as never);
  const response = (message: string) => ({
    kind: "available",
    text: JSON.stringify({ findings: [{ message }] }),
  });
  const report = vi
    .fn()
    .mockResolvedValueOnce(response("First account report"))
    .mockResolvedValueOnce(response("Second account report"))
    .mockResolvedValueOnce(response("Second organisation report"));
  (desktop as unknown as { report: unknown }).report = report;
  const panel = (userId: string, org: string, selected: typeof job | null) => (
    <ConfirmProvider>
      <Analyses
        cloud={{ ...cloud, me: { ...cloud.me!, user_id: userId }, org }}
        selected={selected}
        select={vi.fn()}
        initialRepository={null}
        initialRef=""
        clearDraft={vi.fn()}
        notify={vi.fn()}
        openFinding={vi.fn()}
        local={null}
        localRunning={false}
        openWorkspace={vi.fn()}
        newAnalysis={vi.fn()}
        cloudRun={idleRun}
        localHistory={[]}
        showLocalRun={vi.fn()}
        reportedRuns={new Set()}
        markReported={vi.fn()}
        login={vi.fn()}
      />
    </ConfirmProvider>
  );
  const view = render(panel("a", "org-1", job));
  await screen.findByText("First account report");
  view.rerender(panel("a", "org-1", null));
  view.rerender(panel("a", "org-1", job));
  await screen.findByText("First account report");
  expect(report).toHaveBeenCalledTimes(1);

  view.rerender(panel("b", "org-1", job));
  await screen.findByText("Second account report");
  expect(screen.queryByText("First account report")).toBeNull();
  view.rerender(panel("b", "org-2", job));
  await screen.findByText("Second organisation report");
  expect(screen.queryByText("Second account report")).toBeNull();
  expect(report.mock.calls.map(([org]) => org)).toEqual([
    "org-1",
    "org-1",
    "org-2",
  ]);
});
it("distinguishes an omitted preview from missing raw analysis coverage", async () => {
  form({
    runId: "large-run",
    report: null,
    artifactsAvailable: true,
    cancelled: false,
    exitCode: 0,
    stdout: "",
    stderr: "",
    coverage: { valid: 20, absent: 0, unavailable: 0, unreadable: 0 },
  });
  expect(screen.getByText("Rapport dans les fichiers conservés")).toBeDefined();
  expect(
    screen.getByRole("button", { name: "Ouvrir les fichiers conservés" }),
  ).toBeDefined();
  expect(screen.queryByText(/ctrace n’a produit aucun rapport/)).toBeNull();
});

it("reveals local and organization history in independent batches of ten", async () => {
  const jobs = Array.from(
    { length: 23 },
    (_, index) =>
      ({
        id: `job-${index + 1}`,
        label: `Cloud entry ${index + 1}`,
        status: "completed",
        conclusion: "findings",
        created_at: new Date((100 - index) * 1000).toISOString(),
        runs: [],
      }) as Job,
  );
  const localHistory: LocalRun[] = Array.from({ length: 12 }, (_, index) => ({
    id: `local-${index + 1}`,
    label: `Local entry ${index + 1}`,
    startedAt: 100 - index,
    files: 1,
    exitCode: 0,
    cancelled: false,
    warnings: [],
    reportAvailable: true,
    reported: false,
  }));
  const showLocalRun = vi.fn();
  const user = userEvent.setup();
  const { select } = form(
    null,
    { ...cloud, jobs },
    {
      localHistory,
      showLocalRun,
    },
  );
  const local = () => screen.getAllByRole("button", { name: /Local entry/ });
  const organization = () =>
    screen.getAllByRole("button", { name: /Cloud entry/ });
  const more = () => screen.queryAllByRole("button", { name: "Afficher plus" });

  expect(local()).toHaveLength(10);
  expect(organization()).toHaveLength(10);
  expect(local()[0].textContent).toContain("Local entry 1");
  expect(organization()[0].textContent).toContain("Cloud entry 1");
  expect(local()[0].querySelector(".outcome-badge.success")?.textContent).toBe(
    "Terminée",
  );
  expect(
    organization()[0].querySelector(".outcome-badge.findings")?.textContent,
  ).toBe("Problèmes détectés");

  more()[0].focus();
  await user.keyboard("{Enter}");
  expect(local()).toHaveLength(12);
  expect(organization()).toHaveLength(10);
  expect(document.activeElement).toBe(local()[10]);
  await user.keyboard("{Enter}");
  expect(showLocalRun).toHaveBeenCalledWith(localHistory[10]);

  await user.click(more()[0]);
  expect(organization()).toHaveLength(20);
  expect(document.activeElement).toBe(organization()[10]);
  await user.click(more()[0]);
  expect(organization()).toHaveLength(23);
  expect(more()).toHaveLength(0);
  expect(document.activeElement).toBe(organization()[20]);
  await user.keyboard("{Enter}");
  expect(select).toHaveBeenCalledWith(jobs[20]);

  const filter = screen.getByRole("textbox", { name: "Filtrer par dépôt" });
  await user.type(filter, "Cloud entry 23");
  expect(organization()).toHaveLength(1);
  expect(organization()[0].textContent).toContain("Cloud entry 23");
  await user.clear(filter);
  expect(organization()).toHaveLength(10);
  expect(local()).toHaveLength(12);
});

it("distinguishes filtered-empty cloud history and recovers when clearing filters", async () => {
  form(null, {
    ...cloud,
    jobs: [
      {
        id: "job",
        label: "library",
        status: "completed",
        created_at: "2026-01-01",
        runs: [],
      },
    ],
    states: { jobs: { loading: false, ready: true, error: "" } },
  });
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Filtrer par dépôt"), "none");
  expect(
    screen.getByText("Aucune analyse ne correspond aux filtres."),
  ).toBeDefined();
  await user.click(screen.getByRole("button", { name: "Effacer les filtres" }));
  expect(screen.getByRole("button", { name: /library/ })).toBeDefined();
});

it("shows and centers the requested excerpt while preserving filters and offering the editor", async () => {
  const findings = [1, 2].map((line) => ({
    id: String(line),
    rule: "r",
    path: "src.c",
    line,
    level: "warning",
    message: "interesting finding",
  }));
  const preview = vi.fn(async (_path: string, line: number) => ({
    project: "project",
    path: "src.c",
    line,
    firstLine: 1,
    lines: ["first", "second"],
  }));
  const open = vi.fn();
  const user = userEvent.setup();
  render(<Findings findings={findings} open={open} preview={preview} />);
  await user.type(
    screen.getByRole("textbox", { name: "Filtrer les résultats" }),
    "interesting",
  );
  const second = screen.getByRole("button", { name: "src.c:2" });
  second.focus();
  await user.keyboard("{Enter}");
  const source = await screen.findByRole("region", { name: "Source de src.c" });
  expect(
    within(source).getByLabelText("Ligne 2 signalée").parentElement
      ?.textContent,
  ).toBe("2second");
  expect(document.activeElement).toBe(second);
  expect(open).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "src.c:1" }));
  expect(screen.queryByLabelText("Ligne 2 signalée")).toBeNull();
  expect(await screen.findByLabelText("Ligne 1 signalée")).toBeDefined();
  expect(
    (
      screen.getByRole("textbox", {
        name: "Filtrer les résultats",
      }) as HTMLInputElement
    ).value,
  ).toBe("interesting");
  await user.click(
    screen.getByRole("button", { name: "Ouvrir dans l’éditeur" }),
  );
  expect(open).toHaveBeenCalledWith("src.c", 1);
});

it("explains an unavailable excerpt without leaking another finding's source", async () => {
  const preview = vi.fn().mockRejectedValue(new Error("Le commit diffère."));
  render(
    <Findings
      findings={[
        {
          rule: "r",
          message: "message",
          path: "src.c",
          line: 2,
          level: "warning",
        },
      ]}
      open={vi.fn()}
      preview={preview}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "src.c:2" }));
  expect(
    await screen.findByText(/Extrait indisponible.*Le commit/),
  ).toBeDefined();
  expect(document.querySelector("pre")).toBeNull();
});
