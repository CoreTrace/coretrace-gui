import type { components } from "./platform-schema";

export type Me = components["schemas"]["Me"];
export type Limits = components["schemas"]["Limits"];
export type Job = components["schemas"]["Job"];
export type Tool = components["schemas"]["Tool"] & {
  config_schema?: Record<string, unknown>;
  config_ui?: Record<string, unknown>;
};
export type Plan = components["schemas"]["Plan"];
export type Installation = components["schemas"]["ScmInstallation"];
export type Repository = components["schemas"]["ScmRepo"] & {
  installation: string;
};
export type Member = components["schemas"]["Member"];
export interface Workspace {
  id: string;
  name: string;
  path: string;
}
export interface FileEntry {
  name: string;
  path: string;
  directory: boolean;
}
export interface SourceExcerpt {
  project: string;
  path: string;
  line: number;
  firstLine: number;
  lines: string[];
  revision?: string;
  matchesAnalysis?: boolean;
}

export interface Document {
  content: string;
  revision: string;
}
export interface LocalCoverage {
  valid: number;
  absent: number;
  unavailable: number;
  unreadable: number;
}
/** A local run as the history keeps it. The selected body is loaded separately. */
export interface LocalRun {
  id: string;
  startedAt: number;
  label: string;
  files: number;
  exitCode: number | null;
  cancelled: boolean;
  warnings: string[];
  reportAvailable: boolean;
  reportUnavailable?: "sizeLimit" | "retentionBudget" | "storageError";
  artifactsAvailable?: boolean;
  coverage?: LocalCoverage | null;
  /** Whether a report of this run was sent to the team. */
  reported: boolean;
}
export interface LocalFolderCounts {
  discovered: number;
  completed: number;
  skipped: number;
  failed: number;
}

export interface LocalFolderProgress {
  discovering: boolean;
  counts: LocalFolderCounts;
}

export interface LocalResult {
  /** The history entry this result became; a report refers to it. */
  runId: string;
  warnings?: string[];
  coverage?: LocalCoverage | null;
  historical?: LocalRun;
  artifactsAvailable?: boolean;
  historyReportError?: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  report: string | null;
  cancelled: boolean;
  counts?: LocalFolderCounts | null;
}
/** Whether a tool ctrace calls can be found on this machine. */
export interface ToolStatus {
  name: string;
  found: boolean;
  version?: string | null;
  origin?: "ctrace" | "distribution" | "configured" | null;
  action?: string | null;
  setupIssue?: ToolIssue | null;
}
export interface ToolIssue {
  kind:
    | "configuration"
    | "configurationSize"
    | "lookup"
    | "metadata"
    | "unsupported"
    | "download"
    | "integrity"
    | "pythonMissing"
    | "environment"
    | "launch"
    | "version"
    | "storage";
  detail?: string | null;
}
/** What the desktop sends when a tool failed. */
export interface ReportBody {
  tools: string[];
  signature: string;
  ctrace_version: string;
  desktop_version: string;
  os: string;
  libraries: string;
  log: string;
  files: { name: string; content: string }[];
}
export interface DeviceCode {
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
}
export type CloudReport =
  | { kind: "available"; text: string }
  | { kind: "unavailable"; reason: string }
  | { kind: "unreadable"; reason: string };

export type FindingSource =
  | { kind: "upload"; orgId: string; jobId: string }
  | {
      kind: "workspace";
      workspace: Workspace;
      historical?: boolean;
      runId?: string;
    }
  | { kind: "revision"; repository: string; host: string; commit: string }
  | { kind: "unknown" };

export interface Finding {
  id?: string;
  rule: string;
  level: string;
  path: string;
  line?: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
  message: string;
  tool?: string;
  /** Which machine ran the tool. Otherwise the two are indistinguishable. */
  origin?: "local" | "cloud";
}
export interface WorkspaceDiagnostics {
  runId: string;
  findings: Finding[];
  scm?: { repository: string; host: string; commit: string };
}

export type Page =
  "home" | "analyses" | "repositories" | "workspace" | "settings";

/** Where a cloud run has got to, as the Rust side reports it. */
export interface QuotedTool {
  id: string;
  version: string;
  config?: Record<string, unknown>;
  options?: {
    name: string;
    value?: unknown;
    source: "request" | "default" | "tool_default";
  }[];
}

export type CloudPhase =
  | { phase: "idle" }
  | { phase: "packing"; files: number; bytes: number }
  | { phase: "uploading"; files: number; total: number; transferred: number }
  | { phase: "verifying" }
  | { phase: "quoting" }
  | {
      phase: "quoted";
      job: string;
      ctu: number;
      org: string;
      deadline: string | null;
      tools?: QuotedTool[];
    }
  | { phase: "expired"; job: string; org: string }
  | { phase: "running"; job: string }
  | { phase: "stop_requested" }
  | { phase: "done"; job: string }
  | { phase: "failed"; reason: string }
  | { phase: "rejected"; job: string; reason: string }
  | { phase: "detached"; job: string; reason: string }
  | { phase: "cancelled"; spent: boolean };
