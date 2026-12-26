import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { desktop, type AnalyserStatus } from "../bridge";
import type { Plan, Tool } from "../types";
import { AnalysisLaunch } from "./AnalysisLaunch";
import { at } from "../testing";

vi.mock("../bridge", () => ({
  native: true,
  desktop: {
    allFiles: vi.fn(),
    probeTools: () => Promise.resolve([]),
    localToolCapabilities: vi.fn(),
  },
  errorMessage: (e: unknown) => String(e),
}));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  localStorage.clear();
});

function tool(
  id: string,
  languages: string[],
  required_entitlement: string,
  entitled: boolean,
): Tool {
  return {
    id,
    version: "1.0.0",
    required_entitlement,
    languages,
    entitled,
    isolation: "container",
  };
}

/** The catalogue as a Community organisation sees it, entitlements and all. */
const COMMUNITY = [
  tool("ctrace", ["c", "cpp"], "ctrace", true),
  tool("python-analyzer", ["python"], "python", true),
  tool("python-analyzer-pro", ["python"], "python_plugins", false),
  tool("stack-analyzer", ["c", "cpp"], "stack", false),
  tool("symprobe", ["c", "cpp"], "symbolic", false),
  tool("typescript-analyzer", ["typescript", "javascript"], "typescript", true),
];

/** Plans cheapest first, as the platform lists them. */
const PLANS = [
  { name: "community", entitlements: ["ctrace", "python", "typescript"] },
  {
    name: "pro",
    entitlements: ["ctrace", "python", "typescript", "python_plugins", "stack"],
  },
  {
    name: "enterprise",
    entitlements: [
      "ctrace",
      "python",
      "typescript",
      "python_plugins",
      "stack",
      "symbolic",
    ],
  },
] as Plan[];

const ALPHA = { id: "w1", name: "alpha", path: "/work/alpha" };

function launch(
  cloudTools: Tool[] = COMMUNITY,
  cloudPlans: Plan[] = PLANS,
  workspace = ALPHA,
  analyserInfo: AnalyserStatus | null = null,
) {
  const runAnalysis = vi.fn(() => Promise.resolve());
  render(
    <AnalysisLaunch
      launch={{
        workspace,
        mode: analyserInfo ? "local" : "cloud",
      }}
      analyserInfo={analyserInfo}
      analyserError=""
      installing={false}
      preparing={false}
      dirty={false}
      fileDirty={false}
      org="acme"
      cloudTools={cloudTools}
      cloudPlans={cloudPlans}
      launchError=""
      runAnalysis={runAnalysis}
      refreshAnalyser={() => Promise.resolve()}
      chooseLocalAnalyser={() => Promise.resolve()}
      cancelInstall={vi.fn()}
      close={vi.fn()}
      chooseFolder={vi.fn()}
      chooseMode={vi.fn()}
    />,
  );
  return runAnalysis;
}

const box = (name: string) =>
  screen.getByRole("checkbox", { name: new RegExp(`^${name}(\\s|$)`) });
const send = () => screen.getByRole("button", { name: /Envoyer le dossier/ });
const picker = () =>
  screen.getByRole("group", { name: "Outils" }) as HTMLFieldSetElement;

it("preselects the tools for the folder's languages", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c", "README.md"],
    partial: false,
  });
  launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  expect(box("python-analyzer")).toHaveProperty("checked", false);
  expect(box("typescript-analyzer")).toHaveProperty("checked", false);
});

it("preselects the TypeScript analyser for a web project", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/app.tsx", "server.mjs"],
    partial: false,
  });
  launch();
  await waitFor(() =>
    expect(box("typescript-analyzer")).toHaveProperty("checked", true),
  );
  expect(box("ctrace")).toHaveProperty("checked", false);
});

it("shows what the plan lacks as locked, with the plan that unlocks it", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["app.py"],
    partial: false,
  });
  launch();
  await waitFor(() =>
    expect(box("python-analyzer")).toHaveProperty("checked", true),
  );
  const pro = box("python-analyzer-pro");
  expect(pro).toHaveProperty("disabled", true);
  expect(pro).toHaveProperty("checked", false);
  expect(pro.parentElement?.textContent).toContain("Inclus dans l’offre Pro");
  // The cheapest plan that has it, not every plan that does.
  expect(box("symprobe").parentElement?.textContent).toContain(
    "Inclus dans l’offre Enterprise",
  );
  expect(document.body.textContent).not.toContain("python_plugins");
});

it("says a tool is locked without naming a plan when plans are unknown", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["app.py"],
    partial: false,
  });
  launch(COMMUNITY, []);
  await waitFor(() =>
    expect(box("python-analyzer")).toHaveProperty("checked", true),
  );
  expect(box("stack-analyzer").parentElement?.textContent).toContain(
    "Non inclus dans votre offre",
  );
});

it("lets the platform choose when the reader changes nothing", async () => {
  // An untouched selection sends no tools, so the run is the one the platform
  // would have started before the reader could pick.
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  const runAnalysis = launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, []);
});

it("lets the platform choose when the reader puts the defaults back", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  const runAnalysis = launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  await userEvent.click(box("python-analyzer"));
  await userEvent.click(box("python-analyzer"));
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, []);
});

it("still runs a folder where nothing was preselected", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["README.md"],
    partial: false,
  });
  const runAnalysis = launch();
  await waitFor(() => expect(desktop.allFiles).toHaveBeenCalled());
  expect(send()).toHaveProperty("disabled", false);
  expect(screen.queryByText(/au moins un outil/)).toBeNull();
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, []);
});

it("sends exactly the tools the reader chose, in the platform's order", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  const runAnalysis = launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  await userEvent.click(box("typescript-analyzer"));
  await userEvent.click(box("python-analyzer"));
  await userEvent.click(box("ctrace"));
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, [
    "python-analyzer",
    "typescript-analyzer",
  ]);
});

it("refuses a run with no tools at all", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  await userEvent.click(box("ctrace"));
  expect(send()).toHaveProperty("disabled", true);
  expect(screen.getByText(/au moins un outil/)).toBeDefined();
});

it("refuses a run emptied by the reader where nothing was preselected", async () => {
  // No ids would hand the run back to the platform, which could start the
  // very tools the reader just unticked.
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["README.md"],
    partial: false,
  });
  launch();
  await waitFor(() => expect(picker().disabled).toBe(false));
  await userEvent.click(box("python-analyzer"));
  await userEvent.click(box("python-analyzer"));
  expect(box("python-analyzer")).toHaveProperty("checked", false);
  expect(send()).toHaveProperty("disabled", true);
  expect(screen.getByText(/au moins un outil/)).toBeDefined();
});

it("keeps the tools read-only until the folder is listed", async () => {
  let list: (files: { paths: string[]; partial: boolean }) => void = () => {};
  vi.mocked(desktop.allFiles).mockReturnValue(
    new Promise((resolve) => {
      list = resolve;
    }),
  );
  launch();
  expect(picker().disabled).toBe(true);
  expect(picker().getAttribute("aria-busy")).toBe("true");
  // A click now would become the whole choice and hide the defaults.
  await userEvent.click(box("python-analyzer"));
  expect(box("python-analyzer")).toHaveProperty("checked", false);

  list({ paths: ["src/main.c"], partial: false });
  await waitFor(() => expect(picker().disabled).toBe(false));
  expect(box("ctrace")).toHaveProperty("checked", true);
  expect(box("python-analyzer")).toHaveProperty("checked", false);
});

it("still offers every tool when the folder cannot be listed", async () => {
  vi.mocked(desktop.allFiles).mockRejectedValue(new Error("gone"));
  const runAnalysis = launch();
  await waitFor(() => expect(picker().disabled).toBe(false));
  await userEvent.click(box("ctrace"));
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, ["ctrace"]);
});

it("lets the platform choose when there is no catalogue to pick from", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  const runAnalysis = launch([]);
  expect(screen.queryByRole("checkbox")).toBeNull();
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, []);
});

it("keeps automatic mode when the catalogue for a saved choice is unavailable", async () => {
  localStorage.setItem(
    "coretrace.cloudTools:/work/alpha",
    JSON.stringify(["python-analyzer"]),
  );
  const runAnalysis = launch([]);
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, []);
});

it("keeps automatic mode when the last saved tool is locked and no defaults match", async () => {
  localStorage.setItem(
    "coretrace.cloudTools:/work/alpha",
    JSON.stringify(["stack-analyzer"]),
  );
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["README.md"],
    partial: false,
  });
  const runAnalysis = launch();
  await waitFor(() => expect(picker().disabled).toBe(false));
  expect(box("stack-analyzer")).toHaveProperty("checked", false);
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, []);
});

it("remembers the choice for the folder the next time it is analysed", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  await userEvent.click(box("python-analyzer"));
  cleanup();

  // Reopened later: a new workspace id for the same folder.
  const runAnalysis = launch(COMMUNITY, PLANS, { ...ALPHA, id: "w2" });
  await waitFor(() =>
    expect(box("python-analyzer")).toHaveProperty("checked", true),
  );
  expect(box("ctrace")).toHaveProperty("checked", true);
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, [
    "ctrace",
    "python-analyzer",
  ]);
});

it("keeps each folder's choice to that folder", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  await userEvent.click(box("python-analyzer"));
  cleanup();

  launch(COMMUNITY, PLANS, { id: "w3", name: "beta", path: "/work/beta" });
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  expect(box("python-analyzer")).toHaveProperty("checked", false);
});

it("drops a remembered tool the plan no longer includes", async () => {
  localStorage.setItem(
    "coretrace.cloudTools:/work/alpha",
    JSON.stringify(["ctrace", "stack-analyzer"]),
  );
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  const runAnalysis = launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  expect(box("stack-analyzer")).toHaveProperty("checked", false);
  // What is left is the defaults, so the platform chooses.
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, []);
});

it("forgets the choice once it is back to the defaults", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  await userEvent.click(box("python-analyzer"));
  expect(
    localStorage.getItem("coretrace.cloudTools:/work/alpha"),
  ).not.toBeNull();
  await userEvent.click(box("python-analyzer"));
  expect(localStorage.getItem("coretrace.cloudTools:/work/alpha")).toBeNull();
});

it("still works when the choice cannot be stored", async () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  const runAnalysis = launch();
  await waitFor(() => expect(box("ctrace")).toHaveProperty("checked", true));
  await userEvent.click(box("python-analyzer"));
  await userEvent.click(send());
  expect(runAnalysis).toHaveBeenCalledWith("cloud", undefined, [
    "ctrace",
    "python-analyzer",
  ]);
});

it("validates an overridden option and sends all selected tools with typed settings", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.c"],
    partial: false,
  });
  const configuration = {
    ...at(COMMUNITY, 0),
    config_schema: {
      properties: {
        depth: { type: "integer", minimum: 1, maximum: 10, default: 3 },
        smt: { type: "boolean", default: true },
      },
    },
  };
  const submit = launch([configuration, ...COMMUNITY.slice(1)]);
  const user = userEvent.setup();
  await user.click(await screen.findByText("ctrace · 1.0.0"));
  const depth = screen.getByRole("textbox", { name: "Depth" });
  await user.type(depth, "0");
  expect(send()).toHaveProperty("disabled", true);
  await user.clear(depth);
  await user.type(depth, "5");
  await user.selectOptions(
    screen.getByRole("combobox", { name: "Smt" }),
    "value:false",
  );
  await user.click(send());
  expect(submit).toHaveBeenLastCalledWith("cloud", undefined, ["ctrace"], {
    cloud: { config_version: 2, tools: { ctrace: { depth: 5, smt: false } } },
  });
});

it("locks an entitlement-gated option when rights could not be established", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["main.c"],
    partial: false,
  });
  const guarded = {
    ...at(COMMUNITY, 0),
    config_schema: { properties: { deep: { type: "boolean" } } },
    config_ui: { deep: { requires_entitlement: "runtime" } },
  };
  const submit = launch([guarded], []);
  await userEvent.click(await screen.findByText("ctrace · 1.0.0"));
  expect(
    screen.getByText("Deep · Droits de l’organisation non vérifiés"),
  ).toBeDefined();
  expect(screen.queryByRole("combobox", { name: "Deep" })).toBeNull();
  expect(screen.queryByText(/runtime/)).toBeNull();
  await userEvent.click(send());
  expect(submit).toHaveBeenLastCalledWith("cloud", undefined, []);
});

it("offers only settings supported by the installed local analyser and invokes the local path", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({ paths: [], partial: false });
  vi.mocked(desktop.localToolCapabilities).mockResolvedValue({
    version: "v0.85.0",
    stackLimit: true,
    smtTimeoutMs: false,
  });
  const invoke = launch([], [], ALPHA, {
    available: null,
    installedVersion: "v0.85.0",
    path: "/opt/ctrace/bin/ctrace",
    received: null,
  });
  const user = userEvent.setup();
  await user.click(await screen.findByText("stack-analyzer · v0.85.0"));
  const limit = screen.getByRole("textbox", {
    name: "Limite de pile (octets)",
  });
  expect(screen.queryByRole("textbox", { name: /Délai SMT/ })).toBeNull();
  const run = screen.getByRole("button", { name: "Analyser le dossier" });
  await user.type(limit, "0");
  expect(run).toHaveProperty("disabled", true);
  await user.clear(limit);
  await user.type(limit, "65536");
  await user.click(run);
  expect(invoke).toHaveBeenLastCalledWith("local", undefined, undefined, {
    local: { stackLimit: 65536 },
  });
});

it("selects the option mode and labels the local timeout in milliseconds", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({ paths: [], partial: false });
  vi.mocked(desktop.localToolCapabilities).mockResolvedValue({
    version: "v0.85.0",
    stackLimit: true,
    smtTimeoutMs: true,
  });
  const invoke = launch([], [], ALPHA, {
    available: null,
    installedVersion: "v0.85.0",
    path: "/opt/ctrace/bin/ctrace",
    received: null,
  });
  const user = userEvent.setup();
  await user.click(await screen.findByText("stack-analyzer · v0.85.0"));
  const guided = screen.getByRole("button", { name: "Guidé", pressed: true });
  const expert = screen.getByRole("button", { name: "Expert", pressed: false });
  expect(screen.queryByRole("textbox", { name: /Délai SMT/ })).toBeNull();

  await user.click(expert);
  expect(screen.getByRole("button", { name: "Expert", pressed: true })).toBe(
    expert,
  );
  expect(screen.getByRole("button", { name: "Guidé", pressed: false })).toBe(
    guided,
  );
  const timeout = screen.getByRole("textbox", { name: "Délai SMT (ms)" });
  await user.type(timeout, "100");
  await user.click(screen.getByRole("button", { name: "Analyser le dossier" }));
  expect(invoke).toHaveBeenLastCalledWith("local", undefined, undefined, {
    local: { smtTimeoutMs: 100 },
  });
});

it("skips workspace indexing when no selectable cloud tool needs defaults", async () => {
  launch([]);
  await Promise.resolve();
  expect(desktop.allFiles).not.toHaveBeenCalled();
});

it("shows one blocking local prerequisite and one check action", () => {
  launch([], [], ALPHA, {
    path: null,
    installedVersion: null,
    available: null,
    received: null,
    prerequisite: "Platform prerequisite missing.",
    managedError: "Managed preparation failed.",
  });
  expect(
    screen.getAllByRole("alert").map((alert) => alert.textContent),
  ).toEqual(["Platform prerequisite missing."]);
  expect(
    screen.queryByText(/Aucun téléchargement officiel compatible/),
  ).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(
    screen.getByRole("button", { name: "Vérifier les prérequis" }),
  ).toBeDefined();
  expect(
    screen.queryByRole("button", { name: "Vérifier à nouveau" }),
  ).toBeNull();
});
