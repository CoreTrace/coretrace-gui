import { expect, it } from "vitest";
import { ReportCache } from "./reportCache";

it("evicts the least recently used reports and rejects an over-budget entry", () => {
  const cache = new ReportCache(600);
  cache.put("a", [], "a");
  cache.put("b", [], "b");
  expect(cache.get("a")).toEqual([]);
  cache.put("c", [], "c");
  expect(cache.get("b")).toBeUndefined();
  expect(cache.get("a")).toEqual([]);
  expect(cache.get("c")).toEqual([]);
  cache.put("large", [], "x".repeat(300));
  expect(cache.get("large")).toBeUndefined();
  expect(cache.get("a")).toEqual([]);
});
