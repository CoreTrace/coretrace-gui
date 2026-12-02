import { expect, it } from "vitest";
import { workspaceRelativePath } from "./model";
import { displayPath } from "./pathLabels";

it("displays regular drive and UNC paths without changing other path namespaces", () => {
  expect(displayPath("\\\\?\\C:\\Users\\tohru")).toBe("C:\\Users\\tohru");
  expect(displayPath("\\\\?\\UNC\\server\\share\\src")).toBe(
    "\\\\server\\share\\src",
  );
  for (const path of [
    "/usr/src",
    "src/main.c",
    "\\\\server\\share",
    "\\\\?\\Volume{guid}\\",
    "\\\\.\\pipe\\name",
  ]) {
    expect(displayPath(path)).toBe(path);
  }
});

it("keeps source navigation inside the same Windows drive or UNC workspace", () => {
  expect(
    workspaceRelativePath("\\\\?\\C:\\project\\a.c", "\\\\?\\C:\\project"),
  ).toBe("a.c");
  expect(
    workspaceRelativePath(
      "\\\\server\\share\\src\\a.c",
      "\\\\?\\UNC\\server\\share",
    ),
  ).toBe("src/a.c");
  expect(() =>
    workspaceRelativePath(
      "\\\\server\\elsewhere\\a.c",
      "\\\\?\\UNC\\server\\share",
    ),
  ).toThrow();
});
