import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef, useLayoutEffect, useRef } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { OnMount } from "@monaco-editor/react";
import {
  physicalCtrl,
  WorkspaceEditor,
  type EditorHandle,
} from "./WorkspaceEditor";
import { isMakefile } from "./makefile";
import { workspaceLabel } from "../pathLabels";
import { ConfirmProvider } from "../components/Dialog";
import { desktop } from "../bridge";
import type { Document, WorkspaceDiagnostics } from "../types";
import { at } from "../testing";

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
const models = vi.hoisted(
  () =>
    new Map<
      string,
      {
        value: string;
        version: number;
        getAlternativeVersionId: () => number;
        getValue: () => string;
        isDisposed: () => boolean;
        getLineCount: () => number;
        getLineFirstNonWhitespaceColumn: () => number;
        getLineMaxColumn: () => number;
        setValue: (text: string) => void;
        dispose: () => void;
      }
    >(),
);
const reads = vi.hoisted(() => vi.fn());
const setModelMarkers = vi.hoisted(() => vi.fn());
/** The commands the editor registered with Monaco, by keybinding. */
const commands = vi.hoisted(() => new Map<number, () => void>());
// Monaco's own values, so a wrong modifier is a wrong keybinding here too.
const KeyMod = vi.hoisted(() => ({
  CtrlCmd: 2048,
  Shift: 1024,
  Alt: 512,
  WinCtrl: 256,
}));
const KeyCode = vi.hoisted(() => ({ Tab: 2 }));
vi.mock("@monaco-editor/react", () => ({
  loader: { config: vi.fn() },
  default: ({
    path,
    defaultValue,
    onMount,
  }: {
    path: string;
    defaultValue: string;
    onMount: OnMount;
  }) => {
    const input = useRef<HTMLTextAreaElement>(null);
    const currentPath = useRef(path);
    const modelChanged = useRef<() => void>(null);
    const contentChanged = useRef<() => void>(null);
    // Monaco has a model and edit listeners by the time its buffer accepts input.
    useLayoutEffect(() => {
      const field = input.current!;
      const model: NonNullable<ReturnType<typeof models.get>> = models.get(
        path,
      ) ?? {
        value: defaultValue,
        version: 1,
        getAlternativeVersionId: () => model.version,
        getValue: () => {
          reads();
          return model.value;
        },
        isDisposed: () => !models.has(path),
        getLineCount: () => model.value.split("\n").length,
        getLineFirstNonWhitespaceColumn: () => 1,
        getLineMaxColumn: (line = 1) =>
          at(model.value.split("\n"), line - 1).length + 1,
        setValue: (text: string) => {
          model.value = text;
          model.version++;
          field.value = text;
          contentChanged.current?.();
        },
        dispose: () => models.delete(path),
      };
      models.set(path, model);
      currentPath.current = path;
      field.value = model.value;
      modelChanged.current?.();
    }, [path]);
    useLayoutEffect(() => {
      onMount(
        {
          focus() {},
          addCommand: (keybinding: number, handler: () => void) => {
            commands.set(keybinding, handler);
          },
          getModel: () => models.get(currentPath.current),
          onDidChangeModel: (listener: () => void) => {
            modelChanged.current = listener;
            return {
              dispose: () => {
                modelChanged.current = null;
              },
            };
          },
          onDidChangeModelContent: (listener: () => void) => {
            contentChanged.current = listener;
            return {
              dispose: () => {
                contentChanged.current = null;
              },
            };
          },
        } as unknown as Parameters<OnMount>[0],
        {} as Parameters<OnMount>[1],
      );
    }, []);
    return (
      <textarea
        ref={input}
        aria-label="Editor buffer"
        onChange={(event) => {
          models.get(path)!.setValue(event.target.value);
        }}
      />
    );
  },
}));
vi.mock("monaco-editor/esm/vs/editor/editor.api", () => ({
  languages: {
    register: vi.fn(),
    setLanguageConfiguration: vi.fn(),
    setMonarchTokensProvider: vi.fn(),
  },
  Uri: { parse: (uri: string) => uri },
  MarkerSeverity: { Error: 8, Warning: 4, Info: 2 },
  KeyMod,
  KeyCode,
  editor: { getModel: (uri: string) => models.get(uri), setModelMarkers },
}));
vi.mock("monaco-editor/esm/vs/basic-languages/monaco.contribution", () => ({}));
vi.mock("monaco-editor/esm/vs/editor/editor.worker?worker", () => ({
  default: class {},
}));
afterEach(cleanup);
it("recognizes Makefiles by basename and make include files by extension", () => {
  for (const path of [
    "Makefile",
    "src/makefile",
    "build/GNUmakefile",
    "BSDmakefile",
    "config/rules.mk",
    "windows\\build.mak",
  ])
    expect(isMakefile(path)).toBe(true);
  for (const path of ["Makefile.txt", "Makefile/main.c", "README"])
    expect(isMakefile(path)).toBe(false);
});
it("distinguishes equally named Windows projects by their shortest unique paths", () => {
  const roots = ["team-a", "team-b"].map((id) => ({
    id,
    name: "project",
    path: ["C:", "shared", id, "project"].join("\\"),
  }));
  expect(roots.map((root) => workspaceLabel(root, roots))).toEqual([
    "team-a/project",
    "team-b/project",
  ]);
});
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
    this.querySelector("button")?.focus();
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});
beforeEach(() => {
  vi.resetAllMocks();
  commands.clear();
  vi.mocked(desktop.files).mockResolvedValue({
    entries: [{ name: "main.ts", path: "main.ts", directory: false }],
    total: 1,
  });
  vi.mocked(desktop.read).mockResolvedValue({
    content: "original",
    revision: "revision-1",
  });
});
async function openEditor(diagnostics?: WorkspaceDiagnostics) {
  const notify = vi.fn();
  const dirty = vi.fn();
  render(
    <ConfirmProvider>
      <WorkspaceEditor
        workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
        dirtyChanged={dirty}
        run={vi.fn()}
        busy={false}
        diagnostics={diagnostics}
        notify={notify}
      />
    </ConfirmProvider>,
  );
  await userEvent.click(
    await screen.findByRole("treeitem", { name: "main.ts" }),
  );
  await screen.findByRole("textbox", { name: "Editor buffer" });
  return { notify, dirty };
}
const diagnostics: WorkspaceDiagnostics = {
  runId: "latest",
  findings: [
    {
      path: "file:///C:/project/main.ts",
      line: 1,
      rule: "rule1",
      level: "warning",
      message: "Finding",
    },
    {
      path: "main.ts",
      line: 200,
      rule: "",
      level: "error",
      message: "Out of range",
    },
    {
      path: "C:/other/main.ts",
      line: 1,
      rule: "",
      level: "error",
      message: "Other workspace",
    },
  ],
};

it("marks only verified source locations and clears squiggles on the first draft edit", async () => {
  vi.mocked(desktop.verifyDiagnosticFile).mockResolvedValue(true);
  await openEditor(diagnostics);
  await waitFor(() =>
    expect(setModelMarkers).toHaveBeenLastCalledWith(
      expect.anything(),
      "coretrace",
      [
        expect.objectContaining({
          message: "Finding",
          startLineNumber: 1,
          severity: 4,
          code: "rule1",
        }),
      ],
    ),
  );
  expect(desktop.verifyDiagnosticFile).toHaveBeenCalledWith(
    "workspace-1",
    "latest",
    "main.ts",
    "revision-1",
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Editor buffer" }), {
    target: { value: "edited" },
  });
  expect(setModelMarkers).toHaveBeenLastCalledWith(
    expect.anything(),
    "coretrace",
    [],
  );
});

it("uses valid report columns and clamps ranges to the model", async () => {
  vi.mocked(desktop.read).mockResolvedValue({
    content: "original\nline",
    revision: "revision-1",
  });
  vi.mocked(desktop.verifyDiagnosticFile).mockResolvedValue(true);
  const finding = at(diagnostics.findings, 0);
  await openEditor({
    runId: "latest",
    findings: [
      { ...finding, startColumn: 3, endLine: 2, endColumn: 2 },
      { ...finding, startColumn: 50, endLine: 1, endColumn: 1 },
    ],
  });
  await waitFor(() =>
    expect(setModelMarkers).toHaveBeenLastCalledWith(
      expect.anything(),
      "coretrace",
      [
        expect.objectContaining({
          startLineNumber: 1,
          startColumn: 3,
          endLineNumber: 2,
          endColumn: 2,
        }),
        expect.objectContaining({
          startLineNumber: 1,
          startColumn: 8,
          endLineNumber: 1,
          endColumn: 9,
        }),
      ],
    ),
  );
});

it("ignores a verification response that returns after the model changes", async () => {
  let resolve!: (value: boolean) => void;
  vi.mocked(desktop.verifyDiagnosticFile).mockImplementation(
    () =>
      new Promise((complete) => {
        resolve = complete;
      }),
  );
  await openEditor(diagnostics);
  await waitFor(() => expect(desktop.verifyDiagnosticFile).toHaveBeenCalled());
  fireEvent.change(screen.getByRole("textbox", { name: "Editor buffer" }), {
    target: { value: "edited during verification" },
  });
  await act(async () => resolve(true));
  expect(
    setModelMarkers.mock.calls.every(([, , markers]) => markers.length === 0),
  ).toBe(true);
});

it("revalidates the active diagnostic document on window focus", async () => {
  vi.mocked(desktop.verifyDiagnosticFile)
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false);
  await openEditor(diagnostics);
  await waitFor(() =>
    expect(setModelMarkers).toHaveBeenLastCalledWith(
      expect.anything(),
      "coretrace",
      [expect.objectContaining({ message: "Finding" })],
    ),
  );
  fireEvent.focus(window);
  await waitFor(() =>
    expect(desktop.verifyDiagnosticFile).toHaveBeenCalledTimes(2),
  );
  expect(setModelMarkers).toHaveBeenLastCalledWith(
    expect.anything(),
    "coretrace",
    [],
  );
});
it("keeps edits made while an earlier save is in flight", async () => {
  let finish!: (document: Document) => void;
  vi.mocked(desktop.save).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await openEditor();
  const buffer = screen.getByRole("textbox", { name: "Editor buffer" });
  fireEvent.change(buffer, { target: { value: "saved snapshot" } });
  await userEvent.click(screen.getByRole("button", { name: "Enregistrer" }));
  fireEvent.change(buffer, { target: { value: "newer unsaved edit" } });
  await act(async () =>
    finish({ content: "saved snapshot", revision: "revision-2" }),
  );
  expect((buffer as HTMLTextAreaElement).value).toBe("newer unsaved edit");
  expect(
    screen
      .getByRole("button", { name: "Enregistrer" })
      .hasAttribute("disabled"),
  ).toBe(false);
  expect(desktop.save).toHaveBeenCalledWith(
    "workspace-1",
    "main.ts",
    "saved snapshot",
    "revision-1",
  );
});
it("updates dirtiness without reading full text on each edit", async () => {
  const { dirty } = await openEditor();
  const buffer = screen.getByRole("textbox", { name: "Editor buffer" });
  fireEvent.change(buffer, { target: { value: "draft".repeat(100_000) } });
  fireEvent.change(buffer, {
    target: { value: "draft".repeat(100_000) + "!" },
  });
  expect(reads).not.toHaveBeenCalled();
  expect(dirty.mock.calls).toEqual([[false], [true]]);
});

it("routes the save shortcut to the visible root after switching back", async () => {
  vi.mocked(desktop.save).mockImplementation(async (_id, _path, content) => ({
    content,
    revision: "saved",
  }));
  function roots(visible: string) {
    return (
      <ConfirmProvider>
        {["a", "b"].map((id) => (
          <div key={id} hidden={id !== visible}>
            <WorkspaceEditor
              workspace={{ id, name: id, path: `C:/${id}` }}
              restore={{ paths: ["main.ts"], active: "main.ts" }}
              visible={id === visible}
              dirtyChanged={vi.fn()}
              run={vi.fn()}
              busy={false}
              notify={vi.fn()}
            />
          </div>
        ))}
      </ConfirmProvider>
    );
  }
  const { rerender } = render(roots("a"));
  let buffer = await screen.findByRole("textbox", { name: "Editor buffer" });
  fireEvent.change(buffer, { target: { value: "draft a" } });
  rerender(roots("b"));
  buffer = await screen.findByRole("textbox", { name: "Editor buffer" });
  fireEvent.change(buffer, { target: { value: "draft b" } });
  fireEvent.keyDown(buffer, { key: "s", ctrlKey: true });
  await waitFor(() =>
    expect(desktop.save).toHaveBeenCalledWith(
      "b",
      "main.ts",
      "draft b",
      "revision-1",
    ),
  );
  rerender(roots("a"));
  buffer = await screen.findByRole("textbox", { name: "Editor buffer" });
  fireEvent.keyDown(buffer, { key: "s", ctrlKey: true });
  await waitFor(() =>
    expect(desktop.save).toHaveBeenCalledWith(
      "a",
      "main.ts",
      "draft a",
      "revision-1",
    ),
  );
});

it("keeps a conflicted draft and respects cancelling a dirty-tab close", async () => {
  vi.mocked(desktop.save).mockRejectedValue(new Error("File changed on disk"));
  const { notify } = await openEditor();
  const buffer = screen.getByRole("textbox", { name: "Editor buffer" });
  fireEvent.change(buffer, { target: { value: "my draft" } });
  await userEvent.click(screen.getByRole("button", { name: "Enregistrer" }));
  await waitFor(() =>
    expect(notify).toHaveBeenCalledWith("Error: File changed on disk"),
  );
  expect((buffer as HTMLTextAreaElement).value).toBe("my draft");
  await userEvent.click(screen.getByRole("button", { name: "Fermer main.ts" }));
  await userEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Annuler" }),
  );
  expect(screen.getByRole("tab", { name: /main.ts/ })).toBeTruthy();
  expect((buffer as HTMLTextAreaElement).value).toBe("my draft");
});

it("compares, copies, cancels and reloads a conflicted tab", async () => {
  vi.mocked(desktop.save).mockRejectedValue("FILE_CONFLICT");
  await openEditor();
  vi.mocked(desktop.read).mockResolvedValue({
    content: "external edit",
    revision: "revision-2",
  });
  vi.mocked(desktop.saveCopy).mockResolvedValue({
    content: "my draft",
    revision: "copy",
  });
  const user = userEvent.setup();
  const buffer = screen.getByRole("textbox", {
    name: "Editor buffer",
  }) as HTMLTextAreaElement;
  fireEvent.change(buffer, { target: { value: "my draft" } });
  await user.click(screen.getByRole("button", { name: "Enregistrer" }));
  const recover = await screen.findByRole("button", {
    name: "Résoudre le conflit",
  });
  await user.click(recover);
  let dialog = screen.getByRole("dialog");
  await user.click(within(dialog).getByRole("button", { name: "Comparer" }));
  expect(
    (
      (await within(dialog).findByLabelText(
        "Sur le disque",
      )) as HTMLTextAreaElement
    ).value,
  ).toBe("external edit");
  expect(
    (within(dialog).getByLabelText("Votre brouillon") as HTMLTextAreaElement)
      .value,
  ).toBe("my draft");
  await user.click(within(dialog).getByRole("button", { name: "Annuler" }));
  expect(buffer.value).toBe("my draft");
  await user.click(recover);
  dialog = screen.getByRole("dialog");
  await user.click(
    within(dialog).getByRole("button", { name: "Enregistrer une copie" }),
  );
  expect(desktop.saveCopy).toHaveBeenCalledWith(
    "workspace-1",
    "main.ts.draft",
    "my draft",
  );
  expect(buffer.value).toBe("my draft");
  await user.click(recover);
  dialog = screen.getByRole("dialog");
  await user.click(
    within(dialog).getByRole("button", {
      name: "Recharger et abandonner le brouillon",
    }),
  );
  await waitFor(() => expect(buffer.value).toBe("external edit"));
  expect(
    screen.queryByRole("button", { name: "Résoudre le conflit" }),
  ).toBeNull();
});

it("disposes closed models and leaves other open models available", async () => {
  vi.mocked(desktop.files).mockResolvedValue({
    entries: [
      { name: "main.ts", path: "main.ts", directory: false },
      { name: "main.ts", path: "src/main.ts", directory: false },
    ],
    total: 2,
  });
  const { unmount } = render(
    <ConfirmProvider>
      <WorkspaceEditor
        workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
        dirtyChanged={vi.fn()}
        run={vi.fn()}
        busy={false}
        notify={vi.fn()}
      />
    </ConfirmProvider>,
  );
  const items = await screen.findAllByRole("treeitem");
  await userEvent.click(at(items, 0));
  await userEvent.click(at(items, 1));
  expect(models.size).toBe(2);
  expect(screen.getByRole("tab", { name: "src/main.ts" })).toBeDefined();
  await userEvent.click(
    screen.getByRole("button", { name: "Fermer src/main.ts" }),
  );
  expect(models.size).toBe(1);
  unmount();
  expect(models.size).toBe(0);
});

it("reopens the files a folder had open, from disk", async () => {
  const tabsChanged = vi.fn();
  render(
    <ConfirmProvider>
      <WorkspaceEditor
        workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
        dirtyChanged={vi.fn()}
        run={vi.fn()}
        busy={false}
        notify={vi.fn()}
        restore={{ paths: ["main.ts"], active: "main.ts" }}
        tabsChanged={tabsChanged}
      />
    </ConfirmProvider>,
  );

  // The file is opened again without the reader clicking the tree.
  const buffer = (await screen.findByRole("textbox", {
    name: "Editor buffer",
  })) as HTMLTextAreaElement;
  expect(buffer.value).toBe("original");
  expect(desktop.read).toHaveBeenCalledWith("workspace-1", "main.ts");
  await waitFor(() =>
    expect(tabsChanged).toHaveBeenCalledWith(["main.ts"], "main.ts"),
  );
});

it("reports an emptied folder so nothing stale is restored", async () => {
  const tabsChanged = vi.fn();
  render(
    <ConfirmProvider>
      <WorkspaceEditor
        workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
        dirtyChanged={vi.fn()}
        run={vi.fn()}
        busy={false}
        notify={vi.fn()}
        tabsChanged={tabsChanged}
      />
    </ConfirmProvider>,
  );
  await waitFor(() => expect(tabsChanged).toHaveBeenCalledWith([], ""));
});

it("folds a folder away and back", async () => {
  // With several folders open, one long tree pushes the others off the screen.
  render(
    <ConfirmProvider>
      <WorkspaceEditor
        workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
        dirtyChanged={vi.fn()}
        run={vi.fn()}
        busy={false}
        notify={vi.fn()}
      />
    </ConfirmProvider>,
  );
  expect(
    await screen.findByRole("treeitem", { name: "main.ts" }),
  ).toBeDefined();

  await userEvent.click(
    screen.getByRole("button", { name: "Replier project" }),
  );
  expect(screen.queryByRole("treeitem", { name: "main.ts" })).toBeNull();

  await userEvent.click(
    screen.getByRole("button", { name: "Déplier project" }),
  );
  expect(
    await screen.findByRole("treeitem", { name: "main.ts" }),
  ).toBeDefined();
});

it("keeps a wide tree bounded and moves focus between nested entries", async () => {
  vi.mocked(desktop.files).mockImplementation(
    async (_workspace, path, offset) => {
      if (path === "src") {
        return {
          entries: [{ path: "src/child.c", name: "child.c", directory: false }],
          total: 1,
        };
      }
      const start = offset ?? 0;
      return {
        total: 5_001,
        entries: Array.from({ length: 100 }, (_, index) =>
          start + index === 0
            ? { name: "src", path: "src", directory: true }
            : {
                name: `file-${start + index}.c`,
                path: `file-${start + index}.c`,
                directory: false,
              },
        ),
      };
    },
  );
  const user = userEvent.setup();
  render(
    <ConfirmProvider>
      <WorkspaceEditor
        workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
        dirtyChanged={vi.fn()}
        run={vi.fn()}
        busy={false}
        notify={vi.fn()}
      />
    </ConfirmProvider>,
  );
  const tree = await screen.findByRole("tree");
  const folder = await within(tree).findByRole("treeitem", { name: "src" });
  expect(tree.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
  folder.focus();
  await user.keyboard("{ArrowRight}");
  const child = await within(tree).findByRole("treeitem", { name: "child.c" });
  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(child);
  await user.keyboard("{ArrowLeft}");
  expect(document.activeElement).toBe(folder);
  await user.keyboard("{ArrowLeft}");
  expect(within(tree).queryByRole("treeitem", { name: "child.c" })).toBeNull();
  await user.keyboard("{End}{Enter}");
  expect(
    await within(tree).findByRole("treeitem", { name: "file-100.c" }),
  ).toBeDefined();
  expect(within(tree).getAllByRole("treeitem")).toHaveLength(102);
  expect(within(tree).queryByRole("treeitem", { name: "file-1.c" })).toBeNull();
});

it("opens a file by name with Ctrl+P", async () => {
  // A tree is fine for seventeen files and useless for seventeen hundred.
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: ["src/main.ts", "src/util.ts"],
    partial: false,
  });
  render(
    <ConfirmProvider>
      <WorkspaceEditor
        workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
        dirtyChanged={vi.fn()}
        run={vi.fn()}
        busy={false}
        notify={vi.fn()}
      />
    </ConfirmProvider>,
  );
  await screen.findByRole("treeitem", { name: "main.ts" });
  fireEvent.keyDown(window, { key: "p", ctrlKey: true });
  const box = await screen.findByRole("combobox", { name: "Nom du fichier" });
  await userEvent.type(box, "uti");
  expect(await screen.findByRole("option", { name: /util\.ts/ })).toBeDefined();
  expect(screen.queryByRole("option", { name: /main\.ts/ })).toBeNull();
  await userEvent.keyboard("{Enter}");
  await waitFor(() =>
    expect(desktop.read).toHaveBeenCalledWith("workspace-1", "src/util.ts"),
  );
});

it("announces and opens the 40th option by keyboard, then accepts a direct path", async () => {
  vi.mocked(desktop.allFiles).mockResolvedValue({
    paths: Array.from({ length: 50 }, (_, n) => `src/file-${n + 1}.ts`),
    partial: true,
  });
  await openEditor();
  const user = userEvent.setup();
  fireEvent.keyDown(window, { key: "p", ctrlKey: true });
  const input = screen.getByRole("combobox", { name: "Nom du fichier" });
  expect(document.activeElement).toBe(input);
  await screen.findByRole("option", { name: /file-40\.ts/ });
  const announcement = screen.getByRole("status", {
    name: "Fichier sélectionné",
  });
  for (let i = 0; i < 39; i++)
    fireEvent.keyDown(input, { key: "ArrowDown", repeat: i > 0 });
  expect(announcement.textContent).toBe("");
  const active = document.getElementById(
    input.getAttribute("aria-activedescendant")!,
  );
  expect(active?.textContent).toContain("src/file-40.ts");
  await waitFor(() => {
    expect(announcement.textContent).toBe("src/file-40.ts");
  });
  await user.keyboard("{Enter}");
  await waitFor(() =>
    expect(desktop.read).toHaveBeenCalledWith("workspace-1", "src/file-40.ts"),
  );
  fireEvent.keyDown(window, { key: "p", ctrlKey: true });
  await user.type(screen.getByRole("combobox"), "nested/omitted.c{Enter}");
  await waitFor(() =>
    expect(desktop.read).toHaveBeenCalledWith(
      "workspace-1",
      "nested/omitted.c",
    ),
  );
});

it("offers folder analysis before a file is opened", async () => {
  const run = vi.fn();
  render(
    <ConfirmProvider>
      <WorkspaceEditor
        workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
        dirtyChanged={vi.fn()}
        run={run}
        busy={false}
        notify={vi.fn()}
      />
    </ConfirmProvider>,
  );
  await userEvent.click(
    await screen.findByRole("button", { name: "Analyser" }),
  );
  expect(run).toHaveBeenCalledWith(undefined);
  expect(desktop.read).not.toHaveBeenCalled();
});

it("opens verified bytes and keeps the editor on its current report when a tab revision is stale", async () => {
  const ref = createRef<EditorHandle>();
  render(
    <ConfirmProvider>
      <WorkspaceEditor
        busy={false}
        ref={ref}
        workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
        dirtyChanged={vi.fn()}
        run={vi.fn()}
        notify={vi.fn()}
      />
    </ConfirmProvider>,
  );
  await act(() => ref.current!.open("main.ts"));
  const stale = ref.current!.open("main.ts", undefined, {
    content: "revision from Git",
    revision: "git-revision",
  });
  await expect(stale).rejects.toThrow("une autre révision");
  expect(
    (
      screen.getByRole("textbox", {
        name: "Editor buffer",
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("original");

  vi.mocked(desktop.read).mockClear();
  await act(() =>
    ref.current!.open("verified.ts", undefined, {
      content: "verified content",
      revision: "verified-revision",
    }),
  );
  expect(desktop.read).not.toHaveBeenCalled();
  expect(
    (
      screen.getByRole("textbox", {
        name: "Editor buffer",
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("verified content");
});

/** The editor with `names` open, the last one active, as a reader leaves it
    after opening them one by one. `hidden` puts it behind another page. */
async function withOpenFiles(names: string[], hidden = false) {
  vi.mocked(desktop.files).mockResolvedValue({
    entries: names.map((name) => ({ name, path: name, directory: false })),
    total: names.length,
  });
  render(
    <ConfirmProvider>
      <div hidden={hidden}>
        <WorkspaceEditor
          workspace={{ id: "workspace-1", name: "project", path: "C:/project" }}
          dirtyChanged={vi.fn()}
          run={vi.fn()}
          busy={false}
          notify={vi.fn()}
        />
      </div>
    </ConfirmProvider>,
  );
  for (const name of names) {
    fireEvent.click(await screen.findByRole("treeitem", { name, hidden }));
    await waitFor(() =>
      expect(selectedTab(hidden)?.textContent).toContain(name),
    );
  }
}
const selectedTab = (hidden = false) =>
  screen
    .queryAllByRole("tab", { hidden })
    .find((tab) => tab.getAttribute("aria-selected") === "true");
/** Presses Ctrl+Tab where focus is; true when the page let it through. */
const ctrlTab = (options: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Tab",
    ctrlKey: true,
    ...options,
  });

it("switches open files with Ctrl+Tab and Ctrl+Shift+Tab, wrapping at the ends", async () => {
  await withOpenFiles(["a.ts", "b.ts", "c.ts"]);
  expect(selectedTab()?.textContent).toContain("c.ts");

  ctrlTab();
  await waitFor(() => expect(selectedTab()?.textContent).toContain("a.ts"));
  ctrlTab();
  await waitFor(() => expect(selectedTab()?.textContent).toContain("b.ts"));
  ctrlTab({ shiftKey: true });
  await waitFor(() => expect(selectedTab()?.textContent).toContain("a.ts"));
  ctrlTab({ shiftKey: true });
  await waitFor(() => expect(selectedTab()?.textContent).toContain("c.ts"));
});

it("keeps focus where it is and lets nothing else handle the shortcut", async () => {
  await withOpenFiles(["a.ts", "b.ts"]);
  const tree = screen.getByRole("treeitem", { name: "a.ts" });
  tree.focus();
  // Prevented: no tab character and no move to the next control.
  expect(ctrlTab()).toBe(false);
  await waitFor(() => expect(selectedTab()?.textContent).toContain("a.ts"));
  expect(document.activeElement).toBe(tree);
});

it("moves focus with the selection when it is on the tab bar", async () => {
  await withOpenFiles(["a.ts", "b.ts"]);
  selectedTab()?.focus();
  ctrlTab();
  await waitFor(() => expect(selectedTab()?.textContent).toContain("a.ts"));
  expect(document.activeElement).toBe(selectedTab());
});

it("does nothing with a single open file, or none", async () => {
  await withOpenFiles(["a.ts"]);
  ctrlTab();
  ctrlTab({ shiftKey: true });
  expect(selectedTab()?.textContent).toContain("a.ts");
  cleanup();

  await withOpenFiles([]);
  expect(() => ctrlTab()).not.toThrow();
  expect(selectedTab()).toBeUndefined();
});

it("leaves Cmd+Tab and Ctrl+Alt+Tab to the system", async () => {
  await withOpenFiles(["a.ts", "b.ts"]);
  expect(ctrlTab({ ctrlKey: false, metaKey: true })).toBe(true);
  expect(ctrlTab({ altKey: true })).toBe(true);
  expect(selectedTab()?.textContent).toContain("b.ts");
});

it("ignores the shortcut while the editor page is hidden", async () => {
  await withOpenFiles(["a.ts", "b.ts"], true);
  expect(ctrlTab()).toBe(true);
  expect(selectedTab(true)?.textContent).toContain("b.ts");
});

it("switches files from inside the code with Monaco commands on the real Ctrl key", async () => {
  await withOpenFiles(["a.ts", "b.ts", "c.ts"]);
  // jsdom reports Linux, where the physical Ctrl key is Monaco's CtrlCmd.
  // WinCtrl would be the Super key here: the bug this test is for.
  expect(commands.has(KeyMod.WinCtrl | KeyCode.Tab)).toBe(false);
  const next = commands.get(KeyMod.CtrlCmd | KeyCode.Tab);
  const previous = commands.get(KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.Tab);
  expect(next).toBeDefined();
  expect(previous).toBeDefined();

  act(() => next?.());
  await waitFor(() => expect(selectedTab()?.textContent).toContain("a.ts"));
  act(() => previous?.());
  await waitFor(() => expect(selectedTab()?.textContent).toContain("c.ts"));
});

it("names the physical Ctrl key in Monaco's terms on each OS", () => {
  // Monaco's WinCtrl is Ctrl on macOS and Super elsewhere; CtrlCmd the reverse.
  expect(
    physicalCtrl("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit"),
  ).toBe(KeyMod.WinCtrl);
  expect(physicalCtrl("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit")).toBe(
    KeyMod.CtrlCmd,
  );
  expect(physicalCtrl("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(
    KeyMod.CtrlCmd,
  );
});

it("recognises Shift+Tab by its physical key whatever the platform calls it", async () => {
  await withOpenFiles(["a.ts", "b.ts", "c.ts"]);
  // GTK names Shift+Tab ISO_Left_Tab; the physical key is still Tab.
  expect(ctrlTab({ key: "ISO_Left_Tab", code: "Tab", shiftKey: true })).toBe(
    false,
  );
  await waitFor(() => expect(selectedTab()?.textContent).toContain("b.ts"));
});
