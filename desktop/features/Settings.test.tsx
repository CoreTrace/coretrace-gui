import { setLanguage } from "../i18n";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { desktop } from "../bridge";
import { invalidateCoverage } from "../components/ToolCoverage";
import { Settings } from "./Settings";
import type { CloudModel } from "../useCloud";
vi.mock("../bridge", () => ({
  native: true,
  desktop: {
    analysisOptions: vi.fn(() =>
      Promise.resolve({ config: null, compileCommands: null }),
    ),
    readCloud: vi.fn(() => Promise.resolve([])),
    connectGitHub: vi.fn(() =>
      Promise.resolve("https://github.com/login/oauth/authorize"),
    ),
    cloneLocation: vi.fn(() =>
      Promise.resolve("/home/me/.local/share/CoreTrace/repositories"),
    ),
    openNotices: vi.fn(() => Promise.resolve()),
    cloudUploadIgnoreRules: vi.fn(() => Promise.resolve("")),
    saveCloudUploadIgnoreRules: vi.fn(() => Promise.resolve()),
    probeTools: vi.fn(() =>
      Promise.resolve([
        { name: "cppcheck", found: true },
        { name: "flawfinder", found: false },
      ]),
    ),
  },
  errorMessage: (e: unknown) => String(e),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});
function show(me: unknown, acceptGitHubLink = vi.fn()) {
  return render(
    <Settings
      cloud={{ org: "alpha", me, acceptGitHubLink } as unknown as CloudModel}
      analyser=""
      setAnalyser={vi.fn()}
      login={vi.fn()}
      notify={vi.fn()}
    />,
  );
}

it("loads saved upload rules and allows clearing them for future uploads", async () => {
  const savedRules =
    "tohru-launcher\\mods\\mysticmod\\hoyomap\\icons\\801.png\n**/*.tmp";
  vi.mocked(desktop.cloudUploadIgnoreRules).mockResolvedValueOnce(savedRules);
  show(null);
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Fichiers et dossiers à ignorer",
  });
  const save = screen.getByRole<HTMLButtonElement>("button", {
    name: "Enregistrer les règles",
  });
  await act(async () => {});
  expect(input.value).toBe(savedRules);
  expect(save.disabled).toBe(true);
  await userEvent.clear(input);
  await userEvent.click(save);
  expect(desktop.saveCloudUploadIgnoreRules).toHaveBeenCalledWith("");
  expect(screen.getByText("Règles enregistrées.")).toBeDefined();
  expect(save.disabled).toBe(true);
});

it("retains the upload rule draft when native validation fails", async () => {
  vi.mocked(desktop.saveCloudUploadIgnoreRules).mockRejectedValueOnce(
    "Invalid cloud upload ignore rule on line 1.",
  );
  show(null);
  const input = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Fichiers et dossiers à ignorer",
  });
  await act(async () => {});
  fireEvent.change(input, { target: { value: "C:\\foo" } });
  await userEvent.click(
    screen.getByRole("button", { name: "Enregistrer les règles" }),
  );
  expect(
    await screen.findByText("Invalid cloud upload ignore rule on line 1."),
  ).toBeDefined();
  expect(input.value).toBe("C:\\foo");
  expect(screen.queryByText("Règles enregistrées.")).toBeNull();
});
// The platform sets principal.name for API keys only, so every signed-in human
// arrives with a null name. Falling back to "Non connecté" told the user they
// were signed out while their session was live.
it("identifies a signed-in user the platform gives no name", () => {
  show({
    principal: { kind: "user" },
    email: "cedric.roulof1@gmail.com",
    orgs: [{ slug: "alpha" }],
  });
  expect(screen.getByText("cedric.roulof1@gmail.com")).toBeDefined();
  expect(screen.queryByText("Non connecté")).toBeNull();
});
it("says nothing is signed in when there is no session", () => {
  show(null);
  expect(screen.getByText("Non connecté")).toBeDefined();
});

it("offers a GitHub pill and opens the authorisation in the browser", async () => {
  const connect = vi.mocked(desktop.connectGitHub);
  connect.mockResolvedValue(
    "https://github.com/login/oauth/authorize?client_id=Iv1",
  );
  show({
    principal: { kind: "user" },
    email: "cedric@example.test",
    orgs: [{ slug: "alpha" }],
    identities: ["https://accounts.google.com"],
  });
  const pill = screen.getByRole("button", { name: /Connecter GitHub/ });
  await userEvent.click(pill);
  expect(connect).toHaveBeenCalled();
});

it("says GitHub is connected instead of offering to connect it again", () => {
  show({
    principal: { kind: "user" },
    email: "cedric@example.test",
    orgs: [{ slug: "alpha" }],
    identities: ["https://accounts.google.com", "https://github.com"],
  });
  expect(screen.getByText("GitHub connecté")).toBeDefined();
  expect(screen.queryByRole("button", { name: /Connecter GitHub/ })).toBeNull();
});

it("says where cloned repositories are kept", async () => {
  // Clones no longer ask for a folder, so the one they go to has to be visible
  // somewhere; otherwise the user cannot find what they just cloned.
  show({ principal: { kind: "user" }, email: "c@example.test", orgs: [] });
  expect(
    await screen.findByText("/home/me/.local/share/CoreTrace/repositories"),
  ).toBeDefined();
});

it("names the tools that are missing before the first run", async () => {
  // Four tools absent read as "0 results" until yesterday; the reader had no
  // way to know the run had barely happened.
  show(null);
  const probe = await screen.findByRole("status");
  expect(probe.textContent).toContain("✓ cppcheck");
  expect(probe.textContent).toContain("✗ flawfinder");
  expect(probe.textContent).toContain("aucun résultat");
});

it("names the failing tool’s prerequisite and shows when a retry repairs it", async () => {
  invalidateCoverage();
  vi.mocked(desktop.probeTools)
    .mockResolvedValueOnce([
      {
        name: "flawfinder",
        found: false,
        action: "Installez Python 3 avec venv.",
      },
    ])
    .mockResolvedValueOnce([
      { name: "flawfinder", found: true, version: "2.0.20" },
    ]);
  show(null);
  expect(await screen.findByText(/Installez Python 3 avec venv/)).toBeDefined();
  await userEvent.click(
    screen.getByRole("button", { name: "Revérifier les outils" }),
  );
  expect(await screen.findByText(/✓ flawfinder · 2.0.20/)).toBeDefined();
});

it("opens the third-party licences from the About panel", async () => {
  // MIT, BSD and Unicode require their texts to reach the user with the app.
  show(null);
  await userEvent.click(
    screen.getByRole("button", { name: /Licences open source/ }),
  );
  expect(desktop.openNotices).toHaveBeenCalled();
});

const account = { principal: { kind: "user" }, orgs: [{ slug: "alpha" }] };
it("only checks link status and accepts the linked identity once", async () => {
  vi.useFakeTimers();
  const linked = { ...account, identities: ["https://github.com"] };
  vi.mocked(desktop.readCloud).mockImplementation(async (resource) =>
    resource === "me" ? linked : [],
  );
  const accept = vi.fn();
  show(account, accept);
  fireEvent.click(screen.getByRole("button", { name: "Connecter GitHub" }));
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(accept).toHaveBeenCalledExactlyOnceWith(linked);
  expect(
    vi.mocked(desktop.readCloud).mock.calls.filter(([name]) => name === "me"),
  ).toHaveLength(1);
});

it.each(["cancel", "unmount", "timeout"] as const)(
  "stops polling on %s",
  async (action) => {
    vi.useFakeTimers();
    vi.mocked(desktop.readCloud).mockImplementation(async (resource) =>
      resource === "me" ? account : [],
    );
    const accept = vi.fn();
    const { unmount } = show(account, accept);
    fireEvent.click(screen.getByRole("button", { name: "Connecter GitHub" }));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    const reads = () =>
      vi.mocked(desktop.readCloud).mock.calls.filter(([name]) => name === "me")
        .length;
    expect(reads()).toBe(1);
    if (action === "cancel")
      fireEvent.click(
        screen.getByRole("button", { name: "Annuler la connexion GitHub" }),
      );
    if (action === "unmount") unmount();
    if (action === "timeout") {
      await act(async () => vi.advanceTimersByTimeAsync(120_000));
      expect(screen.getByRole("alert").textContent).toContain("confirmée");
    }
    const stoppedAt = reads();
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(reads()).toBe(stoppedAt);
    expect(accept).not.toHaveBeenCalled();
  },
);

it("changes interface language immediately and remembers it across settings visits", async () => {
  const view = show(null);
  try {
    await userEvent.selectOptions(
      screen.getByLabelText("Langue de l’interface"),
      "ja",
    );
    expect(document.documentElement.lang).toBe("ja");
    expect(localStorage.getItem("coretrace.language")).toBe("ja");
    expect(screen.getByRole("heading", { name: "設定" })).toBeDefined();
    view.unmount();
    show(null);
    const picker = screen.getByLabelText("表示言語");
    expect((picker as HTMLSelectElement).value).toBe("ja");
    await userEvent.selectOptions(picker, "en");
    expect(screen.getByRole("heading", { name: "Settings" })).toBeDefined();
  } finally {
    cleanup();
    setLanguage("fr");
  }
});
