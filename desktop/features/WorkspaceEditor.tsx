import { msg } from "../i18n";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useId,
  useMemo,
  useRef,
  useState,
  useLayoutEffect,
} from "react";
import Editor, { loader, type OnMount } from "@monaco-editor/react";
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";
import "monaco-editor/esm/vs/basic-languages/monaco.contribution";
import { isMakefile } from "./makefile";
// editor.api ships no features: without this Ctrl+F opens nothing.
import "monaco-editor/esm/vs/editor/contrib/find/browser/findController";
import "monaco-editor/esm/vs/editor/contrib/hover/browser/hoverContribution";
import "monaco-editor/esm/vs/editor/contrib/toggleTabFocusMode/browser/toggleTabFocusMode";
import EditorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  Play,
  RefreshCw,
  Save,
  Search,
  X,
} from "lucide-react";
import { desktop, errorMessage } from "../bridge";
import { displayPath, pathLabel, workspaceLabel } from "../pathLabels";
import { isLocalSource } from "../launch";
import { workspaceRelativePath } from "../model";
import { Dialog, useConfirm } from "../components/Dialog";
import type {
  Document,
  Finding,
  Workspace,
  WorkspaceDiagnostics,
} from "../types";

self.MonacoEnvironment = { getWorker: () => new EditorWorker() };
loader.config({ monaco });

/**
 * Monaco's modifier for the physical Ctrl key. Its names follow the OS:
 * `WinCtrl` is Ctrl on macOS but the Windows/Super key elsewhere, and `CtrlCmd`
 * is Ctrl elsewhere but Cmd on macOS. A shortcut on the real Ctrl key
 * everywhere needs the one that means Ctrl here.
 */
export function physicalCtrl(
  platform = globalThis.navigator?.userAgent ?? "",
): number {
  return /Mac|iPhone|iPad/.test(platform)
    ? monaco.KeyMod.WinCtrl
    : monaco.KeyMod.CtrlCmd;
}
const diagnosticOwner = "coretrace";

function findingMarkers(model: monaco.editor.ITextModel, findings: Finding[]) {
  return findings.flatMap<monaco.editor.IMarkerData>((finding) => {
    const line = finding.line;
    if (!line || line > model.getLineCount()) return [];
    const endLine = Math.max(
      line,
      Math.min(model.getLineCount(), finding.endLine ?? line),
    );
    const maxStart = model.getLineMaxColumn(line);
    const maxEnd = model.getLineMaxColumn(endLine);
    const startColumn = Math.min(
      finding.startColumn ?? (model.getLineFirstNonWhitespaceColumn(line) || 1),
      maxStart,
    );
    const endColumn = Math.min(finding.endColumn ?? maxEnd, maxEnd);
    const empty = line === endLine && endColumn <= startColumn;
    return [
      {
        startLineNumber: line,
        endLineNumber: endLine,
        startColumn:
          empty && startColumn === maxStart
            ? Math.max(1, maxStart - 1)
            : startColumn,
        endColumn: empty ? Math.min(startColumn + 1, maxEnd) : endColumn,
        message: finding.message,
        code: finding.rule || undefined,
        source: finding.tool || "CoreTrace",
        severity:
          finding.level === "error" || finding.level === "critical"
            ? monaco.MarkerSeverity.Error
            : finding.level === "warning"
              ? monaco.MarkerSeverity.Warning
              : monaco.MarkerSeverity.Info,
      },
    ];
  });
}
interface Tab extends Document {
  path: string;
  dirty: boolean;
  conflict?: boolean;
}
export interface EditorHandle {
  open: (path: string, line?: number, verified?: Document) => Promise<void>;
  hasDrafts: (path?: string) => boolean;
  saveDrafts: (path?: string) => Promise<void>;
}
interface Props {
  workspace: Workspace;
  visible?: boolean;
  onReady?: () => void;
  dirtyChanged: (dirty: boolean) => void;
  run: (path?: string) => void;
  /** Every folder open now, so the explorer shows them all at once. */
  workspaces?: Workspace[];
  /** Opens a file living in another open folder. */
  openIn?: (workspace: string, path: string) => void;
  /** Files that were open in this folder last time, and which was in front. */
  restore?: { paths: string[]; active: string };
  /** Reports which files are open, so returning to this folder finds them. */
  tabsChanged?: (paths: string[], active: string) => void;
  busy: boolean;
  diagnostics?: WorkspaceDiagnostics;
  notify: (message: string) => void;
}
const languageByExtension: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  py: "python",
  rs: "rust",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
  go: "go",
  java: "java",
  json: "json",
  md: "markdown",
  html: "html",
  css: "css",
  yaml: "yaml",
  yml: "yaml",
  sh: "shell",
  toml: "ini",
};
function language(path: string) {
  if (isMakefile(path)) return "makefile";
  return languageByExtension[path.split(".").pop() ?? ""] ?? "plaintext";
}

function Tree({
  workspace,
  path = "",
  depth = 0,
  groupId,
  select,
  selected,
  refresh,
}: {
  workspace: Workspace;
  path?: string;
  depth?: number;
  groupId?: string;
  select: (path: string) => void;
  selected: string;
  refresh: number;
}) {
  const [page, setPage] = useState<{
    offset: number;
    listing: Awaited<ReturnType<typeof desktop.files>>;
  }>();
  const [request, setRequest] = useState({ offset: 0 });
  const { offset } = request;
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const branch = useRef<HTMLDivElement>(null);
  const treeId = useId();
  const listing = page?.listing;
  const displayedOffset = page?.offset ?? 0;
  useLayoutEffect(() => {
    const tree = branch.current?.closest<HTMLElement>('[role="tree"]');
    if (!tree) return;
    if (!tree.querySelector('[role="treeitem"][tabindex="0"]')) {
      const first = tree.querySelector<HTMLElement>('[role="treeitem"]');
      if (first) first.tabIndex = 0;
    }
    tree.tabIndex = tree.querySelector('[role="treeitem"]') ? -1 : 0;
  });
  useEffect(() => {
    let active = true;
    setError("");
    void desktop
      .files(workspace.id, path, offset)
      .then((files) => {
        if (!active) return;
        if (offset > 0 && !files.entries.length) {
          setRequest({
            offset: Math.max(0, Math.floor((files.total - 1) / 100) * 100),
          });
          return;
        }
        setPage({ offset, listing: files });
      })
      .catch((e) => {
        if (active) setError(errorMessage(e));
      });
    return () => {
      active = false;
    };
  }, [workspace.id, path, refresh, request]);
  return (
    <div
      id={groupId}
      ref={branch}
      role={depth ? "group" : "tree"}
      aria-label={depth ? undefined : workspace.name}
      tabIndex={depth ? undefined : 0}
      onFocus={
        depth
          ? undefined
          : (event) => {
              const item = (event.target as HTMLElement).closest<HTMLElement>(
                '[role="treeitem"]',
              );
              if (!item) return;
              const previous = event.currentTarget.querySelector<HTMLElement>(
                '[role="treeitem"][tabindex="0"]',
              );
              if (previous) previous.tabIndex = -1;
              item.tabIndex = 0;
            }
      }
      onKeyDown={
        depth
          ? undefined
          : (event) => {
              const items = [
                ...event.currentTarget.querySelectorAll<HTMLElement>(
                  '[role="treeitem"]',
                ),
              ];
              const target = event.target as HTMLElement;
              const index = items.indexOf(target);
              const next =
                event.key === "ArrowDown"
                  ? items[index + 1]
                  : event.key === "ArrowUp"
                    ? items[index - 1]
                    : event.key === "Home"
                      ? items[0]
                      : event.key === "End"
                        ? items.at(-1)
                        : undefined;
              if (next) {
                event.preventDefault();
                next.focus();
              }
            }
      }
    >
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      {listing?.entries.map((entry, index) => (
        <div key={entry.path} role="none">
          <button
            role="treeitem"
            tabIndex={-1}
            aria-selected={selected === entry.path}
            aria-level={depth + 1}
            aria-owns={
              expanded.has(entry.path) ? `${treeId}-${index}` : undefined
            }
            className={`tree-row ${selected === entry.path ? "selected" : ""}`}
            style={{ paddingLeft: 12 + depth * 14 }}
            aria-expanded={
              entry.directory ? expanded.has(entry.path) : undefined
            }
            onKeyDown={(event) => {
              const row = event.currentTarget;
              if (event.key === "ArrowRight" && entry.directory) {
                event.preventDefault();
                if (!expanded.has(entry.path)) row.click();
                else
                  row.nextElementSibling
                    ?.querySelector<HTMLElement>('[role="treeitem"]')
                    ?.focus();
              }
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                if (entry.directory && expanded.has(entry.path)) row.click();
                else {
                  const parent =
                    row.closest('[role="group"]')?.previousElementSibling;
                  if (parent instanceof HTMLElement) parent.focus();
                }
              }
            }}
            onClick={() => {
              if (!entry.directory) {
                select(entry.path);
                return;
              }
              setExpanded((old) => {
                const next = new Set(old);
                if (next.has(entry.path)) next.delete(entry.path);
                else next.add(entry.path);
                return next;
              });
            }}
          >
            {entry.directory ? (
              <>
                {expanded.has(entry.path) ? (
                  <ChevronDown size={12} />
                ) : (
                  <ChevronRight size={12} />
                )}
                <Folder size={14} />
              </>
            ) : (
              <>
                <span className="tree-indent" />
                <FileCode2 size={14} />
              </>
            )}
            <span>{entry.name}</span>
          </button>
          {entry.directory && expanded.has(entry.path) && (
            <Tree
              workspace={workspace}
              path={entry.path}
              groupId={`${treeId}-${index}`}
              depth={depth + 1}
              select={select}
              selected={selected}
              refresh={refresh}
            />
          )}
        </div>
      ))}
      {!!listing && listing.total > 100 && (
        <div className="inline tree-pagination">
          <button
            role="treeitem"
            tabIndex={-1}
            aria-disabled={
              displayedOffset === 0 || (offset !== displayedOffset && !error)
            }
            onClick={() => {
              if (
                displayedOffset > 0 &&
                (offset === displayedOffset || error)
              ) {
                setRequest({ offset: displayedOffset - 100 });
              }
            }}
          >
            {msg("Précédent")}
          </button>
          <span role="status">
            {displayedOffset + 1}–{displayedOffset + listing.entries.length} /{" "}
            {listing.total}
          </span>
          <button
            role="treeitem"
            tabIndex={-1}
            aria-disabled={
              displayedOffset + listing.entries.length >= listing.total ||
              (offset !== displayedOffset && !error)
            }
            onClick={() => {
              if (
                displayedOffset + listing.entries.length < listing.total &&
                (offset === displayedOffset || error)
              ) {
                setRequest({ offset: displayedOffset + 100 });
              }
            }}
          >
            {msg("Suivant")}
          </button>
        </div>
      )}
    </div>
  );
}

export const WorkspaceEditor = forwardRef<EditorHandle, Props>(
  function WorkspaceEditor(
    {
      workspace,
      visible = true,
      onReady,
      workspaces,
      openIn,
      dirtyChanged,
      run,
      busy,
      diagnostics,
      notify,
      restore,
      tabsChanged,
    },
    ref,
  ) {
    const [tabs, setTabs] = useState<Tab[]>([]);
    const currentTabs = useRef(tabs);
    currentTabs.current = tabs;
    const dirtyPaths = useRef(new Set<string>());
    const savedVersions = useRef(new Map<string, number>());
    const paths = tabs.map((tab) => tab.path);
    const pathSignature = JSON.stringify(paths);
    const tabLabels = useMemo(
      () => new Map(paths.map((path) => [path, pathLabel(path, paths)])),
      [pathSignature],
    );
    const modelPath = (path: string) =>
      `file:///${workspace.id}/${path.split("/").map(encodeURIComponent).join("/")}`;
    const getModel = (path: string) =>
      monaco.editor.getModel(monaco.Uri.parse(modelPath(path)));
    const modelPaths = useRef(new Set<string>());
    useEffect(() => {
      const current = new Set(paths.map(modelPath));
      for (const uri of modelPaths.current) {
        if (!current.has(uri))
          monaco.editor?.getModel(monaco.Uri.parse(uri))?.dispose();
      }
      modelPaths.current = current;
    }, [pathSignature]);
    useEffect(
      () => () => {
        for (const uri of modelPaths.current)
          monaco.editor?.getModel(monaco.Uri.parse(uri))?.dispose();
      },
      [],
    );
    const [explorerOpen, setExplorerOpen] = useState(true);
    const [active, setActive] = useState("");
    const [refresh, setRefresh] = useState(0);
    // Folders the reader has collapsed. With several open, a long tree pushes
    // the others off the screen.
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
    const [saving, setSaving] = useState(false);
    const savingRef = useRef(false);
    const [recovery, setRecovery] = useState<{
      path: string;
      copyPath: string;
      disk?: Document;
    }>();
    const [recovering, setRecovering] = useState(false);
    const [recoveryError, setRecoveryError] = useState("");
    const startRecovery = (path: string) => {
      setRecoveryError("");
      setRecovery({ path, copyPath: `${path}.draft` });
    };
    // Finding a file by name. The listing is fetched the first time it is
    // asked for and kept for the life of this folder.
    const [quickOpen, setQuickOpen] = useState(false);
    const [indexError, setIndexError] = useState("");
    const [allFiles, setAllFiles] = useState<Awaited<
      ReturnType<typeof desktop.allFiles>
    > | null>(null);
    const quickId = useId();
    const activeOption = useRef<HTMLButtonElement>(null);
    const quickInput = useRef<HTMLInputElement>(null);
    const quickReturnFocus = useRef<HTMLElement | null>(null);
    const pendingFocus = useRef<string | null>(null);
    const [query, setQuery] = useState("");
    const [cursor, setCursorState] = useState(0);
    const cursorRef = useRef(0);
    const setCursor = (next: number) => {
      cursorRef.current = next;
      setCursorState(next);
    };
    const [quickAnnouncement, setQuickAnnouncement] = useState("");
    const quickAnnouncementTimer =
      useRef<ReturnType<typeof setTimeout>>(undefined);
    const clearQuickAnnouncement = () => {
      clearTimeout(quickAnnouncementTimer.current);
      setQuickAnnouncement("");
    };
    useEffect(
      () => () => clearTimeout(quickAnnouncementTimer.current),
      [quickOpen],
    );
    const rootRef = useRef<HTMLDivElement>(null);
    const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
    const [editorModel, setEditorModel] =
      useState<monaco.editor.ITextModel | null>(null);
    const listeners = useRef<monaco.IDisposable[]>([]);
    const disposeListeners = () => {
      for (const listener of listeners.current) listener.dispose();
      listeners.current = [];
    };
    useLayoutEffect(() => () => disposeListeners(), []);
    const pendingLine = useRef<number | null>(null);
    const confirm = useConfirm();
    const tab = tabs.find((t) => t.path === active);
    const windowsPaths = /^(?:\\\\|[a-z]:)/i.test(workspace.path);
    const findingPathKey = (path: string) =>
      windowsPaths ? path.toLowerCase() : path;
    const findingsByPath = useMemo(() => {
      const byPath = new Map<string, Finding[]>();
      for (const finding of diagnostics?.findings ?? []) {
        if (!finding.line) continue;
        try {
          const path = findingPathKey(
            workspaceRelativePath(finding.path, workspace.path),
          );
          const findings = byPath.get(path);
          if (findings) findings.push(finding);
          else byPath.set(path, [finding]);
        } catch {
          // A report may mention files outside the workspace.
        }
      }
      return byPath;
    }, [diagnostics, workspace.path]);
    const [diagnosticRefresh, refreshDiagnostics] = useState(0);
    useEffect(() => {
      if (!visible || !diagnostics) return;
      const refresh = () => refreshDiagnostics((value) => value + 1);
      const visibility = () => {
        if (document.visibilityState === "visible") refresh();
      };
      window.addEventListener("focus", refresh);
      document.addEventListener("visibilitychange", visibility);
      return () => {
        window.removeEventListener("focus", refresh);
        document.removeEventListener("visibilitychange", visibility);
      };
    }, [visible, diagnostics]);
    useLayoutEffect(() => {
      const findings = findingsByPath.get(findingPathKey(active));
      if (
        !visible ||
        !tab ||
        tab.dirty ||
        tab.conflict ||
        !editorModel ||
        editorModel !== getModel(active) ||
        !diagnostics ||
        !findings?.length
      )
        return;
      if (
        editorModel.getValue().replaceAll("\r\n", "\n") !==
        tab.content.replaceAll("\r\n", "\n")
      )
        return;
      const version = editorModel.getAlternativeVersionId();
      const { scm } = diagnostics;
      const verification = scm
        ? desktop
            .verifyFindingSource(
              workspace.id,
              active,
              scm.repository,
              scm.host,
              scm.commit,
              true,
            )
            .then((source) => source.revision === tab.revision)
        : desktop.verifyDiagnosticFile(
            workspace.id,
            diagnostics.runId,
            active,
            tab.revision,
          );
      let current = true;
      void verification
        .then((verified) => {
          if (
            current &&
            verified &&
            !editorModel.isDisposed() &&
            editor.current?.getModel() === editorModel &&
            editorModel.getAlternativeVersionId() === version
          ) {
            monaco.editor.setModelMarkers(
              editorModel,
              diagnosticOwner,
              findingMarkers(editorModel, findings),
            );
          }
        })
        .catch(() => {});
      return () => {
        current = false;
        if (!editorModel.isDisposed())
          monaco.editor.setModelMarkers(editorModel, diagnosticOwner, []);
      };
    }, [
      visible,
      tab,
      active,
      editorModel,
      diagnostics,
      findingsByPath,
      refresh,
      diagnosticRefresh,
    ]);
    const dirty = tabs.some((t) => t.dirty);
    const alive = useRef(true);
    useEffect(() => {
      alive.current = true;
      return () => {
        alive.current = false;
      };
    }, []);
    const callbacks = useRef({ tabsChanged, dirtyChanged, onReady });
    callbacks.current = { tabsChanged, dirtyChanged, onReady };
    useEffect(() => {
      callbacks.current.dirtyChanged(dirty);
    }, [dirty]);
    const openQuick = () => {
      if (quickOpen) return;
      quickReturnFocus.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setQuery("");
      setCursor(0);
      clearQuickAnnouncement();
      setIndexError("");
      setQuickOpen(true);
    };
    useEffect(() => {
      if (quickOpen && visible) quickInput.current?.focus();
    }, [quickOpen, visible]);
    const dismissQuick = () => {
      setQuickOpen(false);
      requestAnimationFrame(() => quickReturnFocus.current?.focus());
    };
    useEffect(() => {
      if (!quickOpen || allFiles !== null || indexError) return;
      let current = true;
      void desktop
        .allFiles(workspace.id)
        .then((files) => {
          if (current) setAllFiles(files);
        })
        .catch((e) => {
          if (current) setIndexError(errorMessage(e));
        });
      return () => {
        current = false;
      };
    }, [quickOpen, allFiles, indexError, refresh, workspace.id]);
    const openQuickRef = useRef(openQuick);
    openQuickRef.current = openQuick;
    useEffect(() => {
      const onKey = (event: KeyboardEvent) => {
        if (
          !(event.ctrlKey || event.metaKey) ||
          event.key.toLowerCase() !== "p"
        )
          return;
        // The editor stays mounted behind other pages; only answer when it is
        // the page in front.
        if (rootRef.current?.closest("[hidden]")) return;
        event.preventDefault();
        openQuickRef.current();
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, []);
    /** Activates the tab `step` places away in the order shown, wrapping at
        either end. With fewer than two tabs there is nowhere to go. */
    const cycleTab = (step: 1 | -1) => {
      if (tabs.length < 2) return;
      const index = tabs.findIndex((t) => t.path === active);
      const from = index < 0 ? (step > 0 ? -1 : 0) : index;
      const next = (from + step + tabs.length) % tabs.length;
      const target = tabs[next];
      if (!target) return;
      setActive(target.path);
      // Focus on the tab bar follows the selection, as with the arrow keys;
      // focus in the code or elsewhere stays where the reader left it.
      const list = rootRef.current?.querySelector('[role="tablist"]');
      if (list?.contains(document.activeElement)) {
        list.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
      }
    };
    const cycleTabRef = useRef(cycleTab);
    cycleTabRef.current = cycleTab;
    useEffect(() => {
      const onKey = (event: KeyboardEvent) => {
        // The real Ctrl key on every OS, as in VS Code and Safari: Cmd+Tab
        // belongs to macOS. When the code has focus, Monaco has already
        // answered it with the commands registered in `mounted`.
        // `code` names the physical key, whatever name the platform gives
        // Shift+Tab in `key`.
        if (
          (event.key !== "Tab" && event.code !== "Tab") ||
          !event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.defaultPrevented
        )
          return;
        // The editor stays mounted behind other pages; only answer when it is
        // the page in front.
        if (rootRef.current?.closest("[hidden]")) return;
        // Neither a tab character nor a jump to another control.
        event.preventDefault();
        cycleTabRef.current(event.shiftKey ? -1 : 1);
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, []);
    const matches = useMemo(() => {
      if (!quickOpen || !visible || !allFiles) return [];
      const needle = query.trim().toLowerCase();
      if (!needle) return allFiles.paths.slice(0, 50);
      // A name that starts with the query beats one that merely contains it,
      // which beats a match only in the folder path.
      const score = (path: string) => {
        const name = path.split("/").pop()?.toLowerCase() ?? "";
        if (path.toLowerCase() === needle) return 0;
        if (name.startsWith(needle)) return 1;
        if (name.includes(needle)) return 2;
        if (path.toLowerCase().includes(needle)) return 3;
        return -1;
      };
      return allFiles.paths
        .map((path) => [score(path), path] as const)
        .filter(([rank]) => rank >= 0)
        .sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1]))
        .slice(0, 50)
        .map(([, path]) => path);
    }, [quickOpen, visible, allFiles, query]);
    useEffect(() => {
      activeOption.current?.scrollIntoView?.({ block: "nearest" });
    }, [cursor, matches]);
    const announceQuickSelection = (delta: number) => {
      const next = Math.max(
        0,
        Math.min(cursorRef.current + delta, matches.length - 1),
      );
      if (next === cursorRef.current) return;
      setCursor(next);
      clearTimeout(quickAnnouncementTimer.current);
      // Some ATs ignore active-descendant events. Announce the final row after
      // keyboard repeat settles while keeping the combobox focus in the input.
      quickAnnouncementTimer.current = setTimeout(
        () => setQuickAnnouncement(matches[next] ?? ""),
        200,
      );
    };
    const directPath = query.trim().replaceAll("\\", "/");
    const focusEditor = (path: string) => {
      const instance = editor.current;
      if (!instance || instance.getModel() !== getModel(path)) return;
      instance.focus();
      pendingFocus.current = null;
    };
    const chooseQuick = (path: string) => {
      pendingFocus.current = path;
      setQuickOpen(false);
      void open(path)
        .then(() => requestAnimationFrame(() => focusEditor(path)))
        .catch((e) => {
          pendingFocus.current = null;
          quickReturnFocus.current?.focus();
          notify(errorMessage(e));
        });
    };
    const reveal = (path: string, line: number) => {
      const instance = editor.current;
      if (!instance || instance.getModel() !== getModel(path)) return;
      instance.revealLineInCenter(line);
      instance.setPosition({ lineNumber: line, column: 1 });
      instance.focus();
      pendingLine.current = null;
    };
    const openFile = async (
      path: string,
      line?: number,
      verified?: Document,
    ) => {
      // Native resolution is authoritative; never accept a report's absolute URI as a workspace path.
      const tab = currentTabs.current.find((entry) => entry.path === path);
      if (verified) {
        const content = getModel(path)?.getValue() ?? tab?.content;
        if (
          dirtyPaths.current.has(path) ||
          (tab && tab.revision !== verified.revision) ||
          (content !== undefined &&
            content.replace(/\r\n/g, "\n") !==
              verified.content.replace(/\r\n/g, "\n"))
        ) {
          throw new Error(
            msg(
              "L’onglet affiche une autre révision. Fermez ou rechargez le fichier, puis réessayez.",
            ),
          );
        }
      }
      if (!tab) {
        const doc = verified ?? (await desktop.read(workspace.id, path));
        if (!alive.current) return;
        setTabs((previous) => {
          if (!previous.some((entry) => entry.path === path)) {
            return [...previous, { ...doc, path, dirty: false }];
          }
          // Restoration may have queued the tab without rendering it yet.
          return verified
            ? previous.map((entry) =>
                entry.path === path && !entry.dirty
                  ? { ...entry, ...verified, conflict: false }
                  : entry,
              )
            : previous;
        });
      }
      setActive(path);
      if (line) {
        pendingLine.current = line;
        if (active === path && visible) {
          reveal(path, line);
        }
      }
    };

    // Reopen what was open in this folder. The content comes from disk, so a
    // file changed elsewhere since is the file that appears.
    const initialRestore = useRef(restore);
    const restoreInFlight = useRef<Promise<void> | null>(null);
    const [restoringTabs, setRestoringTabs] = useState(
      !!initialRestore.current?.paths.length,
    );
    useEffect(() => {
      if (!restoreInFlight.current) {
        restoreInFlight.current = (async () => {
          const saved = initialRestore.current;
          if (!saved) return;
          let last = "";
          for (const path of saved.paths) {
            try {
              await openFile(path);
              last = path;
            } catch {
              // Missing files are skipped, including a missing previous active tab.
            }
          }
          if (
            saved.active &&
            saved.active !== last &&
            saved.paths.includes(saved.active)
          ) {
            try {
              await openFile(saved.active);
            } catch {
              // Keep the last successfully opened tab active.
            }
          }
        })().finally(() => {
          if (alive.current) setRestoringTabs(false);
        });
      }
      callbacks.current.onReady?.();
    }, []);
    useEffect(() => {
      if (!restoringTabs) callbacks.current.tabsChanged?.(paths, active);
    }, [pathSignature, active, restoringTabs]);
    const open = async (path: string, line?: number, verified?: Document) => {
      if (restoreInFlight.current) await restoreInFlight.current;
      await openFile(path, line, verified);
    };
    useEffect(() => {
      if (visible && pendingLine.current) {
        const line = pendingLine.current;
        requestAnimationFrame(() => {
          if (pendingLine.current === line && activePath.current === active)
            reveal(active, line);
        });
      }
    }, [active, visible]);
    const persist = async (target: Tab) => {
      if (savingRef.current)
        throw new Error(msg("Un enregistrement est déjà en cours."));
      savingRef.current = true;
      setSaving(true);
      try {
        const model = getModel(target.path);
        const version = model?.getAlternativeVersionId();
        const result = await desktop.save(
          workspace.id,
          target.path,
          model?.getValue() ?? target.content,
          target.revision,
        );
        if (alive.current) {
          const dirty = model?.getAlternativeVersionId() !== version;
          if (version !== undefined)
            savedVersions.current.set(target.path, version);
          if (dirty) dirtyPaths.current.add(target.path);
          else dirtyPaths.current.delete(target.path);
          setTabs((previous) =>
            previous.map((t) =>
              t.path === target.path
                ? { ...t, ...result, conflict: false, dirty }
                : t,
            ),
          );
        }
      } catch (error) {
        if (
          errorMessage(error).includes("FILE_CONFLICT") ||
          /File changed (on disk|while saving)/.test(errorMessage(error))
        ) {
          setTabs((previous) =>
            previous.map((t) =>
              t.path === target.path ? { ...t, conflict: true } : t,
            ),
          );
          setActive(target.path);
        }
        throw error;
      } finally {
        savingRef.current = false;
        if (alive.current) setSaving(false);
      }
    };
    const save = async () => {
      if (!tab?.dirty || savingRef.current) return;
      try {
        await persist(tab);
      } catch (e) {
        notify(errorMessage(e).replace("FILE_CONFLICT: ", ""));
      }
    };
    const recover = async (action: "compare" | "copy" | "reload") => {
      if (!recovery || recovering) return;
      const target = tabs.find((t) => t.path === recovery.path);
      if (!target) return;
      setRecovering(true);
      setRecoveryError("");
      try {
        if (action === "copy") {
          await desktop.saveCopy(
            workspace.id,
            recovery.copyPath.trim().replaceAll("\\", "/"),
            getModel(target.path)?.getValue() ?? target.content,
          );
          setRefresh((old) => old + 1);
          setAllFiles(null);
          setRecovery(undefined);
          notify(msg("Copie du brouillon enregistrée."));
        } else {
          const disk = await desktop.read(workspace.id, target.path);
          if (action === "compare") {
            setRecovery({ ...recovery, disk });
          } else {
            const model = getModel(target.path);
            if (model) {
              model.setValue(disk.content);
              savedVersions.current.set(
                target.path,
                model.getAlternativeVersionId(),
              );
            }
            dirtyPaths.current.delete(target.path);
            setTabs((old) =>
              old.map((t) =>
                t.path === target.path
                  ? { ...t, ...disk, dirty: false, conflict: false }
                  : t,
              ),
            );
            setRecovery(undefined);
          }
        }
      } catch (error) {
        setRecoveryError(errorMessage(error));
      } finally {
        setRecovering(false);
      }
    };
    const activePath = useRef(active);
    activePath.current = active;
    const trackModel = (instance: monaco.editor.IStandaloneCodeEditor) => {
      disposeListeners();
      const checkpoint = () => {
        const path = activePath.current;
        const model = instance.getModel();
        setEditorModel(model);
        if (
          path &&
          model &&
          model === getModel(path) &&
          !savedVersions.current.has(path)
        ) {
          savedVersions.current.set(path, model.getAlternativeVersionId());
        }
      };
      checkpoint();
      listeners.current = [
        instance.onDidChangeModel(checkpoint),
        instance.onDidChangeModelContent(() => {
          const path = activePath.current;
          const model = instance.getModel();
          if (!model || !path || model !== getModel(path)) return;
          const dirty =
            model.getAlternativeVersionId() !== savedVersions.current.get(path);
          if (dirty && dirty !== dirtyPaths.current.has(path))
            monaco.editor.setModelMarkers(model, diagnosticOwner, []);
          if (dirty === dirtyPaths.current.has(path)) return;
          if (dirty) dirtyPaths.current.add(path);
          else dirtyPaths.current.delete(path);
          setTabs((previous) =>
            previous.map((t) => (t.path === path ? { ...t, dirty } : t)),
          );
        }),
      ];
    };
    const mounted: OnMount = (instance) => {
      editor.current = instance;
      trackModel(instance);
      // Keys typed in the code reach Monaco first, and it would insert a tab.
      const ctrl = physicalCtrl();
      instance.addCommand(ctrl | monaco.KeyCode.Tab, () =>
        cycleTabRef.current(1),
      );
      instance.addCommand(ctrl | monaco.KeyMod.Shift | monaco.KeyCode.Tab, () =>
        cycleTabRef.current(-1),
      );
      if (visible && pendingLine.current) {
        reveal(activePath.current, pendingLine.current);
      }
      if (visible && pendingFocus.current === activePath.current)
        focusEditor(activePath.current);
    };
    const close = async (path: string) => {
      const closing = tabs.find((t) => t.path === path);
      if (!closing || savingRef.current) return;
      if (
        closing.dirty &&
        !(await confirm(
          msg("Abandonner les modifications ?"),
          msg("{0} contient des modifications non enregistrées.", path),
          msg("Abandonner"),
        ))
      )
        return;
      savedVersions.current.delete(path);
      dirtyPaths.current.delete(path);
      setTabs((previous) => previous.filter((t) => t.path !== path));
      if (active === path)
        setActive(tabs.find((t) => t.path !== path)?.path ?? "");
    };
    const saveDrafts = async (path?: string) => {
      for (const t of tabs) {
        if ((path && t.path !== path) || !t.dirty) continue;
        await persist(t);
      }
    };
    useImperativeHandle(ref, () => ({
      open,
      hasDrafts: (path) =>
        path ? dirtyPaths.current.has(path) : dirtyPaths.current.size > 0,
      saveDrafts,
    }));
    useEffect(() => {
      if (visible && active) {
        rootRef.current
          ?.querySelector('[role="tab"][aria-selected="true"]')
          ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
    }, [active, visible]);
    const roots = workspaces?.length ? workspaces : [workspace];
    return (
      <div
        className={`ide ${explorerOpen ? "" : "explorer-closed"}`}
        ref={rootRef}
        onKeyDownCapture={(event) => {
          if (
            !visible ||
            !(event.ctrlKey || event.metaKey) ||
            event.altKey ||
            event.key.toLowerCase() !== "s"
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          void save();
        }}
      >
        <aside
          className="file-explorer"
          id={`${quickId}-explorer`}
          hidden={!explorerOpen}
        >
          {visible &&
            explorerOpen &&
            roots.map((w) => (
              <section
                key={w.id}
                className={`explorer-root${w.id === workspace.id ? " active-root" : ""}`}
              >
                <div className="explorer-heading">
                  <button
                    className="explorer-toggle"
                    aria-expanded={!collapsed[w.id]}
                    aria-label={`${collapsed[w.id] ? msg("Déplier") : msg("Replier")} ${workspaceLabel(w, roots)}`}
                    onClick={() =>
                      setCollapsed((all) => ({ ...all, [w.id]: !all[w.id] }))
                    }
                  >
                    {collapsed[w.id] ? (
                      <ChevronRight size={14} />
                    ) : (
                      <ChevronDown size={14} />
                    )}
                    <span
                      className={w.id === workspace.id ? "current" : undefined}
                      aria-current={w.id === workspace.id ? "true" : undefined}
                    >
                      <FolderOpen size={14} />
                      <span
                        className="explorer-name"
                        title={displayPath(w.path)}
                      >
                        {workspaceLabel(w, roots)}
                      </span>
                      {w.id === workspace.id && (
                        <span className="sr-only">{msg("Projet actif")}</span>
                      )}
                    </span>
                  </button>
                  {w.id === workspace.id && (
                    <button
                      className="icon"
                      aria-label={msg("Actualiser les fichiers")}
                      onClick={() => {
                        setAllFiles(null);
                        setIndexError("");
                        setRefresh((n) => n + 1);
                      }}
                    >
                      <RefreshCw size={14} />
                    </button>
                  )}
                </div>
                {!collapsed[w.id] && (
                  <Tree
                    workspace={w}
                    select={(path) => {
                      if (w.id === workspace.id) {
                        void open(path).catch((e) => notify(errorMessage(e)));
                      } else {
                        openIn?.(w.id, path);
                      }
                    }}
                    selected={w.id === workspace.id ? active : ""}
                    refresh={refresh}
                  />
                )}
              </section>
            ))}
        </aside>
        <section className="editor-area">
          <div className="editor-toolbar workspace-toolbar">
            <button
              type="button"
              className="icon"
              aria-expanded={explorerOpen}
              aria-controls={`${quickId}-explorer`}
              aria-label={
                explorerOpen
                  ? msg("Masquer l’explorateur")
                  : msg("Afficher l’explorateur")
              }
              onClick={() => setExplorerOpen((open) => !open)}
            >
              <FolderOpen size={16} />
            </button>
            {tab?.conflict && (
              <>
                <span className="sr-only" role="alert">
                  {msg(
                    "Le fichier a changé sur le disque. Votre brouillon est conservé.",
                  )}
                </span>
                <button
                  type="button"
                  className="conflict-action"
                  onClick={() => startRecovery(tab.path)}
                >
                  {msg("Résoudre le conflit")}
                </button>
              </>
            )}
            <div className="grow" />
            <button
              type="button"
              disabled={saving || !tab?.dirty}
              aria-keyshortcuts="Control+S Meta+S"
              onClick={() => void save()}
            >
              <Save size={14} />
              {saving ? msg("Enregistrement…") : msg("Enregistrer")}
            </button>
            <button
              className="primary"
              disabled={busy || saving}
              onClick={() =>
                run(tab && isLocalSource(tab.path) ? tab.path : undefined)
              }
            >
              <Play size={14} />
              {msg(" Analyser")}
            </button>
          </div>
          <div
            className="editor-tabs"
            role="tablist"
            aria-label={msg("Fichiers ouverts")}
          >
            {tabs.map((t) => (
              <div
                className={`editor-tab ${t.path === active ? "active" : ""}`}
                key={t.path}
              >
                <button
                  role="tab"
                  tabIndex={t.path === active ? 0 : -1}
                  aria-selected={t.path === active}
                  onKeyDown={(event) => {
                    const index = tabs.findIndex(
                      (item) => item.path === t.path,
                    );
                    const next =
                      event.key === "ArrowRight"
                        ? (index + 1) % tabs.length
                        : event.key === "ArrowLeft"
                          ? (index + tabs.length - 1) % tabs.length
                          : event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? tabs.length - 1
                              : -1;
                    // -1 (another key) has no tab either.
                    const tab = tabs[next];
                    if (!tab) return;
                    event.preventDefault();
                    setActive(tab.path);
                    rootRef.current
                      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                      [next]?.focus();
                  }}
                  title={t.path}
                  onClick={() => setActive(t.path)}
                >
                  <FileCode2 size={14} />
                  {tabLabels.get(t.path)}
                  {t.dirty && (
                    <span className="dirty-dot" aria-label={msg("Modifié")} />
                  )}
                  {t.conflict && (
                    <span className="error" aria-label={msg("Conflit")}>
                      !
                    </span>
                  )}
                </button>
                <button
                  className="icon"
                  aria-label={msg("Fermer {0}", t.path)}
                  onClick={() => void close(t.path)}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
          {tab ? (
            <>
              <Editor
                path={modelPath(tab.path)}
                language={language(tab.path)}
                defaultValue={tab.content}
                keepCurrentModel
                theme="vs-dark"
                onMount={mounted}
                options={{
                  ariaLabel: msg(
                    "Éditeur de {0}. {1} pour déplacer le focus avec Tab.",
                    tab.path,
                    navigator.userAgent.includes("Macintosh")
                      ? msg("Ctrl+Maj+M")
                      : "Ctrl+M",
                  ),
                  automaticLayout: true,
                  fontSize: 13,
                  fontFamily: "'Cascadia Code', 'Consolas', monospace",
                  minimap: { enabled: false },
                  padding: { top: 18 },
                  scrollBeyondLastLine: false,
                  smoothScrolling: true,
                }}
              />
              <div className="editor-status">
                <span>{language(tab.path)} · UTF-8</span>
                <span>
                  {msg(
                    "Ctrl/Cmd + S : enregistrer · Ctrl/Cmd + P : ouvrir un fichier · Ctrl/Cmd + F : rechercher",
                  )}
                </span>
              </div>
            </>
          ) : (
            <div className="empty centered">
              <FileCode2 size={36} />
              <p>
                {msg(
                  "Choisissez un fichier dans l’explorateur, ou Ctrl+P pour le nommer.",
                )}
              </p>
              <span className="small muted">{displayPath(workspace.path)}</span>
            </div>
          )}
        </section>
        {visible && recovery && (
          <Dialog
            title={msg("Résoudre le conflit")}
            close={() => {
              if (!recovering) setRecovery(undefined);
            }}
          >
            <p>{recovery.path}</p>
            {recoveryError && (
              <p className="error" role="alert">
                {recoveryError}
              </p>
            )}
            {recovery.disk && (
              <div className="conflict-comparison">
                <label>
                  {msg("Sur le disque")}
                  <textarea readOnly value={recovery.disk.content} />
                </label>
                <label>
                  {msg("Votre brouillon")}
                  <textarea
                    readOnly
                    value={getModel(recovery.path)?.getValue() ?? ""}
                  />
                </label>
              </div>
            )}
            <label>
              {msg("Chemin relatif de la copie")}
              <input
                value={recovery.copyPath}
                onChange={(event) => {
                  setRecovery({ ...recovery, copyPath: event.target.value });
                }}
              />
            </label>
            <footer>
              <button
                disabled={recovering}
                onClick={() => setRecovery(undefined)}
              >
                {msg("Annuler")}
              </button>
              <button
                disabled={recovering}
                onClick={() => void recover("compare")}
              >
                {msg("Comparer")}
              </button>
              <button
                disabled={recovering || !recovery.copyPath.trim()}
                onClick={() => void recover("copy")}
              >
                {msg("Enregistrer une copie")}
              </button>
              <button
                disabled={recovering}
                onClick={() => void recover("reload")}
              >
                {msg("Recharger et abandonner le brouillon")}
              </button>
            </footer>
          </Dialog>
        )}
        {quickOpen && visible && (
          <Dialog title={msg("Ouvrir un fichier")} close={dismissQuick}>
            <label className="search">
              <Search size={15} />
              <input
                ref={quickInput}
                role="combobox"
                aria-label={msg("Nom du fichier")}
                aria-controls={quickId}
                aria-expanded="true"
                aria-autocomplete="list"
                aria-activedescendant={
                  matches[cursor] ? `${quickId}-${cursor}` : undefined
                }
                placeholder={msg("Nom ou chemin…")}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setCursor(0);
                  clearQuickAnnouncement();
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    announceQuickSelection(1);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    announceQuickSelection(-1);
                  } else if (
                    e.key === "Enter" &&
                    (matches[cursor] || directPath)
                  ) {
                    e.preventDefault();
                    chooseQuick(matches[cursor] ?? directPath);
                  }
                }}
              />
              {query && (
                <button
                  onClick={() => {
                    setQuery("");
                    setCursor(0);
                    clearQuickAnnouncement();
                    quickInput.current?.focus();
                  }}
                >
                  {msg("Effacer")}
                </button>
              )}
            </label>
            <span
              className="sr-only"
              role="status"
              aria-label={msg("Fichier sélectionné")}
            >
              {quickAnnouncement}
            </span>
            {allFiles?.partial && (
              <p role="status" className="muted small">
                {msg(
                  "Index partiel. Vous pouvez ouvrir un chemin relatif directement.",
                )}
              </p>
            )}
            {directPath && !matches.includes(directPath) && (
              <button onClick={() => chooseQuick(directPath)}>
                {msg("Ouvrir ")}
                {directPath}
              </button>
            )}
            <div
              id={quickId}
              className="quick-open"
              role="listbox"
              aria-label={msg("Fichiers")}
            >
              {indexError ? (
                <p role="alert">
                  {indexError}{" "}
                  <button onClick={() => setIndexError("")}>
                    {msg("Réessayer")}
                  </button>
                </p>
              ) : allFiles === null ? (
                <p role="status" className="muted small">
                  {msg("Lecture du dossier…")}
                </p>
              ) : matches.length === 0 ? (
                <p className="muted small">
                  {msg("Aucun fichier ne correspond.")}
                </p>
              ) : (
                matches.map((path, i) => (
                  <button
                    key={path}
                    id={`${quickId}-${i}`}
                    ref={i === cursor ? activeOption : undefined}
                    tabIndex={-1}
                    role="option"
                    aria-label={path}
                    aria-selected={i === cursor}
                    className={i === cursor ? "selected" : ""}
                    onMouseEnter={() => setCursor(i)}
                    onClick={() => chooseQuick(path)}
                  >
                    <FileCode2 size={14} />
                    <strong>{path.split("/").pop()}</strong>
                    <span className="muted small">{path}</span>
                  </button>
                ))
              )}
            </div>
          </Dialog>
        )}
      </div>
    );
  },
);
