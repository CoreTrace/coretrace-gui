import { afterEach, expect, it, vi } from "vitest";
import {
  ReportParser,
  type ParseRequest,
  type ParseResponse,
} from "./reportParser";
import { at } from "./testing";

afterEach(() => vi.unstubAllGlobals());

it("sends a report to the worker and releases pending requests when a view closes", async () => {
  const submitted: ParseRequest[] = [];
  class WorkerStub {
    onmessage?: (message: MessageEvent<ParseResponse>) => void;
    terminate = vi.fn();
    postMessage(request: ParseRequest) {
      submitted.push(request);
    }
  }
  const worker = new WorkerStub();
  vi.stubGlobal(
    "Worker",
    vi.fn(function () {
      return worker;
    }),
  );
  const parser = new ReportParser();
  const first = parser.parse('{"runs":[]}', "ctrace", "cloud");
  const second = parser.parse('{"findings":[]}', "stack", "cloud");
  expect(submitted.map(({ tool }) => tool)).toEqual(["ctrace", "stack"]);
  worker.onmessage?.(
    new MessageEvent("message", {
      data: { id: at(submitted, 1).id, findings: [] },
    }),
  );
  await expect(second).resolves.toEqual([]);
  const rejected = expect(first).rejects.toThrow("interrompue");
  parser.reset();
  await rejected;
  expect(worker.terminate).toHaveBeenCalledOnce();
});
