import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "../bridge";
import { setLanguage } from "../i18n";
import { invalidateCoverage, ToolCoverage } from "./ToolCoverage";

vi.mock("../bridge", () => ({
  native: true,
  desktop: { probeTools: vi.fn() },
  errorMessage: (error: unknown) => String(error),
}));
beforeEach(() => {
  invalidateCoverage();
  vi.resetAllMocks();
});
afterEach(cleanup);

it("distinguishes a pending probe, missing coverage and verified coverage", async () => {
  let complete!: (rows: Awaited<ReturnType<typeof desktop.probeTools>>) => void;
  vi.mocked(desktop.probeTools).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const first = render(<ToolCoverage analyser="ctrace" />);
  expect(screen.getByRole("status").textContent).toContain("Vérification");
  await act(async () => complete([{ name: "flawfinder", found: false }]));
  expect(screen.getByRole("status").textContent).toContain("flawfinder");
  expect(screen.getByRole("status").textContent).not.toContain(
    "Tous les outils",
  );
  first.unmount();
  render(<ToolCoverage analyser="ctrace" />);
  await screen.findByText("✗ flawfinder");
  expect(desktop.probeTools).toHaveBeenCalledTimes(1);

  vi.mocked(desktop.probeTools).mockResolvedValueOnce([
    { name: "flawfinder", found: true },
  ]);
  act(invalidateCoverage);
  await screen.findByText("Tous les outils vérifiés sont disponibles.");
  expect(desktop.probeTools).toHaveBeenCalledTimes(2);
});

it("shows when the effective config requests no tools", async () => {
  vi.mocked(desktop.probeTools).mockResolvedValueOnce([]);
  render(<ToolCoverage analyser="ctrace" />);
  expect(await screen.findByText(/Aucun outil sélectionné/)).toBeDefined();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("translates structured setup failures and recovery without changing diagnostic details", async () => {
  const action = "Réessayez la préparation ou indiquez tools.flawfinder.path.";
  vi.mocked(desktop.probeTools).mockResolvedValueOnce([
    {
      name: "flawfinder",
      found: false,
      action,
      setupIssue: { kind: "download", detail: "HTTP 503" },
    },
    { name: "cppcheck", found: true, origin: "configured" },
  ]);
  render(<ToolCoverage analyser="custom-ctrace" />);
  try {
    for (const [locale, failure, recovery, configured] of [
      ["en", "Could not download", "Retry setup", "Configured path"],
      ["es", "No se pudo descargar", "Vuelve a intentar", "Ruta configurada"],
      ["ja", "ダウンロードできません", "準備を再試行", "設定済みのパス"],
      [
        "fr",
        "Impossible de télécharger",
        "Réessayez la préparation",
        "Chemin configuré",
      ],
    ] as const) {
      act(() => setLanguage(locale));
      const line = await screen.findByText(/HTTP 503/);
      expect(line.textContent).toContain(failure);
      expect(line.textContent).toContain(recovery);
      expect(screen.getByText(new RegExp(configured))).toBeDefined();
    }
    expect(desktop.probeTools).toHaveBeenCalledOnce();
  } finally {
    act(() => setLanguage("fr"));
  }
});

it("makes a failed probe retryable without treating it as complete", async () => {
  vi.mocked(desktop.probeTools).mockRejectedValueOnce(new Error("timeout"));
  vi.mocked(desktop.probeTools).mockResolvedValueOnce([
    { name: "cppcheck", found: true },
  ]);
  render(<ToolCoverage analyser="ctrace" />);
  expect((await screen.findByRole("alert")).textContent).toContain(
    "indisponible",
  );
  expect(desktop.probeTools).toHaveBeenCalledTimes(1);
  await userEvent.click(
    screen.getByRole("button", { name: "Revérifier les outils" }),
  );
  await screen.findByText("Tous les outils vérifiés sont disponibles.");
});
