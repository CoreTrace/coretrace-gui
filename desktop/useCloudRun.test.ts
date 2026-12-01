import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe as suite, expect, it, vi } from "vitest";
import { desktop } from "./bridge";
import type { CloudPhase } from "./types";
import { describe, elapsed, running, useCloudRun } from "./useCloudRun";

vi.mock("./bridge", () => ({
  native: true,
  desktop: {
    cloudRunStatus: vi.fn(),
    startCloudRun: vi.fn(),
    confirmCloudRun: vi.fn(),
    cancelCloudRun: vi.fn(),
  },
  errorMessage: (error: unknown) => String(error),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

suite("useCloudRun", () => {
  it("retries attachment, ticks through changing progress, and resets at phase transitions", async () => {
    vi.useFakeTimers();
    const status = vi.mocked(desktop.cloudRunStatus);
    let phase: CloudPhase = { phase: "packing", files: 1, bytes: 42 };
    status
      .mockRejectedValueOnce(new Error("Native unavailable"))
      .mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve(phase), 250)),
      )
      .mockImplementation(async () => ({ ...phase }));
    const observe = vi.fn();
    const { result } = renderHook(() => {
      observe();
      return useCloudRun({ notify: vi.fn(), onFinished: vi.fn() });
    });

    await advance(1000);
    await advance(250);
    expect(result.current.phase).toEqual(phase);
    expect(result.current.seconds).toBe(0);

    phase = { phase: "packing", files: 2, bytes: 84 };
    await advance(1000);
    expect(result.current.phase).toEqual(phase);
    expect(result.current.seconds).toBe(1);
    await advance(1000);
    expect(result.current.seconds).toBe(2);

    phase = { phase: "verifying" };
    await advance(1000);
    expect(result.current.phase).toEqual(phase);
    expect(result.current.seconds).toBe(0);
    await advance(1000);
    expect(result.current.seconds).toBe(1);

    phase = { phase: "idle" };
    await advance(1000);
    expect(result.current.seconds).toBe(0);
    const polls = status.mock.calls.length;
    const renders = observe.mock.calls.length;
    await advance(10000);
    expect(status).toHaveBeenCalledTimes(polls);
    expect(observe).toHaveBeenCalledTimes(renders);
  });

  it("watches a start and approval while native commands are still pending", async () => {
    vi.useFakeTimers();
    const status = vi.mocked(desktop.cloudRunStatus);
    const onFinished = vi.fn();
    let phase: CloudPhase = { phase: "idle" };
    status.mockImplementation(async () => ({ ...phase }));
    let resolveStart = () => {};
    let resolveConfirm = () => {};
    vi.mocked(desktop.startCloudRun).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
    );
    vi.mocked(desktop.confirmCloudRun).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const { result } = renderHook(() =>
      useCloudRun({ notify: vi.fn(), onFinished }),
    );
    await advance(0);
    await advance(5000);
    expect(status).toHaveBeenCalledTimes(1);

    let start: Promise<boolean>;
    act(() => {
      start = result.current.start("workspace", "org");
    });
    phase = { phase: "packing", files: 0, bytes: 0 };
    await advance(1000);
    expect(result.current.phase).toEqual(phase);
    expect(result.current.busy).toBe(true);

    phase = { phase: "quoted", job: "job", org: "org", ctu: 1, deadline: null };
    await act(async () => {
      resolveStart();
      expect(await start).toBe(true);
    });
    expect(result.current.phase).toEqual(phase);
    const quotePolls = status.mock.calls.length;
    await advance(5000);
    expect(status).toHaveBeenCalledTimes(quotePolls);

    let confirm: Promise<boolean>;
    act(() => {
      confirm = result.current.approve("job");
    });
    phase = { phase: "running", job: "job" };
    await advance(1000);
    expect(result.current.phase).toEqual(phase);
    await advance(1000);
    expect(result.current.seconds).toBe(1);
    expect(result.current.busy).toBe(true);

    phase = { phase: "done", job: "job" };
    await act(async () => {
      resolveConfirm();
      expect(await confirm).toBe(true);
    });
    expect(result.current.phase).toEqual(phase);
    expect(result.current.busy).toBe(false);
    expect(onFinished).toHaveBeenCalledExactlyOnceWith("job");
    const donePolls = status.mock.calls.length;
    await advance(5000);
    expect(status).toHaveBeenCalledTimes(donePolls);
  });

  it("expires a parked quote at the deadline without polling for it", async () => {
    vi.useFakeTimers();
    const status = vi.mocked(desktop.cloudRunStatus).mockResolvedValue({
      phase: "quoted",
      org: "alpha",
      job: "job-1",
      ctu: 0,
      deadline: new Date(Date.now() + 3000).toISOString(),
    });
    const notify = vi.fn();
    const { result } = renderHook(() =>
      useCloudRun({ notify, onFinished: vi.fn() }),
    );
    await advance(0);
    await advance(2999);
    expect(result.current.phase.phase).toBe("quoted");
    await advance(1);
    expect(result.current.phase).toEqual({
      phase: "expired",
      org: "alpha",
      job: "job-1",
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("recovers a failed status refresh after cancelling a parked quote", async () => {
    vi.useFakeTimers();
    const status = vi.mocked(desktop.cloudRunStatus);
    const quote = {
      phase: "quoted",
      job: "job",
      ctu: 1,
      org: "org",
      deadline: null,
    } as const;
    const cancelled = { phase: "cancelled", spent: false } as const;
    status
      .mockResolvedValueOnce(quote)
      .mockRejectedValueOnce(new Error("Native unavailable"))
      .mockResolvedValue(cancelled);
    vi.mocked(desktop.cancelCloudRun).mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useCloudRun({ notify: vi.fn(), onFinished: vi.fn() }),
    );
    await advance(0);
    expect(result.current.phase).toEqual(quote);

    await act(async () => {
      expect(await result.current.cancel("job")).toBe(true);
    });
    expect(result.current.phase).toEqual(quote);
    expect(result.current.busy).toBe(false);
    await advance(1000);
    expect(result.current.phase).toEqual(cancelled);

    await advance(5000);
    expect(status).toHaveBeenCalledTimes(3);
  });
});

suite("describe", () => {
  it("names every working phase with a figure that changes", () => {
    // A frozen line reads as a hang when animations are off; each of these
    // carries a count, a size or the clock so the reader can see it move.
    expect(describe({ phase: "packing", files: 40, bytes: 2048 }, 3)).toBe(
      "Préparation de l’archive : 40 fichiers (2 Ko) · 3 s",
    );
    expect(
      describe(
        {
          phase: "uploading",
          files: 40,
          total: 3 * 1024 * 1024,
          transferred: 1024 * 1024,
        },
        65,
      ),
    ).toBe("Envoi de 40 fichiers (1.0 Mo sur 3.0 Mo) · 1 min 05 s");
    expect(describe({ phase: "verifying" }, 2)).toBe(
      "Vérification par la plateforme · 2 s",
    );
    expect(describe({ phase: "quoting" }, 7)).toBe("Calcul du coût · 7 s");
  });

  it("estimates the remaining time only from measured runs", () => {
    expect(describe({ phase: "running", job: "j" }, 10)).toBe(
      "Analyse en cours dans le cloud · 10 s",
    );
    expect(describe({ phase: "running", job: "j" }, 10, 40)).toBe(
      "Analyse en cours dans le cloud · 10 s · environ 30 s restant",
    );
    expect(describe({ phase: "running", job: "j" }, 50, 40)).toBe(
      "Analyse en cours dans le cloud · 50 s · plus longue que d’habitude",
    );
  });

  it("says nothing when nothing is happening", () => {
    expect(describe({ phase: "idle" }, 0)).toBeNull();
    expect(describe({ phase: "done", job: "j" }, 0)).toBeNull();
    expect(
      running({
        phase: "quoted",
        job: "j",
        ctu: 1,
        org: "alpha",
        deadline: null,
      }),
    ).toBe(false);
    expect(elapsed(0)).toBe("0 s");
  });
});
