import { displayPath } from "../pathLabels";
import { msg } from "../i18n";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CloudRun } from "./CloudRun";
import { describeLocalRun } from "../localRunStatus";
import {
  ArrowLeft,
  FileCode2,
  LoaderCircle,
  Play,
  Search,
  Square,
  Send,
} from "lucide-react";
import { desktop, errorMessage } from "../bridge";
import { useConfirm } from "../components/Dialog";
import { billed, date, duration, number, terminal } from "../model";
import type { CloudModel } from "../useCloud";
import type { CloudRunModel } from "../useCloudRun";
import type {
  Finding,
  FindingSource,
  SourceExcerpt,
  Job,
  LocalFolderProgress,
  LocalResult,
  LocalRun,
  Repository,
  Workspace,
} from "../types";
import { CloudResourceNotice, JobHistory } from "./Dashboard";
import { HistoryRows } from "./HistoryRows";
import { JobOutcomeBadge, LocalOutcomeBadge } from "./RunOutcome";
import { ReportCache } from "../reportCache";
import { ReportParser } from "../reportParser";
import { ReportDialog } from "./ReportDialog";

/** The first line of a tool's output that looks like the reason it stopped. */
function firstProblem(local: LocalResult): string | undefined {
  const lines = [local.stderr ?? "", local.stdout ?? ""]
    .join("\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) =>
    /error|fatal|not found|cannot|failed/i.test(line),
  );
}

/** Section titles when the findings are grouped by severity. */
const GROUP = {
  error: "Erreurs",
  warning: "Avertissements",
  note: "Notes",
  info: "Informations",
  other: "Autres",
} as const;
type Level = keyof typeof GROUP;
const isLevel = (level: string): level is Level => Object.hasOwn(GROUP, level);

const FINDINGS_PER_PAGE = 50;

const retentionReason = {
  sizeLimit: "Le rapport dépassait la limite de taille de l’historique.",
  retentionBudget: "Le quota de stockage de l’historique a été atteint.",
  storageError: "L’enregistrement du rapport a échoué.",
};

type RunReport =
  | { kind: "loading" }
  | { kind: "absent" }
  | { kind: "valid"; findings: Finding[] }
  | { kind: "unavailable" | "unreadable"; reason: string };

/** The letter and colour a level gets, as the web application shows them. */
const MARK: Record<string, { letter: string; label: string }> = {
  error: { letter: "E", label: "Erreur" },
  warning: { letter: "W", label: "Avertissement" },
  note: { letter: "N", label: "Note" },
  info: { letter: "N", label: "Information" },
};

type SourcePreview =
  | { kind: "loading" }
  | { kind: "ready"; excerpt: SourceExcerpt }
  | { kind: "unavailable"; reason: string };

type FindingPreview = (
  path: string,
  line: number,
  source: FindingSource,
) => Promise<SourceExcerpt>;
type LinkUpload = (
  path: string,
  line: number,
  source: Extract<FindingSource, { kind: "upload" }>,
  useActive: boolean,
) => Promise<SourceExcerpt | null>;

type FindingsView = {
  search: string;
  severity: string;
  tool: string;
  page: number;
  selected: string;
  preview?: SourcePreview;
};

const defaultView = (): FindingsView => ({
  search: "",
  severity: "",
  tool: "",
  page: 0,
  selected: "",
});

function findingKey(finding: Finding): string {
  return (
    finding.id ??
    JSON.stringify([
      finding.tool,
      finding.path,
      finding.line,
      finding.rule,
      finding.message,
    ])
  );
}

export function Findings({
  findings,
  open,
  preview,
  linkFolder,
  workspaceName,
  loading = false,
  view,
  restoreFocus = 0,
  restorePosition,
}: {
  findings: Finding[];
  open: (path: string, line: number) => void;
  preview?: (path: string, line: number) => Promise<SourceExcerpt>;
  linkFolder?: (
    path: string,
    line: number,
    useActive: boolean,
  ) => Promise<SourceExcerpt | null>;
  workspaceName?: string;
  /** Reports are fetched per run; placeholders stand in until they arrive. */
  loading?: boolean;
  view?: FindingsView;
  restoreFocus?: number;
  restorePosition?: () => void;
}) {
  const [filters, setFilters] = useState(() =>
    view
      ? {
          ...view,
          preview: undefined,
        }
      : defaultView(),
  );
  const { search, severity, tool, page, selected } = filters;
  const filterRef = useRef(filters);
  filterRef.current = filters;
  const previewRequest = useRef(0);
  const restorePreview = useRef(view?.selected);
  useEffect(
    () => () => {
      previewRequest.current++;
      restorePreview.current = filterRef.current.selected;
    },
    [],
  );
  const selectionAnchor = useRef<{ element: HTMLElement; top: number } | null>(
    null,
  );
  const lastList = useRef({ findings, selectedVisible: false });
  useLayoutEffect(() => {
    const anchor = selectionAnchor.current;
    selectionAnchor.current = null;
    const container = section.current?.closest(".main-content");
    if (anchor && container && anchor.element.isConnected) {
      container.scrollTop +=
        anchor.element.getBoundingClientRect().top - anchor.top;
    }
  }, [selected]);
  const section = useRef<HTMLElement>(null);
  const restored = useRef(0);
  const tools = useMemo(
    () =>
      [...new Set(findings.flatMap((f) => (f.tool ? [f.tool] : [])))].sort(),
    [findings],
  );
  const update = (patch: Partial<FindingsView>) => {
    const next = { ...filterRef.current, ...patch };
    filterRef.current = next;
    if (view) Object.assign(view, next);
    setFilters(next);
  };
  const inspect = (finding: Finding, key: string) => {
    if (!finding.line) return;
    if (!preview) {
      update({ selected: key });
      open(finding.path, finding.line);
      return;
    }
    const request = ++previewRequest.current;
    update({ selected: key, preview: { kind: "loading" } });
    void preview(finding.path, finding.line).then(
      (excerpt) => {
        if (request === previewRequest.current)
          update({ preview: { kind: "ready", excerpt } });
      },
      (error) => {
        if (request === previewRequest.current)
          update({
            preview: { kind: "unavailable", reason: errorMessage(error) },
          });
      },
    );
  };
  // A file can change in the editor while the report is off screen.
  useEffect(() => {
    const key = restorePreview.current;
    if (!key || !preview) return;
    if (key !== selected) {
      restorePreview.current = undefined;
      return;
    }
    const finding = findings.find((item) => findingKey(item) === key);
    if (finding) {
      restorePreview.current = undefined;
      inspect(finding, key);
    }
  }, [findings, selected, preview]);
  const associate = async (finding: Finding, useActive: boolean) => {
    if (!linkFolder || !finding.line) return;
    const request = ++previewRequest.current;
    const previous = filterRef.current.preview;
    update({ preview: { kind: "loading" } });
    try {
      const excerpt = await linkFolder(finding.path, finding.line, useActive);
      if (request === previewRequest.current)
        update({ preview: excerpt ? { kind: "ready", excerpt } : previous });
    } catch (error) {
      if (request === previewRequest.current)
        update({
          preview: { kind: "unavailable", reason: errorMessage(error) },
        });
    }
  };
  const query = search.trim().toLowerCase();
  const { groups, matchCount } = useMemo(() => {
    const bySeverity = new Map<Level, Finding[]>(
      Object.keys(GROUP)
        .filter(isLevel)
        .map((level) => [level, []]),
    );
    const other: Finding[] = [];
    bySeverity.set("other", other);
    for (const finding of findings) {
      const group = isLevel(finding.level) ? finding.level : "other";
      if ((severity && group !== severity) || (tool && finding.tool !== tool))
        continue;
      if (
        query &&
        !`${finding.message} ${finding.rule} ${finding.path}`
          .toLowerCase()
          .includes(query)
      ) {
        continue;
      }
      (bySeverity.get(group) ?? other).push(finding);
    }
    let count = 0;
    const groups = Array.from(bySeverity, ([level, findings]) => {
      const start = count;
      count += findings.length;
      return { level, findings, start };
    });
    return { groups, matchCount: count };
  }, [findings, query, severity, tool]);

  const lastPage = Math.max(0, Math.ceil(matchCount / FINDINGS_PER_PAGE) - 1);
  const currentPage = Math.min(page, lastPage);
  const start = currentPage * FINDINGS_PER_PAGE;
  const end = Math.min(start + FINDINGS_PER_PAGE, matchCount);
  useLayoutEffect(() => {
    const selectedVisible = !!section.current?.querySelector(
      '[data-selected="true"]',
    );
    const previous = lastList.current;
    lastList.current = { findings, selectedVisible };
    if (
      previous.findings === findings ||
      !previous.selectedVisible ||
      selectedVisible
    )
      return;
    for (const group of groups) {
      const row = group.findings.findIndex(
        (finding) => findingKey(finding) === selected,
      );
      if (row === -1) continue;
      const selectedPage = Math.floor((group.start + row) / FINDINGS_PER_PAGE);
      if (selectedPage !== currentPage) update({ page: selectedPage });
      break;
    }
  }, [findings, groups, currentPage, selected]);
  useEffect(() => {
    if (!restoreFocus || restored.current === restoreFocus || !selected) return;
    const target = section.current?.querySelector<HTMLButtonElement>(
      '[data-selected="true"]',
    );
    if (target) {
      restored.current = restoreFocus;
      target.focus({ preventScroll: true });
      restorePosition?.();
      return;
    }
    for (const group of groups) {
      const row = group.findings.findIndex(
        (finding) => findingKey(finding) === selected,
      );
      if (row === -1) continue;
      const selectedPage = Math.floor((group.start + row) / FINDINGS_PER_PAGE);
      if (selectedPage !== currentPage) update({ page: selectedPage });
      break;
    }
  }, [groups, currentPage, restoreFocus, restorePosition, selected]);
  const filtered = !!(query || severity || tool);
  return (
    <section ref={section}>
      <div className="section-heading">
        <h2>
          {msg("Résultats")}{" "}
          <span className="muted">
            {loading && !findings.length
              ? "…"
              : filtered
                ? msg("{0} sur {1}", matchCount, findings.length)
                : findings.length}
          </span>
        </h2>
        <label className="search">
          <Search size={15} />
          <input
            aria-label={msg("Filtrer les résultats")}
            placeholder={msg("Fichier, règle, message…")}
            value={search}
            onChange={(e) => update({ search: e.target.value, page: 0 })}
          />
        </label>
        <select
          aria-label={msg("Filtrer par sévérité")}
          value={severity}
          onChange={(e) => update({ severity: e.target.value, page: 0 })}
        >
          <option value="">{msg("Toutes les sévérités")}</option>
          {Object.entries(GROUP).map(([level, title]) => (
            <option key={level} value={level}>
              {msg(title)}
            </option>
          ))}
        </select>
        {tools.length > 0 && (
          <select
            aria-label={msg("Filtrer par outil")}
            value={tool}
            onChange={(e) => update({ tool: e.target.value, page: 0 })}
          >
            <option value="">{msg("Tous les outils")}</option>
            {tools.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        )}
        {filtered && (
          <button
            onClick={() =>
              update({ search: "", severity: "", tool: "", page: 0 })
            }
          >
            {msg("Effacer le filtre")}
          </button>
        )}
      </div>
      {loading && !findings.length && (
        <div className="findings-loading">
          <p role="status" className="muted small">
            {msg("Chargement des résultats des outils…")}
          </p>
          {[0, 1, 2].map((i) => (
            <article className="finding placeholder" key={i} aria-hidden="true">
              <div className="inline">
                <span className="mark skeleton" />
                <span className="skeleton line short" />
              </div>
              <p className="skeleton line" />
            </article>
          ))}
        </div>
      )}
      {lastPage > 0 && (
        <nav
          className="findings-pagination inline"
          aria-label={msg("Pagination des résultats")}
        >
          <button
            type="button"
            aria-disabled={currentPage === 0}
            onClick={() => {
              if (currentPage > 0) update({ page: currentPage - 1 });
            }}
          >
            {msg("Précédent")}
          </button>
          <span className="muted small" role="status">
            {start + 1}–{end}
            {msg(" sur ")}
            {matchCount}
          </span>
          <button
            type="button"
            aria-disabled={currentPage === lastPage}
            onClick={() => {
              if (currentPage < lastPage) update({ page: currentPage + 1 });
            }}
          >
            {msg("Suivant")}
          </button>
        </nav>
      )}
      {groups.map(({ level, findings: group, start: groupStart }) => {
        const first = Math.max(0, start - groupStart);
        const last = Math.min(group.length, end - groupStart);
        if (first >= last) return null;
        return (
          <div className="finding-group" key={level}>
            <h3 className="muted small">
              {msg(GROUP[level])} · {group.length}
            </h3>
            {group.slice(first, last).map((f, i) => {
              const key = findingKey(f);
              const excerpt =
                filters.preview?.kind === "ready"
                  ? filters.preview.excerpt
                  : undefined;
              return (
                <article
                  className={`finding ${f.level}`}
                  key={f.id ?? `${key}/${first + i}`}
                >
                  <div className="inline">
                    <span
                      className={`mark ${f.level}`}
                      title={msg(MARK[f.level]?.label ?? f.level)}
                      aria-label={msg(MARK[f.level]?.label ?? f.level)}
                    >
                      {MARK[f.level]?.letter ?? f.level.charAt(0).toUpperCase()}
                    </span>
                    {f.path && f.line ? (
                      <button
                        type="button"
                        className="text-button location"
                        data-selected={selected === key}
                        aria-current={selected === key ? "true" : undefined}
                        aria-expanded={preview ? selected === key : undefined}
                        title={
                          preview
                            ? msg("Afficher la source dans le rapport")
                            : msg("Ouvrir dans l’éditeur")
                        }
                        onClick={(event) => {
                          if (selected !== key) {
                            selectionAnchor.current = {
                              element: event.currentTarget,
                              top: event.currentTarget.getBoundingClientRect()
                                .top,
                            };
                          }
                          inspect(f, key);
                        }}
                      >
                        <FileCode2 size={13} />
                        {displayPath(f.path)}:{f.line}
                      </button>
                    ) : (
                      <strong>
                        {f.path
                          ? msg("{0} · Ligne non indiquée", displayPath(f.path))
                          : msg("Sans emplacement")}
                      </strong>
                    )}
                    <span className="muted small">
                      {f.tool} {f.rule}
                    </span>
                    {f.origin && <span className="badge">{f.origin}</span>}
                  </div>
                  <p>{f.message}</p>
                  {preview && selected === key && filters.preview && (
                    <section
                      className="finding-source"
                      aria-label={msg("Source de {0}", displayPath(f.path))}
                    >
                      {filters.preview.kind === "loading" ? (
                        <p role="status">{msg("Vérification de la source…")}</p>
                      ) : filters.preview.kind === "unavailable" ? (
                        <p role="status">
                          {!linkFolder && msg("Extrait indisponible. ")}
                          {filters.preview.reason}
                        </p>
                      ) : (
                        excerpt && (
                          <>
                            <p className="finding-source-label">
                              {excerpt.project} ·{" "}
                              {excerpt.revision
                                ? msg(
                                    "Commit {0}",
                                    excerpt.revision.slice(0, 12),
                                  )
                                : excerpt.matchesAnalysis === true
                                  ? msg(
                                      "Fichier identique à la version analysée",
                                    )
                                  : excerpt.matchesAnalysis === false
                                    ? msg(
                                        "Copie locale actuelle · la ligne peut avoir changé",
                                      )
                                    : msg("Fichier actuel du projet")}
                            </p>
                            <pre
                              aria-label={msg(
                                "Extrait, ligne signalée {0}",
                                excerpt.line,
                              )}
                              tabIndex={0}
                            >
                              {excerpt.lines.map((text, index) => {
                                const line = excerpt.firstLine + index;
                                const highlighted = line === f.line;
                                return (
                                  <span
                                    key={line}
                                    className={
                                      highlighted
                                        ? "source-excerpt-line highlighted"
                                        : "source-excerpt-line"
                                    }
                                  >
                                    <span
                                      className="source-gutter"
                                      aria-label={
                                        highlighted
                                          ? msg("Ligne {0} signalée", line)
                                          : undefined
                                      }
                                    >
                                      {line}
                                    </span>
                                    <code>{text || " "}</code>
                                  </span>
                                );
                              })}
                            </pre>
                          </>
                        )
                      )}
                      {filters.preview.kind !== "loading" && (
                        <div className="inline">
                          {(!linkFolder ||
                            filters.preview.kind === "ready") && (
                            <button
                              className="text-button"
                              onClick={() => f.line && open(f.path, f.line)}
                            >
                              {msg("Ouvrir dans l’éditeur")}
                            </button>
                          )}
                          {linkFolder &&
                            filters.preview.kind === "unavailable" &&
                            workspaceName && (
                              <button onClick={() => void associate(f, true)}>
                                {msg(
                                  "Associer le dossier ouvert « {0} »",
                                  workspaceName,
                                )}
                              </button>
                            )}
                          {linkFolder && (
                            <button
                              className="text-button"
                              onClick={() => void associate(f, false)}
                            >
                              {filters.preview.kind === "ready"
                                ? msg("Changer de dossier associé")
                                : msg("Choisir le dossier du projet")}
                            </button>
                          )}
                        </div>
                      )}
                    </section>
                  )}
                </article>
              );
            })}
          </div>
        );
      })}
      {(!loading || findings.length > 0) && !matchCount && (
        <p className="muted">
          {findings.length
            ? msg("Aucun résultat ne correspond au filtre.")
            : msg("Aucun problème signalé dans les rapports chargés.")}
        </p>
      )}
    </section>
  );
}

function JobDetail({
  initial,
  cache,
  linkUpload,
  workspaceName,
  view,
  restoreFocus,
  restorePosition,
  cloud,
  close,
  notify,
  open,
  preview,
  rerun,
}: {
  initial: Job;
  cache: ReportCache;
  linkUpload?: LinkUpload;
  workspaceName?: string;
  view: FindingsView;
  restoreFocus: number;
  restorePosition?: () => void;
  cloud: CloudModel;
  close: () => void;
  notify: (message: string) => void;
  open: (path: string, line: number, source: FindingSource) => void;
  preview?: FindingPreview;
  rerun: (repo: Repository, ref: string) => void;
}) {
  const [job, setJob] = useState(initial);
  const [reports, setReports] = useState<Record<string, RunReport>>({});
  const inFlight = useRef(new Set<string>());
  const mounted = useRef(false);
  const parser = useMemo(() => new ReportParser(), []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      parser.reset();
    };
  }, [parser]);
  const [pollError, setPollError] = useState("");
  const confirm = useConfirm();
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await desktop.readCloud<Job>("job", cloud.org, initial.id);
        if (!active) return;
        setJob(next);
        setPollError("");
        if (!terminal(next)) timer = setTimeout(poll, 2500);
        else void cloud.refresh(["jobs", "limits"]);
      } catch (e) {
        if (active) {
          setPollError(errorMessage(e));
          timer = setTimeout(poll, 5000);
        }
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [initial.id, cloud.org]);
  const finished = terminal(job);
  const changeReport = (id: string, result: RunReport) => {
    if (mounted.current)
      setReports((current) => ({ ...current, [id]: result }));
  };
  const fetchReport = async (run: Job["runs"][number]) => {
    if (inFlight.current.has(run.id)) return;
    if (run.execution_outcome === "cancelled" && !run.started_at) {
      changeReport(run.id, { kind: "absent" });
      return;
    }
    const key = `${job.id}/${run.id}`;
    const cached = cache.get(key);
    if (cached) {
      changeReport(run.id, { kind: "valid", findings: cached });
      return;
    }
    inFlight.current.add(run.id);
    changeReport(run.id, { kind: "loading" });
    try {
      const result = await desktop.report(cloud.org, job.id, run.id);
      if (result.kind !== "available") {
        changeReport(run.id, result);
        return;
      }
      try {
        if (!mounted.current) return;
        const findings = await parser.parse(
          result.text,
          run.tool,
          "cloud",
          run.id,
        );
        if (!mounted.current) return;
        cache.put(key, findings, result.text);
        changeReport(run.id, { kind: "valid", findings });
      } catch (e) {
        changeReport(run.id, { kind: "unreadable", reason: errorMessage(e) });
      }
    } catch (e) {
      changeReport(run.id, { kind: "unavailable", reason: errorMessage(e) });
    } finally {
      inFlight.current.delete(run.id);
    }
  };
  useEffect(() => {
    if (!finished) return;
    for (const run of job.runs) {
      if (!reports[run.id]) void fetchReport(run);
    }
  }, [finished, job.runs, reports]);
  const findings = useMemo(
    () =>
      job.runs.flatMap((run) => {
        const report = reports[run.id];
        return report?.kind === "valid" ? report.findings : [];
      }),
    [job.runs, reports],
  );
  const validReports = job.runs.filter(
    (run) => reports[run.id]?.kind === "valid",
  ).length;
  const pendingCount = finished
    ? job.runs.filter(
        (run) => (reports[run.id]?.kind ?? "loading") === "loading",
      ).length
    : 0;
  const pendingReports = pendingCount > 0;
  const source: FindingSource =
    job.source?.kind === "scm" &&
    job.source.repo_full_name &&
    job.source.provider_host &&
    job.source.commit_sha
      ? {
          kind: "revision",
          repository: job.source.repo_full_name,
          host: job.source.provider_host,
          commit: job.source.commit_sha,
        }
      : job.source?.kind === "scm"
        ? { kind: "unknown" }
        : { kind: "upload", orgId: cloud.org, jobId: job.id };
  const repository = cloud.repositories.find(
    (r) => r.full_name === job.source?.repo_full_name,
  );
  const cancel = async () => {
    if (
      !(await confirm(
        msg("Annuler cette analyse ?"),
        msg("Les CTU déjà consommés restent facturés."),
        msg("Arrêter l’analyse"),
      ))
    )
      return;
    try {
      await desktop.cancelCloud(cloud.org, job.id);
      setJob(await desktop.readCloud<Job>("job", cloud.org, job.id));
    } catch (e) {
      notify(errorMessage(e));
    }
  };
  return (
    <>
      <button className="text-button" onClick={close}>
        <ArrowLeft size={16} />
        {msg("Toutes les analyses")}
      </button>
      <div className="page-heading">
        <div>
          <h1 data-report-title="cloud" tabIndex={-1}>
            {job.source?.repo_full_name ?? job.label ?? msg("Analyse cloud")}
          </h1>
          <p>
            {[
              job.source?.provider_host,
              job.source?.ref,
              job.source?.commit_sha,
              date(job.created_at),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <JobOutcomeBadge job={job} />
      </div>
      <div className="analysis-summary">
        <span>
          {number(billed(job))}
          {msg(" CTU facturés")}
        </span>
        <span>{duration(job)}</span>
        <span>
          {job.runs.filter((r) => r.finished_at).length} / {job.runs.length}{" "}
          {msg("outils terminés")}
        </span>
        {!finished && (
          <button onClick={() => void cancel()}>
            <Square size={13} />
            {msg("Annuler")}
          </button>
        )}
        {finished && repository?.enabled && (
          <button
            onClick={() =>
              rerun(
                repository,
                job.source?.ref ??
                  job.source?.commit_sha ??
                  repository.default_branch,
              )
            }
          >
            <Play size={13} />
            {msg("Relancer")}
          </button>
        )}
      </div>
      {pollError && (
        <p role="alert" className="error">
          {pollError}
          {msg(" · Nouvelle tentative automatique.")}
        </p>
      )}
      {job.rejection_reason && (
        <p className="error">
          {msg("La plateforme a refusé l’analyse : ")}
          {job.rejection_reason}
        </p>
      )}
      {job.conclusion === "capped" && (
        <p className="notice">
          {msg(
            "Le plafond CTU a été atteint. Les résultats peuvent être incomplets.",
          )}
        </p>
      )}
      {!finished && (
        <div className="notice inline">
          <LoaderCircle size={16} className="spin" />
          {msg(
            "L’analyse est en cours. Les résultats seront chargés à sa fin.",
          )}
        </div>
      )}

      {finished && job.runs.length > 0 && (
        <p className="muted small" role="status">
          {validReports} / {job.runs.length}
          {msg(" rapports d’outils valides")}
          {pendingReports && msg(" · En attente : {0}", pendingCount)}
        </p>
      )}
      {(validReports > 0 || pendingReports) && (
        <Findings
          findings={findings}
          open={(path, line) => open(path, line, source)}
          preview={
            preview ? (path, line) => preview(path, line, source) : undefined
          }
          linkFolder={
            source.kind === "upload" && linkUpload
              ? (path, line, useActive) =>
                  linkUpload(path, line, source, useActive)
              : undefined
          }
          workspaceName={workspaceName}
          loading={pendingReports}
          view={view}
          restoreFocus={restoreFocus}
          restorePosition={restorePosition}
        />
      )}
      {finished &&
        job.runs.map((run) => {
          const report = reports[run.id];
          if (!report || report.kind === "loading" || report.kind === "valid")
            return null;
          if (report.kind === "absent")
            return (
              <p className="muted small" key={run.id}>
                {run.tool}
                {msg(" · Outil annulé avant exécution.")}
              </p>
            );
          return (
            <p className="error small" key={run.id}>
              {run.tool} ·{" "}
              {report.kind === "unreadable"
                ? msg("Rapport illisible")
                : msg("Rapport indisponible")}{" "}
              · {report.reason}{" "}
              <button onClick={() => void fetchReport(run)}>
                {msg("Réessayer ")}
                {run.tool}
              </button>
            </p>
          );
        })}
      <details className="tool-runs">
        <summary>
          {msg("Exécution des outils · ")}
          {job.runs.length}
        </summary>
        {job.runs.map((run) => (
          <div className="tool-run" key={run.id}>
            <strong>{run.tool}</strong>
            <span>{run.execution_outcome ?? run.execution_status}</span>
            <span>{number(run.billed_ctu)} CTU</span>
            {run.execution_outcome === "tool_error" && (
              <p className="error">
                {msg(
                  "L’outil a échoué. Consultez son rapport lorsqu’il est disponible.",
                )}
              </p>
            )}
          </div>
        ))}
      </details>
    </>
  );
}

export function Analyses({
  cloud,
  selected,
  select,
  initialRepository,
  initialRef,
  clearDraft,
  notify,
  openFinding,
  previewFinding,
  linkUpload,
  visible = true,
  restoreFocus = 0,
  restorePosition,
  local,
  localWorkspace,
  localRunning,
  localProgress,
  launchBusy,
  activity,
  retryLocal,
  cloudTarget,
  cloudStartFailed,
  retryCloudLocally,
  openCloudResult,
  workspaceRoot,
  workspaceName,
  newAnalysis,
  cloudRun,
  localHistory,
  showLocalRun,
  workspaceId,
  reportedRuns,
  markReported,
  login,
}: {
  cloud: CloudModel;
  selected: Job | null;
  select: (job: Job | null) => void;
  initialRepository: Repository | null;
  initialRef: string;
  clearDraft: () => void;
  notify: (message: string) => void;
  openFinding: (path: string, line: number, source: FindingSource) => void;
  previewFinding?: FindingPreview;
  linkUpload?: LinkUpload;
  visible?: boolean;
  restoreFocus?: number;
  restorePosition?: () => void;
  local: LocalResult | null;
  localWorkspace?: Workspace;
  localRunning: boolean;
  localProgress?: LocalFolderProgress | null;
  launchBusy?: boolean;
  activity?: {
    workspace: Workspace;
    path?: string;
    error?: string;
  } | null;
  retryLocal?: () => void;
  cloudTarget?: string;
  cloudStartFailed?: boolean;
  retryCloudLocally?: () => void;
  openCloudResult?: (job: string) => void;
  /** The folder open in the editor, when there is one: what a cloud run sends. */
  workspaceRoot?: string;
  workspaceName?: string;
  /** Opens the destination picker for the active workspace. */
  newAnalysis: () => void;
  /** Local runs of the open folder, newest first. */
  localHistory: LocalRun[];
  /** Opens one of them where the last local result is shown. */
  showLocalRun: (run: LocalRun) => void;
  workspaceId?: string;
  /** Runs whose failure has already been reported to the team. */
  reportedRuns: Set<string>;
  markReported: (runId: string) => void;
  /** Opens the sign-in; a report needs a signed-in person. */
  login: () => void;
  /** The one cloud run, owned above the pages. */
  cloudRun: CloudRunModel;
}) {
  const [repositoryId, setRepositoryId] = useState(initialRepository?.id ?? "");
  const [reference, setReference] = useState(
    initialRef || initialRepository?.default_branch || "",
  );
  const [rerun, setRerun] = useState(!!initialRef);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [running, setRunning] = useState(false);
  const [filter, setFilter] = useState("");
  const [jobId, setJobId] = useState("");
  const [lookingUp, setLookingUp] = useState(false);
  const [lookupError, setLookupError] = useState("");
  const account = cloud.me?.user_id;
  const reportScope = JSON.stringify([cloud.baseUrl, account, cloud.org]);
  const cache = useMemo(
    () => new ReportCache(account ? undefined : 0),
    [account, cloud.org, cloud.baseUrl],
  );
  const openOlderJob = async () => {
    setLookingUp(true);
    setLookupError("");
    try {
      const job = await desktop.readCloud<Job>("job", cloud.org, jobId.trim());
      select(job);
    } catch (e) {
      setLookupError(errorMessage(e));
    } finally {
      setLookingUp(false);
    }
  };
  const [status, setStatus] = useState("");
  const filteredJobs = cloud.jobs.filter(
    (job) =>
      (job.source?.repo_full_name ?? job.label ?? "")
        .toLowerCase()
        .includes(filter.toLowerCase()) &&
      (!status ||
        (status === "running" ? !terminal(job) : job.status === status)),
  );
  const confirm = useConfirm();
  const [reporting, setReporting] = useState(false);
  const views = useRef<Map<string, FindingsView>>(new Map());
  const viewFor = (key: string) => {
    let view = views.current.get(key);
    if (!view) {
      view = defaultView();
      if (views.current.size >= 24) {
        const oldest = views.current.keys().next().value;
        if (oldest) views.current.delete(oldest);
      }
      views.current.set(key, view);
    }
    return view;
  };
  const [parsedLocal, setParsedLocal] = useState<{
    runId: string;
    findings: Finding[];
    error: string;
  } | null>(null);
  const localText = local?.report;
  const localId = local?.runId;
  useEffect(() => {
    setParsedLocal(null);
    if (!visible || !localText || !localId) return;
    let active = true;
    const parser = new ReportParser();
    void parser.parse(localText, undefined, "local").then(
      (findings) => {
        if (active) setParsedLocal({ runId: localId, findings, error: "" });
      },
      (e) => {
        if (active)
          setParsedLocal({
            runId: localId,
            findings: [],
            error: errorMessage(e),
          });
      },
    );
    return () => {
      active = false;
      parser.reset();
    };
  }, [visible, localId, localText]);
  const localReport = parsedLocal?.runId === localId ? parsedLocal : null;
  const reportInArtifacts =
    !!local?.artifactsAvailable && (local.coverage?.valid ?? 0) > 0;
  const localSource: FindingSource = localWorkspace
    ? {
        kind: "workspace",
        workspace: localWorkspace,
        historical: !!local?.historical,
        runId: local?.runId,
      }
    : { kind: "unknown" };
  const loadingHistoryReport =
    !!local?.historical?.reportAvailable &&
    !local.report &&
    !local.historyReportError;

  useEffect(() => {
    if (initialRepository) {
      setRepositoryId(initialRepository.id);
      setReference(initialRef || initialRepository.default_branch);
      setRerun(!!initialRef);
      setRequestId(crypto.randomUUID());
    }
  }, [initialRepository, initialRef]);
  const run = async () => {
    const repo = cloud.repositories.find((r) => r.id === repositoryId);
    if (!repo || !reference.trim()) return;
    if (
      !(await confirm(
        rerun
          ? msg("Relancer cette analyse cloud ?")
          : msg("Lancer cette analyse cloud ?"),
        msg(
          "{0} · {1}. La plateforme analysera le commit distant et débitera les CTU de {2}, selon sa configuration et ses plafonds. Les modifications locales ne seront pas envoyées.",
          repo.full_name,
          reference,
          cloud.org,
        ),
        msg("Lancer l’analyse"),
      ))
    )
      return;
    setRunning(true);
    try {
      const job = await desktop.analyseCloud(
        cloud.org,
        repo.installation,
        repo.id,
        reference.trim(),
        rerun,
        requestId,
      );
      // The commit already had an analysis and the platform named it. Opening it
      // is what the reader asked for; a bare conflict left them stuck.
      const existing = (job as { existing_job?: string }).existing_job;
      if (existing) {
        notify(
          msg(
            "Ce commit a déjà été analysé. Voici le résultat ; utilisez « Relancer » pour l’analyser à nouveau.",
          ),
        );
        select(await desktop.readCloud<Job>("job", cloud.org, existing));
      } else {
        select(job);
      }
      setRequestId(crypto.randomUUID());
      clearDraft();
      void cloud.refresh(["jobs", "limits"]);
    } catch (e) {
      notify(errorMessage(e));
    } finally {
      setRunning(false);
    }
  };
  const prepareRerun = (repo: Repository, ref: string) => {
    setRepositoryId(repo.id);
    setReference(ref);
    setRerun(true);
    setRequestId(crypto.randomUUID());
    select(null);
  };
  if (!visible) return null;
  return (
    <div className="page">
      {selected ? (
        <JobDetail
          key={`${reportScope}/${selected.id}`}
          initial={selected}
          cache={cache}
          view={viewFor(`${reportScope}/${selected.id}`)}
          restoreFocus={restoreFocus}
          restorePosition={restorePosition}
          linkUpload={linkUpload}
          workspaceName={workspaceName}
          cloud={cloud}
          close={() => select(null)}
          notify={notify}
          open={openFinding}
          preview={previewFinding}
          rerun={prepareRerun}
        />
      ) : (
        <>
          <div className="page-heading">
            <div>
              <div className="eyebrow">{msg("COMPRENDRE & CORRIGER")}</div>
              <h1>{msg("Analyses")}</h1>
              <p>
                {msg(
                  "Exécutez les outils CoreTrace et retrouvez leurs résultats.",
                )}
              </p>
            </div>
            <button
              className="primary"
              disabled={launchBusy ?? localRunning}
              onClick={newAnalysis}
            >
              <Play size={16} />
              {workspaceName
                ? msg("Analyser {0}", workspaceName)
                : msg("Nouvelle analyse")}
            </button>
          </div>
          {cloud.me && cloud.org && (
            <CloudResourceNotice
              state={cloud.states?.limits}
              label="Quota"
              retry={() => void cloud.refresh(["limits"])}
            />
          )}
          {activity && (localRunning || activity.error) && (
            <section className="panel">
              <h2>
                {msg("Analyse sur cette machine ·")}{" "}
                {displayPath(activity.path ?? activity.workspace.name)}
              </h2>
              {localRunning ? (
                <>
                  <p>{describeLocalRun(localProgress)}</p>
                  <button
                    onClick={() =>
                      void desktop
                        .cancelLocal()
                        .catch((e) => notify(errorMessage(e)))
                    }
                  >
                    {msg("Arrêter")}
                  </button>
                </>
              ) : (
                <>
                  <p className="error" role="alert">
                    {activity.error}
                  </p>
                  <button onClick={retryLocal}>{msg("Réessayer")}</button>
                </>
              )}
            </section>
          )}
          {(cloudTarget ||
            (workspaceRoot && cloudRun.phase.phase === "idle")) &&
            cloud.org && (
              <CloudRun
                run={cloudRun}
                workspace={workspaceId ?? ""}
                org={cloud.org}
                showStart={false}
                target={cloudTarget}
                openResult={openCloudResult}
                retryLocally={retryCloudLocally}
              />
            )}
          {cloudStartFailed && cloudRun.phase.phase !== "failed" && (
            <section className="panel">
              <p role="alert">{msg("L’analyse cloud n’a pas démarré.")}</p>
              <button onClick={retryCloudLocally} disabled={!retryCloudLocally}>
                {msg("Réessayer sur cette machine")}
              </button>
            </section>
          )}
          {(initialRepository || rerun) && (
            <section className="panel">
              <div className="section-heading">
                <h2>{msg("Analyser un dépôt")}</h2>
                <span className="badge">
                  {cloud.org || msg("Connexion requise")}
                </span>
              </div>
              <div className="run-form">
                <label>
                  {msg("Dépôt")}
                  <select
                    value={repositoryId}
                    disabled={running}
                    onChange={(e) => {
                      setRepositoryId(e.target.value);
                      setReference(
                        cloud.repositories.find((r) => r.id === e.target.value)
                          ?.default_branch ?? "",
                      );
                      setRequestId(crypto.randomUUID());
                    }}
                  >
                    <option value="">{msg("Sélectionnez un dépôt")}</option>
                    {/* Every connected repository, not only the enabled ones:
                      hiding the rest looked like they were missing. The
                      platform refuses a disabled one, so it says why here. */}
                    {cloud.repositories.map((repo) => (
                      <option
                        key={repo.id}
                        value={repo.id}
                        disabled={!repo.enabled}
                      >
                        {repo.full_name}
                        {repo.enabled ? "" : msg(" — analyse désactivée")}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {msg("Branche, tag ou commit")}
                  <input
                    value={reference}
                    disabled={running}
                    placeholder="main"
                    onChange={(e) => {
                      setReference(e.target.value);
                      setRequestId(crypto.randomUUID());
                    }}
                  />
                </label>
                <button
                  className="primary"
                  disabled={
                    running || !repositoryId || !reference.trim() || !cloud.me
                  }
                  onClick={() => void run()}
                >
                  {running ? (
                    <LoaderCircle size={15} className="spin" />
                  ) : (
                    <Play size={15} />
                  )}
                  {running ? msg("Envoi…") : msg("Lancer l’analyse")}
                </button>
              </div>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={rerun}
                  disabled={running}
                  onChange={(e) => {
                    setRerun(e.target.checked);
                    setRequestId(crypto.randomUUID());
                  }}
                />
                {msg("Relancer même si ce commit a déjà été analysé")}
              </label>
              <p className="muted small">
                {msg(
                  "Les outils sont définis par la configuration du dépôt sur la plateforme. Chaque exécution peut consommer des CTU.",
                )}
              </p>
              {!cloud.repositories.some((r) => r.enabled) && (
                <p className="notice">
                  {msg(
                    "Connectez et activez un dépôt depuis la page Dépôts pour lancer une analyse cloud.",
                  )}
                </p>
              )}
            </section>
          )}
          {local && (
            <section className="panel">
              <div className="section-heading">
                <h2 data-report-title="local" tabIndex={-1}>
                  {local.historical
                    ? msg("Analyse locale sélectionnée")
                    : msg("Dernière analyse locale")}
                </h2>
                <span
                  className={`badge ${local.cancelled ? "cancelled" : local.warnings?.length ? "warning" : local.exitCode === 0 ? "clean" : "failed"}`}
                >
                  {local.cancelled
                    ? msg("Annulée")
                    : loadingHistoryReport
                      ? msg("Chargement de l’aperçu")
                      : !local.report && reportInArtifacts
                        ? msg("Rapport dans les fichiers conservés")
                        : localReport?.error || !local.report
                          ? msg("Rapport indisponible")
                          : local.warnings?.length
                            ? msg("Terminée avec avertissements")
                            : local.exitCode === 0
                              ? msg("Terminée")
                              : msg("Échouée")}
                </span>
                {!local.historical &&
                  (local.warnings?.length || local.exitCode !== 0) &&
                  (cloud.me ? (
                    <button
                      disabled={reportedRuns.has(local.runId)}
                      onClick={() => setReporting(true)}
                    >
                      <Send size={14} />
                      {reportedRuns.has(local.runId)
                        ? msg("Rapport envoyé")
                        : msg("Envoyer un rapport")}
                    </button>
                  ) : (
                    <button onClick={login}>
                      {msg("Connectez-vous pour envoyer un rapport")}
                    </button>
                  ))}
              </div>
              {activity && (
                <p className="muted">
                  {displayPath(activity.path ?? activity.workspace.name)}
                </p>
              )}
              {local.historical && (
                <p className="muted small">
                  {date(
                    new Date(local.historical.startedAt * 1000).toISOString(),
                  )}
                  {" · "}
                  {local.runId}
                  {" · "}
                  {local.historical.reportAvailable
                    ? msg("Aperçu conservé.")
                    : reportInArtifacts
                      ? msg("Rapport dans les fichiers conservés.")
                      : msg("Aucun aperçu conservé.")}{" "}
                  {msg("La sortie brute n’est pas affichée dans l’historique.")}
                </p>
              )}
              {local.historical?.reportUnavailable && (
                <p className="notice" role="status">
                  {msg(retentionReason[local.historical.reportUnavailable])}
                </p>
              )}
              {local.artifactsAvailable && (
                <button
                  onClick={() =>
                    void desktop
                      .openLocalArtifacts(local.runId)
                      .catch((e) => notify(errorMessage(e)))
                  }
                >
                  {msg("Ouvrir les fichiers conservés")}
                </button>
              )}
              {local.coverage && (
                <p className="muted small">
                  {msg("Fichiers avec rapport valide ")}
                  {local.coverage.valid}
                  {msg(" · Sans rapport attendu ")}
                  {local.coverage.absent}
                  {" · "}
                  {msg("Rapports indisponibles ")}
                  {local.coverage.unavailable}
                  {msg(" · Illisibles ")}
                  {local.coverage.unreadable}
                </p>
              )}
              {local.counts && (
                <p className="muted">
                  {msg("Fichiers découverts ")}
                  {local.counts.discovered}
                  {msg(" · terminés")} {local.counts.completed}
                  {msg(" · ignorés ")}
                  {local.counts.skipped}
                  {msg(" · en échec ")}
                  {local.counts.failed}
                </p>
              )}
              {local.warnings?.map((warning) => (
                <p className="notice" role="alert" key={warning}>
                  {warning}
                </p>
              ))}
              {local.report && !localReport?.error ? (
                <Findings
                  key={local.runId}
                  view={viewFor(`local/${local.runId}`)}
                  restoreFocus={restoreFocus}
                  restorePosition={restorePosition}
                  findings={localReport?.findings ?? []}
                  loading={!localReport}
                  open={(path, line) => openFinding(path, line, localSource)}
                  preview={
                    previewFinding
                      ? (path, line) => previewFinding(path, line, localSource)
                      : undefined
                  }
                />
              ) : (
                !localReport?.error && (
                  <p className="notice" role="status">
                    {local.historyReportError ? (
                      local.historyReportError
                    ) : loadingHistoryReport ? (
                      msg("Chargement du rapport conservé.")
                    ) : reportInArtifacts ? (
                      msg(
                        "L’aperçu n’est pas disponible. Ouvrez les fichiers conservés pour consulter les résultats.",
                      )
                    ) : local.historical ? (
                      msg("Le rapport de cette analyse n’a pas été conservé.")
                    ) : (
                      <>
                        {msg("ctrace n’a produit aucun rapport")}
                        {local.exitCode !== 0 && local.exitCode != null
                          ? msg(" (code de sortie {0})", local.exitCode)
                          : ""}
                        .{" "}
                        {firstProblem(local) ??
                          msg(
                            "Vérifiez le programme ctrace et la base de compilation dans les paramètres.",
                          )}
                      </>
                    )}
                  </p>
                )
              )}
              {localReport?.error && (
                <p className="error" role="alert">
                  {localReport?.error}
                </p>
              )}
              {!local.historical && (
                <details open={!!local.warnings?.length}>
                  <summary>{msg("Sortie de ctrace")}</summary>
                  {!local.stdout && !local.stderr && (
                    <p>
                      {msg(
                        "La sortie n’est pas disponible pour cette analyse.",
                      )}
                    </p>
                  )}
                  <pre>
                    {local.stdout}
                    {"\n"}
                    {local.stderr}
                  </pre>
                </details>
              )}
              {reporting && !local.historical && workspaceId && (
                <ReportDialog
                  workspaceId={workspaceId}
                  local={local}
                  onClose={() => setReporting(false)}
                  onSent={() => {
                    setReporting(false);
                    markReported(local.runId);
                    notify(msg("Rapport envoyé, merci."));
                  }}
                />
              )}
            </section>
          )}
          {localHistory.length > 0 && (
            <>
              <div className="section-heading">
                <h2>{msg("Sur cette machine")}</h2>
                <span className="muted small">
                  {localHistory.length > 1
                    ? msg("{0} analyses locales", localHistory.length)
                    : msg("{0} analyse locale", localHistory.length)}
                </span>
              </div>
              <HistoryRows key={workspaceId} rows={localHistory}>
                {(runs) => (
                  <div className="job-rows">
                    {runs.map((run) => (
                      <button
                        className="job-row"
                        key={run.id}
                        onClick={() => showLocalRun(run)}
                      >
                        <div className="job-symbol">
                          <FileCode2 size={17} />
                        </div>
                        <div className="grow">
                          <strong>{displayPath(run.label)}</strong>
                          <span className="muted small">
                            {run.files}
                            {msg(" fichier")}
                            {run.files > 1 ? "s" : ""} ·{" "}
                            {date(new Date(run.startedAt * 1000).toISOString())}
                          </span>
                        </div>
                        <LocalOutcomeBadge run={run} />
                        <span className="badge">local</span>
                      </button>
                    ))}
                  </div>
                )}
              </HistoryRows>
            </>
          )}
          {cloud.me && cloud.org && (
            <>
              <div className="section-heading">
                <h2>{msg("Historique de l’organisation")}</h2>
                <div className="inline">
                  <input
                    aria-label={msg("Filtrer par dépôt")}
                    placeholder={msg("Rechercher un dépôt…")}
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  />
                  <select
                    aria-label={msg("Filtrer par statut")}
                    value={status}
                    onChange={(e) => setStatus(e.target.value)}
                  >
                    <option value="">{msg("Tous les statuts")}</option>
                    <option value="running">{msg("En cours")}</option>
                    <option value="completed">{msg("Terminées")}</option>
                    <option value="rejected">{msg("Refusées")}</option>
                    <option value="cancelled">{msg("Annulées")}</option>
                  </select>
                </div>
              </div>
              <HistoryRows
                key={JSON.stringify([reportScope, filter, status])}
                rows={filteredJobs}
              >
                {(jobs) => (
                  <JobHistory
                    cloud={cloud}
                    jobs={jobs}
                    select={select}
                    clearFilter={
                      filter || status
                        ? () => {
                            setFilter("");
                            setStatus("");
                          }
                        : undefined
                    }
                  />
                )}
              </HistoryRows>
            </>
          )}
          {cloud.me && cloud.org && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (jobId.trim() && !lookingUp) void openOlderJob();
              }}
            >
              <p className="muted small">
                {msg(
                  "La recherche porte sur les 200 analyses les plus récentes. Ouvrez une analyse plus ancienne avec son identifiant.",
                )}
              </p>
              <div className="inline">
                <input
                  aria-label={msg("Identifiant de l’analyse")}
                  value={jobId}
                  onChange={(e) => setJobId(e.target.value)}
                />
                <button disabled={!jobId.trim() || lookingUp} type="submit">
                  {msg("Ouvrir cette analyse")}
                </button>
              </div>
              {lookupError && (
                <p role="alert" className="error">
                  {lookupError}
                </p>
              )}
            </form>
          )}
        </>
      )}
    </div>
  );
}
