import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { invoke, isTauri } = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => true),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri }));

// `native` is read once, at import time, so each test re-imports the module
// after setting isTauri's answer for that test.
beforeEach(() => {
  vi.resetModules();
});
afterEach(() => {
  vi.clearAllMocks();
});

it("calls the native command by name, with its arguments, when running in Tauri", async () => {
  isTauri.mockReturnValue(true);
  invoke.mockResolvedValue([{ id: "w1", name: "alpha", path: "/work/alpha" }]);
  const { desktop } = await import("./bridge");

  const result = await desktop.workspaces();

  expect(invoke).toHaveBeenCalledWith("workspaces", undefined);
  expect(result).toEqual([{ id: "w1", name: "alpha", path: "/work/alpha" }]);
});

it("carries every argument through to the command untouched", async () => {
  isTauri.mockReturnValue(true);
  invoke.mockResolvedValue({ content: "int main(){}", revision: "abc" });
  const { desktop } = await import("./bridge");

  await desktop.save("w1", "src/main.c", "int main(){}", "abc");

  expect(invoke).toHaveBeenCalledWith("save_file", {
    workspaceId: "w1",
    path: "src/main.c",
    content: "int main(){}",
    revision: "abc",
  });
});

it("refuses every action outside the desktop app, without reaching the native bridge", async () => {
  isTauri.mockReturnValue(false);
  const { desktop } = await import("./bridge");

  await expect(desktop.workspaces()).rejects.toThrow(
    "Cette action nécessite l’application desktop. Lancez npm start.",
  );
  expect(invoke).not.toHaveBeenCalled();
});

it("answers signed-out instead of refusing, for the one call the web build still needs", async () => {
  isTauri.mockReturnValue(false);
  const { desktop } = await import("./bridge");

  await expect(desktop.status()).resolves.toEqual({
    signedIn: false,
    baseUrl: "https://api.coretrace.fr/v1",
  });
  expect(invoke).not.toHaveBeenCalled();
});

it("still asks the native bridge for status when running in Tauri", async () => {
  isTauri.mockReturnValue(true);
  invoke.mockResolvedValue({
    signedIn: true,
    baseUrl: "https://api.coretrace.fr/v1",
  });
  const { desktop } = await import("./bridge");

  await expect(desktop.status()).resolves.toEqual({
    signedIn: true,
    baseUrl: "https://api.coretrace.fr/v1",
  });
  expect(invoke).toHaveBeenCalledWith("cloud_status", undefined);
});

it("runs every rejection through the same French translation table as the rest of the app", async () => {
  isTauri.mockReturnValue(true);
  const { errorMessage } = await import("./bridge");

  expect(errorMessage(new Error("An analysis is already running"))).toBe(
    "Une analyse est déjà en cours.",
  );
  expect(errorMessage("Something new happened")).toBe("Something new happened");
});

it("sends selected cloud tools and the version 2 option envelope through IPC", async () => {
  isTauri.mockReturnValue(true);
  invoke.mockResolvedValue(undefined);
  const { desktop } = await import("./bridge");
  const config = {
    config_version: 2 as const,
    tools: { stack: { enabled: false, depth: 5 } },
  };
  await desktop.startCloudRun("w1", "alpha", ["stack"], config);
  expect(invoke).toHaveBeenLastCalledWith("cloud_run_start", {
    workspaceId: "w1",
    org: "alpha",
    tools: ["stack"],
    config,
  });
  await desktop.startCloudRun("w1", "alpha");
  expect(invoke).toHaveBeenLastCalledWith("cloud_run_start", {
    workspaceId: "w1",
    org: "alpha",
    tools: [],
  });
});

it("sends the same typed local overrides for single-file and folder analysis", async () => {
  isTauri.mockReturnValue(true);
  invoke.mockResolvedValue(undefined);
  const { desktop } = await import("./bridge");
  const overrides = { stackLimit: 65536, smtTimeoutMs: 100 };
  await desktop.analyseLocal("w1", "main.c", overrides);
  expect(invoke).toHaveBeenLastCalledWith("analyse_local", {
    workspaceId: "w1",
    path: "main.c",
    overrides,
  });
  await desktop.analyseLocalFolder("w1", overrides);
  expect(invoke).toHaveBeenLastCalledWith("analyse_local_folder", {
    workspaceId: "w1",
    overrides,
  });
  await desktop.analyseLocalFolder("w1");
  expect(invoke).toHaveBeenLastCalledWith("analyse_local_folder", {
    workspaceId: "w1",
  });
});
