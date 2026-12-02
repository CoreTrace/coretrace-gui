import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { desktop } from "./bridge";
import {
  latestDiagnosticSource,
  useWorkspaceDiagnostics,
} from "./useWorkspaceDiagnostics";
import type { Job, LocalRun } from "./types";

afterEach(() => vi.restoreAllMocks());
const local: LocalRun = {
  id: "local",
  startedAt: 10,
  label: "test",
  files: 1,
  exitCode: 0,
  cancelled: false,
  warnings: [],
  reportAvailable: true,
  reported: false,
};
const job = (id: string, seconds: number, source?: Job["source"]): Job => ({
  id,
  created_at: new Date(seconds * 1000).toISOString(),
  status: "completed",
  runs: [],
  source,
});
const text = (message: string) =>
  JSON.stringify({
    findings: [{ message, location: { path: "src/main.c", line: 2 } }],
  });

it("selects the most recent matching completed run even when a different project has newer findings", () => {
  const links = {
    repository: ["github.com", "Owner/A"] as [string, string],
    uploads: new Set(["uploaded"]),
  };
  const upload = job("uploaded", 12, { kind: "upload" });
  const scm = job("scm", 13, {
    kind: "scm",
    provider_host: "github.com",
    repo_full_name: "owner/a",
    commit_sha: "c",
  });
  const other = job("other", 16, {
    kind: "scm",
    provider_host: "gitlab.com",
    repo_full_name: "owner/a",
  });
  const unrelated = job("same label", 20, { kind: "upload" });
  expect(
    latestDiagnosticSource(local, [other, upload, unrelated, scm], links),
  ).toBe(scm);
  expect(
    latestDiagnosticSource({ ...local, startedAt: 14 }, [other, scm], links),
  ).toBeUndefined();
  expect(
    latestDiagnosticSource(
      local,
      [{ ...scm, status: "running" }, upload],
      links,
    ),
  ).toBe(upload);
});

it("replaces a local diagnostic set with a clean result and ignores a late report from another workspace", async () => {
  let late!: (report: string) => void;
  vi.spyOn(desktop, "localHistoryReport").mockImplementation(
    async (id, run) => {
      if (id === "previous")
        return new Promise((resolve) => {
          late = resolve;
        });
      return run === "clean"
        ? JSON.stringify({ findings: [] })
        : text("current");
    },
  );
  const { result, rerender } = renderHook(
    ({ id, run }) =>
      useWorkspaceDiagnostics(id, { ...local, id: run }, [], "", "", undefined),
    { initialProps: { id: "previous", run: "one" } },
  );
  await waitFor(() => expect(late).toBeDefined());
  rerender({ id: "next", run: "two" });
  await waitFor(() =>
    expect(result.current?.findings[0]?.message).toBe("current"),
  );
  await act(async () => late(text("stale")));
  expect(result.current?.runId).toBe("two");
  rerender({ id: "next", run: "clean" });
  await waitFor(() => expect(result.current?.findings).toEqual([]));
});

it("loads findings only for the current organization's known upload, retaining valid tool reports if another tool is unavailable", async () => {
  vi.spyOn(desktop, "workspaceDiagnosticUploads").mockResolvedValue([
    { id: "a", org: "org", startedAt: 12 },
    { id: "b", org: "elsewhere", startedAt: 14 },
  ]);
  vi.spyOn(desktop, "workspaceRepositoryOrigin").mockResolvedValue(null);
  const a = job("a", 12),
    b = job("b", 14);
  const runs = [
    { id: "bad", tool: "other" },
    { id: "good", tool: "ctrace" },
  ] as Job["runs"];
  const read = vi.spyOn(desktop, "readCloud").mockResolvedValue({ ...a, runs });
  vi.spyOn(desktop, "report").mockImplementation(async (_org, _job, id) =>
    id === "bad"
      ? { kind: "unavailable", reason: "offline" }
      : { kind: "available", text: text("verified source candidate") },
  );
  const { result } = renderHook(() =>
    useWorkspaceDiagnostics("w", local, [a, b], "org", "scope", undefined),
  );
  await waitFor(() => expect(result.current?.runId).toBe("a"));
  expect(read).toHaveBeenCalledOnce();
  expect(result.current?.findings.map((f) => f.message)).toEqual([
    "verified source candidate",
  ]);
});

it("can use the latest in-memory local result when history cannot retain its body", async () => {
  const read = vi.spyOn(desktop, "localHistoryReport");
  const { result } = renderHook(() =>
    useWorkspaceDiagnostics(
      "w",
      { ...local, reportAvailable: false },
      [],
      "",
      "",
      undefined,
      text("live"),
    ),
  );
  await waitFor(() =>
    expect(result.current?.findings[0]?.message).toBe("live"),
  );
  expect(read).not.toHaveBeenCalled();
});
