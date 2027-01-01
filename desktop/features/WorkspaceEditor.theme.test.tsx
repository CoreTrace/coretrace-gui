import { afterEach, expect, it, vi } from "vitest";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";

// Mock unrelated dependencies so WorkspaceEditor can be imported without
// rendering the Editor component. The Monaco editor API itself is NOT mocked.
vi.mock("../bridge", () => ({
  desktop: {
    files: vi.fn(),
    read: vi.fn(),
    save: vi.fn(),
    saveCopy: vi.fn(),
    allFiles: vi.fn(),
    verifyDiagnosticFile: vi.fn(),
  },
  errorMessage: (e: unknown) => String(e),
}));

vi.mock("@monaco-editor/react", () => ({
  loader: { config: vi.fn() },
  default: () => null,
}));

vi.mock("monaco-editor/esm/vs/editor/editor.worker?worker", () => ({
  default: class {},
}));

vi.mock("monaco-editor/esm/vs/basic-languages/monaco.contribution", () => ({}));
vi.mock(
  "monaco-editor/esm/vs/editor/contrib/find/browser/findController",
  () => ({}),
);
vi.mock(
  "monaco-editor/esm/vs/editor/contrib/hover/browser/hoverContribution",
  () => ({}),
);
vi.mock(
  "monaco-editor/esm/vs/editor/contrib/toggleTabFocusMode/browser/toggleTabFocusMode",
  () => ({}),
);

afterEach(() => {
  vi.restoreAllMocks();
});

it("registers Monaco themes with valid bases without throwing", async () => {
  // jsdom does not provide matchMedia; Monaco's StandaloneThemeService
  // reads it during theme registration, so stub it before importing.
  const originalMatchMedia = window.matchMedia;
  (window as unknown as { matchMedia?: unknown }).matchMedia = vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));

  try {
    // Spy calls through to the real implementation
    const defineThemeSpy = vi.spyOn(monaco.editor, "defineTheme");

    // Dynamic import triggers module-level theme registration in WorkspaceEditor
    await import("./WorkspaceEditor");

    // ctrace-dark must register with base "vs-dark"
    expect(defineThemeSpy).toHaveBeenCalledWith("ctrace-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [],
      colors: {},
    });

    // ctrace-light must register with base "vs" (not "vs-light")
    expect(defineThemeSpy).toHaveBeenCalledWith("ctrace-light", {
      base: "vs",
      inherit: true,
      rules: [],
      colors: {},
    });
  } finally {
    // Restore original matchMedia so other tests are not affected.
    window.matchMedia = originalMatchMedia;
  }
});
