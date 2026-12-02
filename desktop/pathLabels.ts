import type { Workspace } from "./types";

/** Keep extended-length paths for native I/O; present standard drive and share names. */
export function displayPath(path: string): string {
  if (/^\\\\\?\\UNC\\/i.test(path)) return "\\\\" + path.slice(8);
  if (/^\\\\\?\\[a-z]:\\/i.test(path)) return path.slice(4);
  return path;
}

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
  const paths = matches.map((root) =>
    displayPath(root.path).replaceAll("\\", "/"),
  );
  return pathLabel(displayPath(workspace.path).replaceAll("\\", "/"), paths);
}
