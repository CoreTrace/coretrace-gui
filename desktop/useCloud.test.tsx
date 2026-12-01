import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desktop } from "./bridge";
import { useCloud } from "./useCloud";
import type { Job } from "./types";
vi.mock("./bridge", () => ({
  desktop: { status: vi.fn(), readCloud: vi.fn(), logout: vi.fn() },
  errorMessage: (e: unknown) => String(e),
}));
afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(desktop.status).mockResolvedValue({
    signedIn: true,
    baseUrl: "https://test.invalid/v1",
  });
});
function identity() {
  return {
    principal: { kind: "user" },
    orgs: [
      { id: "a", slug: "alpha" },
      { id: "b", slug: "beta" },
    ],
  };
}
it("discards responses for an organisation after switching to another", async () => {
  let resolveAlpha!: (value: Job[]) => void;
  const alphaJobs = new Promise<Job[]>((resolve) => {
    resolveAlpha = resolve;
  });
  vi.mocked(desktop.readCloud).mockImplementation(async (resource, org) => {
    if (resource === "me") return identity();
    if (resource === "limits")
      return { remaining_budget_ctu: org === "alpha" ? 10 : 20 };
    if (resource === "jobs" && org === "alpha") return alphaJobs;
    if (resource === "jobs")
      return [{ id: "beta-job", created_at: "2026-01-01", runs: [] }];
    return [];
  });
  const { result } = renderHook(useCloud);
  await waitFor(() => expect(result.current.org).toBe("alpha"));
  act(() => result.current.setOrg("beta"));
  await waitFor(() => expect(result.current.jobs[0]?.id).toBe("beta-job"));
  await act(async () => resolveAlpha([{ id: "alpha-job" } as Job]));
  expect(result.current.jobs[0]?.id).toBe("beta-job");
  expect(result.current.limits?.remaining_budget_ctu).toBe(20);
});
it("keeps successful sections while reporting a failed resource", async () => {
  vi.mocked(desktop.readCloud).mockImplementation(async (resource) => {
    if (resource === "me") return identity();
    if (resource === "limits") throw new Error("Limits unavailable");
    if (resource === "jobs")
      return [{ id: "job", created_at: "2026-01-01", runs: [] }];
    return [];
  });
  const { result } = renderHook(useCloud);
  await waitFor(() =>
    expect(result.current.error).toContain("Limits unavailable"),
  );
  expect(result.current.jobs[0]?.id).toBe("job");
  expect(result.current.limits).toBeNull();
});
it("recovers identity after an offline launch using Retry", async () => {
  vi.mocked(desktop.status).mockRejectedValueOnce(new Error("offline"));
  vi.mocked(desktop.readCloud).mockImplementation(async (resource) =>
    resource === "me" ? identity() : [],
  );
  const { result } = renderHook(useCloud);
  await waitFor(() => expect(result.current.error).toContain("offline"));
  await act(() => result.current.retry());
  await waitFor(() => expect(result.current.org).toBe("alpha"));
  expect(result.current.error).toBe("");
});

it("publishes fast resources and preserves last-known installation rows on partial failure", async () => {
  let finish!: (value: unknown) => void;
  let fail = false;
  const read = vi
    .mocked(desktop.readCloud)
    .mockImplementation(async (resource, _org, id) => {
      if (resource === "me") return identity();
      if (resource === "limits")
        return new Promise((resolve) => {
          finish = resolve;
        });
      if (resource === "installations")
        return ["one", "two"].map((id) => ({
          id,
          provider: "github",
          provider_host: "github.com",
        }));
      if (resource === "repositories") {
        if (id === "two" && fail) throw new Error("Unreachable");
        return [{ id, full_name: "org/" + id }];
      }
      return [];
    });
  const { result } = renderHook(useCloud);
  await waitFor(() => expect(result.current.repositories).toHaveLength(2));
  expect(result.current.states.limits?.loading).toBe(true);
  await act(async () => finish({ remaining_budget_ctu: 100 }));
  fail = true;
  await act(() => result.current.refresh(["repositories"]));
  expect(result.current.repositories).toHaveLength(2);
  expect(result.current.states.repositories?.error).toContain("Unreachable");
  read.mockClear();
  fail = false;
  await act(() => result.current.retry());
  expect(read.mock.calls.map((args) => args[0])).toEqual([
    "installations",
    "repositories",
    "repositories",
  ]);
  expect(result.current.error).toBe("");
});

it("clears account data even if remote sign-out fails", async () => {
  vi.mocked(desktop.readCloud).mockImplementation(async (resource) =>
    resource === "me" ? identity() : [],
  );
  vi.mocked(desktop.logout).mockRejectedValue(new Error("Offline"));
  const { result } = renderHook(useCloud);
  await waitFor(() => expect(result.current.me).not.toBeNull());
  await act(async () => {
    await expect(result.current.signOut()).rejects.toThrow("Offline");
  });
  expect(result.current.me).toBeNull();
  expect(result.current.jobs).toEqual([]);
});

it("keeps ready data on a same-organization reconnect and clears it on a switch", async () => {
  let betaJobs!: (jobs: Job[]) => void;
  const beta = new Promise<Job[]>((resolve) => {
    betaJobs = resolve;
  });
  let fail = false;
  const read = vi
    .mocked(desktop.readCloud)
    .mockImplementation(async (resource, org) => {
      if (resource === "me") return { ...identity() };
      if (resource === "jobs") {
        if (org === "beta") return beta;
        if (fail) throw new Error("offline jobs");
        return [{ id: "alpha-job", created_at: "2026-01-01" }];
      }
      return [];
    });
  const { result } = renderHook(useCloud);
  await waitFor(() => expect(result.current.jobs[0]?.id).toBe("alpha-job"));
  read.mockClear();
  await act(() => result.current.reconnect());
  expect(read.mock.calls.map(([resource]) => resource)).toEqual(["me"]);
  expect(result.current.jobs[0]?.id).toBe("alpha-job");

  fail = true;
  await act(() => result.current.refresh(["jobs"]));
  expect(result.current.states.jobs).toEqual({
    loading: false,
    ready: true,
    error: "Error: offline jobs",
  });
  expect(result.current.jobs[0]?.id).toBe("alpha-job");

  act(() => result.current.setOrg("beta"));
  expect(result.current.jobs).toEqual([]);
  expect(result.current.states.jobs?.loading).toBe(true);
  await act(async () => betaJobs([]));
  expect(result.current.states.jobs).toEqual({
    loading: false,
    ready: true,
    error: "",
  });
});

it("refreshes organization resources once when a linked identity is accepted", async () => {
  const read = vi
    .mocked(desktop.readCloud)
    .mockImplementation(async (resource) =>
      resource === "me" ? identity() : [],
    );
  const { result } = renderHook(useCloud);
  await waitFor(() => expect(result.current.states.jobs?.ready).toBe(true));
  read.mockClear();
  act(() =>
    result.current.acceptGitHubLink({
      ...result.current.me!,
      identities: ["https://github.com"],
    }),
  );
  expect(result.current.me?.identities).toEqual(["https://github.com"]);
  await waitFor(() => expect(result.current.states.jobs?.loading).toBe(false));
  expect(read.mock.calls.map(([resource]) => resource).sort()).toEqual([
    "installations",
    "jobs",
    "limits",
    "plans",
    "tools",
  ]);
});

it.each(["account", "server"] as const)(
  "refetches exactly once when the %s changes under the same org slug",
  async (change) => {
    let phase = 0;
    let finish!: (jobs: Job[]) => void;
    let old!: (jobs: Job[]) => void;
    const oldJobs = new Promise<Job[]>((resolve) => {
      old = resolve;
    });
    const oldJobsRequests = vi.fn();
    const nextJobs = new Promise<Job[]>((resolve) => {
      finish = resolve;
    });
    vi.mocked(desktop.status).mockImplementation(async () => ({
      signedIn: true,
      baseUrl:
        change === "server" && phase
          ? "https://new.invalid/v1"
          : "https://test.invalid/v1",
    }));
    const read = vi
      .mocked(desktop.readCloud)
      .mockImplementation(async (resource) => {
        if (resource === "me") {
          return {
            ...identity(),
            user_id: change === "account" && phase ? "second" : "first",
          };
        }
        if (resource === "jobs") {
          if (phase) return nextJobs;
          oldJobsRequests();
          if (oldJobsRequests.mock.calls.length > 1) return oldJobs;
          return [{ id: "original", created_at: "2026-01-01" }];
        }
        return [];
      });
    const { result } = renderHook(useCloud);
    await waitFor(() => expect(result.current.jobs[0]?.id).toBe("original"));
    expect(result.current.states.repositories?.ready).toBe(true);
    let outstanding!: Promise<void>;
    act(() => {
      outstanding = result.current.refresh(["jobs"]);
    });
    const oldScope = result.current.scope;
    phase = 1;
    read.mockClear();
    await act(() => result.current.reconnect());
    expect(result.current.org).toBe("alpha");
    expect(result.current.scope).not.toBe(oldScope);
    expect(result.current.jobs).toEqual([]);
    expect(result.current.states.jobs?.loading).toBe(true);
    expect(read.mock.calls.map(([resource]) => resource).sort()).toEqual([
      "installations",
      "jobs",
      "limits",
      "me",
      "plans",
      "tools",
    ]);
    await act(async () => {
      old([{ id: "late-original" } as Job]);
      await outstanding;
    });
    expect(result.current.jobs).toEqual([]);
    await act(async () =>
      finish([{ id: "current", created_at: "2026-01-01" } as Job]),
    );
    expect(result.current.jobs[0]?.id).toBe("current");
  },
);
