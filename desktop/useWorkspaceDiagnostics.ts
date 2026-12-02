import { useEffect, useMemo, useState } from "react";
import { desktop } from "./bridge";
import { ReportParser } from "./reportParser";
import type { Finding, Job, LocalRun, WorkspaceDiagnostics } from "./types";

type Links = {
  repository: [string, string] | null;
  uploads: Set<string>;
};

export function latestDiagnosticSource(
  local: LocalRun | undefined,
  jobs: Job[],
  links?: Links,
) {
  let latest = local ? local.startedAt * 1000 : -Infinity;
  let job: Job | undefined;
  if (links) {
    for (const candidate of jobs) {
      const start = Date.parse(candidate.created_at);
      if (candidate.status !== "completed" || !(start > latest)) continue;
      const src = candidate.source;
      if (src?.kind === "scm") {
        const [host, repository] = links.repository ?? [];
        if (
          !repository ||
          !host ||
          src.provider_host?.toLowerCase() !== host.toLowerCase()
        )
          continue;
        const matches =
          host.toLowerCase() === "github.com"
            ? repository.toLowerCase() === src.repo_full_name?.toLowerCase()
            : repository === src.repo_full_name;
        if (!matches) continue;
      } else if (!links.uploads.has(candidate.id)) continue;
      latest = start;
      job = candidate;
    }
  }
  return job;
}

export function useWorkspaceDiagnostics(
  workspaceId: string | undefined,
  local: LocalRun | undefined,
  jobs: Job[],
  org: string,
  scope: string,
  completedUpload: string | undefined,
  liveLocalReport?: string | null,
) {
  const identity = useMemo(
    () => ({ workspaceId, org, scope, completedUpload }),
    [workspaceId, org, scope, completedUpload],
  );
  const [linked, setLinked] = useState<{
    identity: typeof identity;
    links: Links;
  }>();
  useEffect(() => {
    if (!workspaceId || !org) return;
    let active = true;
    void Promise.all([
      desktop.workspaceRepositoryOrigin(workspaceId).catch(() => null),
      desktop.workspaceDiagnosticUploads(workspaceId).catch(() => []),
    ]).then(([repository, uploads]) => {
      if (active)
        setLinked({
          identity,
          links: {
            repository,
            uploads: new Set(
              uploads
                .filter((upload) => upload.org === org)
                .map((upload) => upload.id),
            ),
          },
        });
    });
    return () => {
      active = false;
    };
  }, [identity, workspaceId, org]);

  const links = linked?.identity === identity ? linked.links : undefined;
  const job = latestDiagnosticSource(local, jobs, links);
  const scm = job?.source?.kind === "scm" ? job.source : undefined;
  const repository = scm?.repo_full_name,
    host = scm?.provider_host,
    commit = scm?.commit_sha;
  const runId =
    job?.id ??
    (local?.reportAvailable || liveLocalReport ? local?.id : undefined);
  const localText = job ? undefined : liveLocalReport;
  const kind = job ? "cloud" : "local";
  // A new history response for the same immutable run should not re-download its reports.
  const source = useMemo(() => {
    if (
      !workspaceId ||
      !runId ||
      (org && !links) ||
      (scm && !(repository && host && commit))
    )
      return;
    return {
      workspaceId,
      runId,
      kind,
      localText,
      org,
      scope,
      scm:
        repository && host && commit ? { repository, host, commit } : undefined,
    };
  }, [
    workspaceId,
    runId,
    kind,
    localText,
    org,
    scope,
    !!links,
    !!scm,
    repository,
    host,
    commit,
  ]);
  const [result, setResult] = useState<{
    source: typeof source;
    diagnostics: WorkspaceDiagnostics;
  }>();
  useEffect(() => {
    if (!source) return;
    let active = true;
    const parser = new ReportParser();
    const load = async () => {
      if (source.kind === "local") {
        const report =
          source.localText ??
          (await desktop.localHistoryReport(source.workspaceId, source.runId));
        return active && report
          ? parser.parse(report, undefined, "local", source.runId)
          : [];
      }
      const detail = await desktop.readCloud<Job>(
        "job",
        source.org,
        source.runId,
      );
      if (
        !active ||
        detail.id !== source.runId ||
        detail.status !== "completed"
      )
        return [];
      const results: Finding[][] = [];
      for (const run of detail.runs) {
        if (!active) break;
        if (run.execution_outcome === "cancelled" && !run.started_at) continue;
        try {
          const report = await desktop.report(source.org, source.runId, run.id);
          if (active && report.kind === "available")
            results.push(
              await parser.parse(report.text, run.tool, "cloud", run.id),
            );
        } catch {
          // Other tools may still have usable findings for this run.
        }
      }
      return results.flat();
    };
    void load()
      .then((findings) => {
        if (active)
          setResult({
            source,
            diagnostics: { runId: source.runId, findings, scm: source.scm },
          });
      })
      .catch(() => {
        /* An unreadable latest report has no verified diagnostics. */
      });
    return () => {
      active = false;
      parser.reset();
    };
  }, [source]);
  return result && result.source === source ? result.diagnostics : undefined;
}
