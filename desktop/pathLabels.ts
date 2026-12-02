import type { Workspace } from "./types";

export function pathLabel(path: string, paths: string[]): string {
  const segments = path.split("/");
  for (let length = 1; length <= segments.length; length++) {
    const suffix = segments.slice(-length).join("/");
    if (
      paths.every(
        (other) =>
          other === path || (!other.endsWith(`/${suffix}`) && other !== suffix),
      )
    ) {
      return suffix;
    }
  }
  return path;
}

export function workspaceLabel(workspace: Workspace, roots: Workspace[]) {
  const matches = roots.filter((root) => root.name === workspace.name);
  if (matches.length < 2) return workspace.name;
  const paths = matches.map((root) => root.path.replaceAll("\\", "/"));
  return pathLabel(workspace.path.replaceAll("\\", "/"), paths);
}
