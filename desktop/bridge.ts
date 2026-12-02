import { msg } from "./i18n";
import type { ConfigPayload } from "./toolOptions";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { translateError } from "./errors";
import type {
  CloudPhase,
  DeviceCode,
  Document,
  FileEntry,
  Job,
  LocalFolderProgress,
  LocalResult,
  LocalRun,
  CloudReport,
  ReportBody,
  ToolStatus,
  Workspace,
} from "./types";

export const native = isTauri();
export interface AnalysisOptions {
  config: string | null;
  compileCommands: string | null;
}
export interface AnalyserStatus {
  available: { version: string; bytes: number } | null;
  installedVersion: string | null;
  path: string | null;
  received: number | null;
  prerequisite?: string | null;
  managedError?: string | null;
}
export interface LocalToolCapabilities {
  version: string | null;
  stackLimit: boolean;
  smtTimeoutMs: boolean;
}
export interface LocalToolOverrides {
  stackLimit?: number;
  smtTimeoutMs?: number;
}
function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!native)
    return Promise.reject(
      new Error(
        msg("Cette action nécessite l’application desktop. Lancez npm start."),
      ),
    );
  return invoke<T>(command, args);
}
export const desktop = {
  checkUpdate: () => call<string | null>("check_desktop_update"),
  downloadUpdate: (
    version: string,
    receive: (value: { received: number; total: number | null }) => void,
  ) => {
    const progress = new Channel<{ received: number; total: number | null }>();
    progress.onmessage = receive;
    return call<void>("download_desktop_update", { version, progress });
  },
  installUpdate: (version: string) =>
    call<void>("install_desktop_update", { version }),
  chooseWorkspace: () => call<Workspace | null>("choose_workspace"),
  /** Starts a cloud run on the open folder; it stops at the quote. */
  startCloudRun: (
    workspaceId: string,
    org: string,
    tools: string[] = [],
    config?: ConfigPayload,
  ) =>
    call<void>("cloud_run_start", {
      workspaceId,
      org,
      tools,
      ...(config ? { config } : {}),
    }),
  cloudRunStatus: () => call<CloudPhase>("cloud_run_status"),
  /** Approves the quote. This is the call that spends CTU. */
  confirmCloudRun: (job: string) => call<void>("cloud_run_confirm", { job }),
  /** Stops a run, or refuses its quote; the organisation names the job. */
  cancelCloudRun: (job?: string) => call<void>("cloud_run_cancel", { job }),
  /** The folders and ctrace executable the previous session left behind. */
  restoreSession: () =>
    call<{ workspaces: Workspace[]; analyser: string | null }>(
      "restore_session",
    ),
  /** Every folder open now, in the order they were opened. */
  workspaces: () => call<Workspace[]>("workspaces"),
  /** Closes one folder; the files on disk are untouched. */
  closeWorkspace: (id: string) => call<Workspace[]>("close_workspace", { id }),
  /** Where clones are kept, for Settings to show. */
  cloneLocation: () => call<string>("clone_location"),
  cloneRepository: (repository: string, existingOnly = false) =>
    call<Workspace | null>("clone_repository", { repository, existingOnly }),
  cancelClone: () => call<void>("cancel_clone"),
  files: (workspaceId: string, path = "", offset = 0) =>
    call<{ entries: FileEntry[]; total: number }>("list_files", {
      workspaceId,
      path,
      offset,
    }),
  read: (workspaceId: string, path: string) =>
    call<Document>("read_file", { workspaceId, path }),
  save: (
    workspaceId: string,
    path: string,
    content: string,
    revision: string,
  ) => call<Document>("save_file", { workspaceId, path, content, revision }),
  saveCopy: (workspaceId: string, path: string, content: string) =>
    call<Document>("save_file_copy", { workspaceId, path, content }),
  analyserStatus: () => call<AnalyserStatus>("analyser_status"),
  prepareAnalyser: () => call<string | null>("prepare_analyser"),
  installAnalyser: (version: string) =>
    call<string>("install_analyser", { version }),
  cancelAnalyserInstall: () => call<void>("cancel_analyser_install"),
  chooseAnalyser: () => call<string | null>("choose_analyser"),
  analysisOptions: () => call<AnalysisOptions>("analysis_options"),
  chooseAnalysisFile: (kind: keyof AnalysisOptions, clear = false) =>
    call<AnalysisOptions>("choose_analysis_file", { kind, clear }),
  workspaceRepositoryOrigin: (workspaceId: string) =>
    call<[string, string] | null>("workspace_repository_origin", {
      workspaceId,
    }),
  verifyFindingSource: (
    workspaceId: string,
    path: string,
    repository: string,
    host: string,
    commit: string,
    allowOtherHead?: boolean,
  ) =>
    call<Document>("verify_finding_source", {
      workspaceId,
      path,
      repository,
      host,
      commit,
      ...(allowOtherHead ? { allowOtherHead } : {}),
    }),
  openReportWorkspace: (orgId: string, jobId: string) =>
    call<Workspace | null>("open_report_workspace", { orgId, jobId }),
  rememberReportWorkspace: (
    orgId: string,
    jobId: string,
    workspaceId: string,
  ) => call<void>("remember_report_workspace", { orgId, jobId, workspaceId }),
  workspaceDiagnosticUploads: (workspaceId: string) =>
    call<{ id: string; org: string; startedAt: number }[]>(
      "workspace_diagnostic_uploads",
      { workspaceId },
    ),
  verifyDiagnosticFile: (
    workspaceId: string,
    runId: string,
    path: string,
    revision: string,
    orgId?: string,
  ) =>
    call<boolean>("verify_diagnostic_file", {
      workspaceId,
      runId,
      path,
      revision,
      ...(orgId ? { orgId } : {}),
    }),
  localHistory: (workspaceId: string) =>
    call<LocalRun[]>("local_history", { workspaceId }),
  openLocalArtifacts: (runId: string) =>
    call<void>("open_local_artifacts", { runId }),
  localHistoryReport: (workspaceId: string, runId: string) =>
    call<string | null>("local_history_report", { workspaceId, runId }),
  /** Analyses every source file in the open folder, one after another. */
  analyseLocalFolder: (workspaceId: string, overrides?: LocalToolOverrides) =>
    call<LocalResult>("analyse_local_folder", {
      workspaceId,
      ...(overrides ? { overrides } : {}),
    }),
  localAnalysisProgress: () =>
    call<LocalFolderProgress | null>("local_analysis_progress"),
  analyseLocal: (
    workspaceId: string,
    path: string,
    overrides?: LocalToolOverrides,
  ) =>
    call<LocalResult>("analyse_local", {
      workspaceId,
      path,
      ...(overrides ? { overrides } : {}),
    }),
  localToolCapabilities: () =>
    call<LocalToolCapabilities>("local_tool_capabilities"),
  /** Every file of the folder, relative, for finding one by name. */
  allFiles: (workspaceId: string) =>
    call<{ paths: string[]; partial: boolean }>("list_all_files", {
      workspaceId,
    }),
  /** Which of ctrace's external tools this machine has. */
  probeTools: () => call<ToolStatus[]>("probe_tools"),
  /** Repositories already cloned here, as owner/name. */
  clonedRepositories: () => call<string[]>("cloned_repositories"),
  /** Build files at the folder's root, for a tool-failure report. */
  supportOs: () => call<string>("support_os"),
  supportChooseFile: (workspaceId: string) =>
    call<string | null>("support_choose_file", { workspaceId }),
  supportCandidates: (workspaceId: string) =>
    call<{ name: string; bytes: number }[]>("support_candidates", {
      workspaceId,
    }),
  /** A text file the user chose to attach. */
  supportReadFile: (workspaceId: string, relative: string) =>
    call<string>("support_read_file", { workspaceId, relative }),
  /** Sends the report; resolves to its id, rejects with the platform's sentence. */
  supportSend: (report: ReportBody) => call<string>("support_send", { report }),
  supportMarkReported: (workspaceId: string, runId: string) =>
    call<void>("support_mark_reported", { workspaceId, runId }),
  cancelLocal: () => call<void>("cancel_local"),
  status: () =>
    native
      ? call<{ signedIn: boolean; baseUrl: string }>("cloud_status")
      : Promise.resolve({
          signedIn: false,
          baseUrl: "https://api.coretrace.fr/v1",
        }),
  login: () => call<DeviceCode>("login_start"),
  pollLogin: () => call<boolean>("login_poll"),
  cancelLogin: () => call<void>("login_cancel"),
  logout: () => call<void>("logout"),
  readCloud: <T>(resource: string, org?: string, id?: string, run?: string) =>
    call<T>("cloud_read", { resource, org, id, run }),
  analyseCloud: (
    org: string,
    installation: string,
    repository: string,
    reference: string,
    rerun: boolean,
    requestId: string,
  ) =>
    call<Job>("cloud_analyse", {
      org,
      installation,
      repository,
      reference,
      rerun,
      requestId,
    }),
  cancelCloud: (org: string, id: string) =>
    call<void>("cloud_cancel", { org, id }),
  report: (org: string, id: string, run: string) =>
    call<CloudReport>("cloud_report", { org, id, run }),
  /** Opens GitHub's authorisation in the system browser; resolves with the URL. */
  connectGitHub: () => call<string>("connect_github"),
  openAccount: (page: "device" | "dashboard" | "repositories" | "settings") =>
    call<void>("open_account", { page }),
  /** Opens the bundled third-party licence texts in the system viewer. */
  openNotices: () => call<void>("open_notices"),
  cloudUploadIgnoreRules: () => call<string>("cloud_upload_ignore_rules"),
  saveCloudUploadIgnoreRules: (rules: string) =>
    call<void>("save_cloud_upload_ignore_rules", { rules }),
};
export function errorMessage(error: unknown): string {
  return translateError(error instanceof Error ? error.message : String(error));
}
