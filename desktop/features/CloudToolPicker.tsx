import { msg } from "../i18n";
import { useEffect, useMemo, useState } from "react";
import { desktop } from "../bridge";
import { defaultTools, languagesOf, planFor } from "../cloudTools";
import type { Plan, Tool, Workspace } from "../types";

export type ToolSelection = {
  /** The ids that will run, in the order the platform lists them. */
  selected: string[];
  /** What the platform would have chosen for this folder on its own. */
  defaults: string[];
  /** Whether the reader's choice differs from the defaults, or is empty. */
  edited: boolean;
  /** False while the folder's files are still being listed: the defaults are
      not known yet, so a click then would replace them instead of adjusting. */
  ready: boolean;
  /** What to send to `startCloudRun`: nothing while the selection is the
      defaults, so the platform chooses exactly as it did before the reader
      could; the chosen ids once they differ. */
  request: string[];
  toggle: (id: string) => void;
};

/** Where the last choice for a folder is kept. Workspace ids are new each
    time a folder is opened, so the folder's path names it. */
const storageKey = (path: string) => `coretrace.cloudTools:${path}`;

/** The tools last chosen for this folder, or null when none were. Storage can
    be blocked or wiped; then the defaults apply, as on a first run. */
function recall(path: string): string[] | null {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey(path)) ?? "null");
    return Array.isArray(stored) && stored.every((id) => typeof id === "string")
      ? stored
      : null;
  } catch {
    return null;
  }
}

function remember(path: string, chosen: string[] | null) {
  try {
    if (chosen) localStorage.setItem(storageKey(path), JSON.stringify(chosen));
    else localStorage.removeItem(storageKey(path));
  } catch {
    // Not remembered: the next run of this folder starts from the defaults.
  }
}

/**
 * The tools a cloud run of this folder will use. Until the reader touches the
 * list it follows the defaults, which change as the folder's files and the
 * organisation's catalogue arrive; once they have chosen, it is theirs, and it
 * is still theirs the next time they analyse this folder.
 */
export function useToolSelection(
  workspace: Pick<Workspace, "id" | "path">,
  tools: readonly Tool[],
  scope = "",
): ToolSelection {
  const { id: workspaceId, path } = workspace;
  const preference = scope ? JSON.stringify([scope, path]) : path;
  // Null while the folder is being listed.
  const [languages, setLanguages] = useState<string[] | null>([]);
  const [chosen, setChosen] = useState<string[] | null>(() =>
    recall(preference),
  );

  const needsLanguageDetection = tools.some((tool) => tool.entitled);
  useEffect(() => {
    let current = true;
    setChosen(recall(preference));
    if (!needsLanguageDetection) {
      setLanguages([]);
      return;
    }
    setLanguages(null);
    // Without the file list nothing is preselected and the reader picks by
    // hand: a listing that fails is no reason to refuse the run.
    Promise.resolve()
      .then(() => desktop.allFiles(workspaceId))
      .then(
        (files) => languagesOf(files.paths),
        (): string[] => [],
      )
      .then((found) => {
        if (current) setLanguages(found);
      });
    return () => {
      current = false;
    };
  }, [workspaceId, preference, needsLanguageDetection]);

  const defaults = useMemo(
    () => defaultTools(tools, languages ?? []),
    [tools, languages],
  );
  // A remembered choice can name tools the plan has since lost, or that left
  // the catalogue: only what can run now is selected, in the platform's order.
  const selected = useMemo(() => {
    if (!chosen) return defaults;
    const available = tools
      .filter((t) => t.entitled && chosen.includes(t.id))
      .map((t) => t.id);
    // A revoked plan may leave no remembered tool. A deliberate empty choice still blocks launch.
    return chosen.length > 0 && available.length === 0 ? defaults : available;
  }, [chosen, tools, defaults]);
  // Both lists follow the platform's order, so equal sets are equal arrays.
  // An emptied list is a choice even where nothing was preselected: sending
  // no ids would hand the run back to the platform, which picks its own tools.
  const edited =
    chosen !== null && (selected.length === 0 || !sameIds(selected, defaults));

  return {
    selected,
    defaults,
    edited,
    ready: languages !== null,
    request: edited ? selected : [],
    toggle: (id) => {
      const ticked = selected.includes(id)
        ? selected.filter((x) => x !== id)
        : [...selected, id];
      // Keep the platform's order, whatever order the reader ticked them in.
      const next = tools.map((t) => t.id).filter((t) => ticked.includes(t));
      // Back to the defaults is no choice at all: forget it, so the folder
      // follows the defaults again when the plan or the files change. An
      // empty list is kept, so the launch stays blocked until a tool is ticked.
      const own = next.length > 0 && sameIds(next, defaults) ? null : next;
      setChosen(own);
      remember(preference, own);
    },
  };
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * Every tool of the catalogue, with the ones the plan does not include shown
 * but locked: hiding them would leave the reader not knowing they exist.
 */
export function CloudToolPicker({
  tools,
  plans,
  selection,
  disabled,
}: {
  tools: readonly Tool[];
  /** Every plan, cheapest first; empty when they could not be read. */
  plans: readonly Plan[];
  selection: ToolSelection;
  disabled?: boolean;
}) {
  if (tools.length === 0) return null;
  return (
    <fieldset
      className="tool-picker"
      disabled={disabled || !selection.ready}
      aria-busy={!selection.ready}
    >
      <legend>{msg("Outils")}</legend>
      {tools.map((tool) => (
        <label key={tool.id} className="checkbox">
          <input
            type="checkbox"
            disabled={!tool.entitled}
            checked={tool.entitled && selection.selected.includes(tool.id)}
            onChange={() => selection.toggle(tool.id)}
          />
          {tool.id}{" "}
          {tool.entitled ? (
            <span className="muted small">{tool.languages.join(", ")}</span>
          ) : (
            <span className="muted small">
              {locked(tool.required_entitlement, plans)}
            </span>
          )}
        </label>
      ))}
      {selection.edited && selection.selected.length === 0 && (
        <p className="muted small">
          {msg("Choisissez au moins un outil pour lancer l’analyse.")}
        </p>
      )}
    </fieldset>
  );
}

/** Why a tool is locked, naming the plan that unlocks it when one is known.
    An entitlement is a feature id, never something to show the reader. */
function locked(entitlement: string, plans: readonly Plan[]): string {
  const plan = planFor(entitlement, plans);
  // The platform names plans as ids ("pro"); the reader reads them as names.
  return plan
    ? msg(
        "Inclus dans l’offre {0}{1}",
        plan.charAt(0).toUpperCase(),
        plan.slice(1),
      )
    : msg("Non inclus dans votre offre");
}
