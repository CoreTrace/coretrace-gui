import type { Finding } from "./types";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}
export function parseFindings(
  text: string,
  tool?: string,
  origin?: "local" | "cloud",
): Finding[] {
  const finding = (value: unknown): Finding | null => {
    if (!record(value) || typeof value.message !== "string") return null;
    const location = record(value.location) ? value.location : undefined;
    const line = location?.line;
    return {
      rule: String(value.rule_id ?? ""),
      level: String(value.level ?? "note"),
      message: value.message,
      path: typeof location?.path === "string" ? location.path : "",
      line:
        typeof line === "number" && Number.isSafeInteger(line) && line > 0
          ? line
          : undefined,
      tool: typeof value.tool === "string" ? value.tool : tool,
      ...(origin ? { origin } : {}),
    };
  };
  if (!text.trim()) throw new Error("Le rapport est vide ou illisible.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const findings = text.split("\n").flatMap((line) => {
      try {
        const f = finding(JSON.parse(line));
        return f ? [f] : [];
      } catch {
        return [];
      }
    });
    if (!findings.length && text.trim())
      throw new Error(
        "Rapport illisible : aucun résultat valide n’a pu être chargé.",
      );
    return findings;
  }
  if (!record(parsed)) throw new Error("Format de rapport non reconnu.");
  // A folder analysis merges both shapes into one report.
  const flat = Array.isArray(parsed.findings)
    ? parsed.findings.map(finding).filter((f): f is Finding => f !== null)
    : [];
  if (Array.isArray(parsed.runs)) {
    const malformed = parsed.runs.some(
      (run) =>
        !record(run) ||
        ("results" in run &&
          (!Array.isArray(run.results) ||
            (run.results.length > 0 &&
              !run.results.some(
                (result) =>
                  record(result) &&
                  record(result.message) &&
                  typeof result.message.text === "string",
              )))),
    );
    const sarif = parsed.runs.flatMap((run) => {
      if (!record(run) || !Array.isArray(run.results)) return [];
      const driver =
        record(run.tool) && record(run.tool.driver)
          ? run.tool.driver
          : undefined;
      const runTool = typeof driver?.name === "string" ? driver.name : tool;
      return run.results.flatMap((result) => {
        if (
          !record(result) ||
          !record(result.message) ||
          typeof result.message.text !== "string"
        )
          return [];
        const location = Array.isArray(result.locations)
          ? result.locations[0]?.physicalLocation
          : undefined;
        const component =
          record(result.rule) && record(result.rule.toolComponent)
            ? result.rule.toolComponent
            : undefined;
        const line = Number(location?.region?.startLine);
        return [
          {
            rule: String(result.ruleId ?? ""),
            level: String(result.level ?? "warning"),
            message: result.message.text,
            path: String(location?.artifactLocation?.uri ?? ""),
            line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
            tool:
              typeof component?.name === "string" ? component.name : runTool,
            ...(origin ? { origin } : {}),
          },
        ];
      });
    });
    if (malformed && !flat.length && !sarif.length)
      throw new Error("Format de rapport non reconnu.");
    return flat.concat(sarif);
  }
  if (Array.isArray(parsed.findings)) {
    if (parsed.findings.length && !flat.length)
      throw new Error("Format de rapport non reconnu.");
    return flat;
  }
  const single = finding(parsed);
  if (!single) throw new Error("Format de rapport non reconnu.");
  return [single];
}
