use crate::analysis::{adopt_analyser, AnalysisState};
use crate::upload_ignore::UploadIgnore;
use crate::workspace::{activate, root, Workspace, WorkspaceState};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use tauri::Manager;

/// Local runs kept per folder. Enough to see what was analysed lately and
/// reopen it; not an archive.
const LOCAL_RUNS_KEPT: usize = 20;
const LOCAL_REPORT_BYTES: usize = 1024 * 1024;
const LOCAL_REPORT_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const LOCAL_REPORT_READ_BYTES: u64 = 10 * 1024 * 1024;
const REPORT_STORAGE_VERSION: u8 = 1;
// The index is replaced atomically. Lock a stable sibling so another Desktop
// process cannot reconcile staged reports or overwrite a concurrent update.
fn lock_session(index: &Path) -> Result<std::fs::File, String> {
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(index.with_file_name("session.lock"))
        .map_err(|e| format!("Impossible d’ouvrir le verrou de la session locale : {e}"))?;
    lock.lock()
        .map_err(|e| format!("Impossible de verrouiller la session locale : {e}"))?;
    Ok(lock)
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCoverage {
    pub valid: usize,
    pub absent: usize,
    pub unavailable: usize,
    pub unreadable: usize,
}

/// Metadata for a local run. New report previews and full folder-run artifacts
/// live in separate files so browsing history only transfers this small row.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRun {
    pub id: String,
    /// Seconds since the Unix epoch. The interface formats it.
    pub started_at: u64,
    /// What was analysed: a file's path in the folder, or the folder itself.
    pub label: String,
    pub files: usize,
    pub exit_code: Option<i32>,
    pub cancelled: bool,
    pub warnings: Vec<String>,
    /// Only populated by legacy session files and the current analysis.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<String>,
    #[serde(default)]
    pub report_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report_unavailable: Option<ReportUnavailable>,
    #[serde(default)]
    pub artifacts_available: bool,
    #[serde(default)]
    pub coverage: Option<LocalCoverage>,
    /// Whether a report of this run was sent to the team.
    #[serde(default)]
    pub reported: bool,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReportUnavailable {
    SizeLimit,
    RetentionBudget,
    StorageError,
}

/// What the application remembers between sessions. Choosing the ctrace
/// executable and reopening the same folders every time is work the reader
/// already did once.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// The ctrace executable a local analysis runs.
    pub analyser: Option<PathBuf>,
    pub analyser_managed: Option<bool>,
    /// The folders that were open, in the order they were opened.
    pub workspaces: Vec<PathBuf>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    report_workspaces: HashMap<String, HashMap<String, ReportJobs>>,
    /// Recent local runs, by folder, newest first.
    pub local_runs: HashMap<String, Vec<LocalRun>>,
    #[serde(skip_serializing_if = "String::is_empty")]
    cloud_upload_ignore_rules: String,
    report_storage_version: u8,
    /// Full run artifacts to remove after their history rows have been committed away.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    retired_artifacts: Vec<String>,
}

type ReportJobs = HashMap<String, PathBuf>;

fn folder_key(folder: &Path) -> String {
    folder.display().to_string()
}

/// Adds a run to its folder's history, dropping the oldest past the cap.
pub fn remember_local_run(app: &tauri::AppHandle, folder: &Path, mut run: LocalRun) {
    let mut retired = Vec::new();
    let result = try_update(app, |path, settings| {
        let key = folder_key(folder);
        if let Some(report) = run.report.take() {
            match compress_report(&report) {
                Ok(bytes)
                    if report.len() as u64 <= LOCAL_REPORT_READ_BYTES
                        && bytes.len() <= LOCAL_REPORT_BYTES =>
                {
                    match write_report(path, &key, &run.id, &bytes) {
                        Ok(()) => {
                            run.report_available = true;
                            run.report_bytes = Some(bytes.len());
                        }
                        Err(error) => {
                            eprintln!("Session locale : {error}");
                            run.report_unavailable = Some(ReportUnavailable::StorageError);
                        }
                    }
                }
                Ok(_) => run.report_unavailable = Some(ReportUnavailable::SizeLimit),
                Err(error) => {
                    eprintln!("Session locale : {error}");
                    run.report_unavailable = Some(ReportUnavailable::StorageError);
                }
            }
        }
        let mut removed = insert_history_row(path, settings, key, run, &mut retired);
        removed.extend(trim_report_budget(
            path,
            &mut settings.local_runs,
            LOCAL_REPORT_TOTAL_BYTES,
        ));
        Ok(removed)
    });
    match result {
        Ok(()) => purge_retired_artifacts(app, &retired),
        Err(reason) => eprintln!("Session locale : {reason}"),
    }
}

fn insert_history_row(
    path: &Path,
    settings: &mut Settings,
    key: String,
    run: LocalRun,
    retired: &mut Vec<String>,
) -> Vec<PathBuf> {
    let runs = settings.local_runs.entry(key.clone()).or_default();
    runs.insert(0, run);
    let mut removed = Vec::new();
    for run in runs.drain(LOCAL_RUNS_KEPT.min(runs.len())..) {
        removed.push(report_path(path, &key, &run.id));
        if run.artifacts_available {
            retired.push(run.id);
        }
    }
    settings.retired_artifacts.extend(retired.iter().cloned());
    removed
}

fn deleted_artifacts(
    retired: &[String],
    mut remove: impl FnMut(&str) -> Result<(), String>,
) -> HashSet<&str> {
    retired
        .iter()
        .filter_map(|id| match remove(id) {
            Ok(()) => Some(id.as_str()),
            Err(reason) => {
                eprintln!("Résultats locaux : {reason}");
                None
            }
        })
        .collect()
}

fn purge_retired_artifacts(app: &tauri::AppHandle, retired: &[String]) {
    let deleted = deleted_artifacts(retired, |id| {
        crate::analysis::remove_local_artifacts(app, id)
    });
    if deleted.is_empty() {
        return;
    }
    update(app, |_, settings| {
        settings
            .retired_artifacts
            .retain(|id| !deleted.contains(id.as_str()));
        Ok(Vec::new())
    });
}

/// Marks a run as reported, so the button says so after a restart too.
pub fn remember_reported(
    app: &tauri::AppHandle,
    folder: &Path,
    run_id: &str,
) -> Result<(), String> {
    try_update(app, |_, settings| {
        let run = settings
            .local_runs
            .get_mut(&folder_key(folder))
            .and_then(|runs| runs.iter_mut().find(|r| r.id == run_id))
            .ok_or("Analyse introuvable dans cet historique.")?;
        run.reported = true;
        Ok(Vec::new())
    })
}

/// Recent run metadata uses no report bodies over IPC.
#[tauri::command]
pub fn local_history(
    app: tauri::AppHandle,
    workspace: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
) -> Result<Vec<LocalRun>, String> {
    let folder = root(&workspace, &workspace_id)?;
    let mut settings = read_session(&app)?;
    Ok(settings
        .local_runs
        .remove(&folder_key(&folder))
        .unwrap_or_default())
}

#[tauri::command]
pub async fn local_history_report(
    app: tauri::AppHandle,
    workspace: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
    run_id: String,
) -> Result<Option<String>, String> {
    let key = folder_key(&root(&workspace, &workspace_id)?);
    let path = file(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = lock_session(&path)?;
        let settings = read_settings(&path)?;
        let run = settings
            .local_runs
            .get(&key)
            .and_then(|runs| runs.iter().find(|run| run.id == run_id))
            .ok_or("Analyse introuvable dans cet historique.")?;
        if !run.report_available {
            return Ok(None);
        }
        let report = std::fs::File::open(report_path(&path, &key, &run.id))
            .map_err(|e| format!("Impossible de lire le rapport conservé : {e}"))?;
        let mut text = String::new();
        // Previously embedded reports were already subject to this analyser limit.
        GzDecoder::new(report)
            .take(LOCAL_REPORT_READ_BYTES + 1)
            .read_to_string(&mut text)
            .map_err(|e| format!("Impossible de lire le rapport conservé : {e}"))?;
        if text.len() as u64 > LOCAL_REPORT_READ_BYTES {
            return Err(
                "Le rapport conservé dépasse la taille disponible dans l’application.".into(),
            );
        }
        Ok(Some(text))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Now, in seconds since the epoch; zero if the clock is before 1970.
pub fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("No configuration directory: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("session.json"))
}

fn report_path(session: &Path, folder: &str, run_id: &str) -> PathBuf {
    let hash = Sha256::new()
        .chain_update(folder)
        .chain_update([0])
        .chain_update(run_id)
        .finalize();
    session
        .with_file_name("local-history-reports")
        .join(format!("{hash:x}.sarif.gz"))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("No configuration directory")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temporary.write_all(bytes).map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary.persist(path).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    std::fs::File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn compress_report(report: &str) -> Result<Vec<u8>, String> {
    let mut compressed = GzEncoder::new(Vec::new(), Compression::fast());
    compressed
        .write_all(report.as_bytes())
        .map_err(|e| e.to_string())?;
    compressed.finish().map_err(|e| e.to_string())
}

fn write_report(path: &Path, folder: &str, run_id: &str, bytes: &[u8]) -> Result<(), String> {
    atomic_write(&report_path(path, folder, run_id), bytes)
}

fn trim_report_budget(
    path: &Path,
    folders: &mut HashMap<String, Vec<LocalRun>>,
    budget: usize,
) -> Vec<PathBuf> {
    let mut reports = Vec::new();
    let mut total = 0usize;
    for (folder, runs) in folders {
        for run in runs {
            if let Some(bytes) = run.report_bytes {
                total = total.saturating_add(bytes);
                reports.push((folder, run, bytes));
            }
        }
    }
    reports.sort_by(|(folder_a, a, _), (folder_b, b, _)| {
        (a.started_at, folder_a, &a.id).cmp(&(b.started_at, folder_b, &b.id))
    });
    let mut removed = Vec::new();
    for (folder, run, bytes) in reports {
        if total <= budget {
            break;
        }
        run.report_bytes = None;
        run.report_available = false;
        run.report_unavailable = Some(ReportUnavailable::RetentionBudget);
        removed.push(report_path(path, folder, &run.id));
        total -= bytes;
    }
    removed
}

fn save_settings(path: &Path, settings: &Settings) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?;
    atomic_write(path, &bytes)
}

fn read_settings(path: &Path) -> Result<Settings, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Ok(Settings {
                report_storage_version: REPORT_STORAGE_VERSION,
                ..Settings::default()
            })
        }
        Err(e) => return Err(format!("Impossible de lire la session locale : {e}")),
    };
    let mut settings: Settings = serde_json::from_slice(&bytes)
        .map_err(|e| format!("La session locale est illisible. Le fichier a été conservé : {e}"))?;
    let recover_sidecars = settings.report_storage_version < REPORT_STORAGE_VERSION;
    settings.report_storage_version = REPORT_STORAGE_VERSION;
    let mut migrated = recover_sidecars;
    for (folder, runs) in &mut settings.local_runs {
        for run in runs {
            if let Some(report) = run.report.take() {
                // Older reports retain their original bytes; the size cap applies to new history.
                let compressed = compress_report(&report)?;
                write_report(path, folder, &run.id, &compressed)?;
                run.report_available = true;
                run.report_bytes = Some(compressed.len());
                migrated = true;
            } else if recover_sidecars && !run.report_available && run.report_unavailable.is_none()
            {
                // Older builds preserve run IDs but discard fields they do not recognize.
                if let Ok(artifact) = std::fs::metadata(report_path(path, folder, &run.id)) {
                    if artifact.is_file() {
                        run.report_available = true;
                        run.report_bytes = usize::try_from(artifact.len()).ok();
                    }
                }
            }
        }
    }
    if migrated {
        // Commit metadata only once all its referenced reports are persisted.
        save_settings(path, &settings)?;
    }
    Ok(settings)
}

fn cleanup_orphan_reports(path: &Path, settings: &Settings) {
    if !path.is_file() {
        return;
    }
    let dir = path.with_file_name("local-history-reports");
    let Ok(files) = std::fs::read_dir(dir) else {
        return;
    };
    let retained: HashSet<_> = settings
        .local_runs
        .iter()
        .flat_map(|(folder, runs)| {
            runs.iter()
                .filter(|run| run.report_available)
                .map(|run| report_path(path, folder, &run.id))
        })
        .collect();
    for file in files.flatten() {
        let path = file.path();
        let name = file.file_name();
        let expected = name
            .to_str()
            .and_then(|name| name.strip_suffix(".sarif.gz"))
            .is_some_and(|hash| hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()));
        if expected && !retained.contains(&path) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn read_session(app: &tauri::AppHandle) -> Result<Settings, String> {
    let path = file(app)?;
    let _lock = lock_session(&path)?;
    read_settings(&path)
}

#[tauri::command]
pub fn cloud_upload_ignore_rules(app: tauri::AppHandle) -> Result<String, String> {
    Ok(read_session(&app)?.cloud_upload_ignore_rules)
}

#[tauri::command]
pub fn save_cloud_upload_ignore_rules(app: tauri::AppHandle, rules: String) -> Result<(), String> {
    UploadIgnore::parse(&rules)?;
    try_update(&app, |_, settings| {
        settings.cloud_upload_ignore_rules = rules;
        Ok(Vec::new())
    })
}

pub(crate) fn try_update(
    app: &tauri::AppHandle,
    change: impl FnOnce(&Path, &mut Settings) -> Result<Vec<PathBuf>, String>,
) -> Result<(), String> {
    let path = file(app)?;
    let _lock = lock_session(&path)?;
    let mut settings = read_settings(&path)?;
    let removed = change(&path, &mut settings)?;
    save_settings(&path, &settings)?;
    for report in removed {
        let _ = std::fs::remove_file(report);
    }
    Ok(())
}

fn update(
    app: &tauri::AppHandle,
    change: impl FnOnce(&Path, &mut Settings) -> Result<Vec<PathBuf>, String>,
) {
    if let Err(reason) = try_update(app, change) {
        eprintln!("Session locale : {reason}");
    }
}

/// Records the executable, keeping the folders already remembered.
pub fn remember_analyser(app: &tauri::AppHandle, analyser: PathBuf, managed: bool) {
    update(app, |_, settings| {
        settings.analyser = Some(analyser);
        settings.analyser_managed = Some(managed);
        Ok(Vec::new())
    });
}

/// Records the open folders, keeping the executable already remembered.
pub fn remember_workspaces(app: &tauri::AppHandle, workspaces: Vec<PathBuf>) {
    update(app, |_, settings| {
        settings.workspaces = workspaces;
        Ok(Vec::new())
    });
}

pub(crate) fn report_workspace(
    app: &tauri::AppHandle,
    api: &str,
    org_id: &str,
    job_id: &str,
) -> Result<Option<PathBuf>, String> {
    Ok(read_session(app)?.report_workspace(api, org_id, job_id))
}

pub(crate) fn remember_report_workspace(
    app: &tauri::AppHandle,
    api: String,
    org_id: String,
    job_id: String,
    folder: PathBuf,
) -> Result<(), String> {
    try_update(app, |_, settings| {
        settings.link_report_workspace(api, org_id, job_id, folder);
        Ok(Vec::new())
    })
}

pub(crate) fn recover_report_workspace(
    app: &tauri::AppHandle,
    api: String,
    org_id: String,
    job_id: String,
    folder: PathBuf,
) -> Result<PathBuf, String> {
    let mut selected = folder;
    try_update(app, |_, settings| {
        selected = settings
            .report_jobs_mut(api, org_id)
            .entry(job_id)
            .or_insert_with(|| selected.clone())
            .clone();
        Ok(Vec::new())
    })?;
    Ok(selected)
}

impl Settings {
    fn report_workspace(&self, api: &str, org_id: &str, job_id: &str) -> Option<PathBuf> {
        self.report_workspaces
            .get(api)?
            .get(org_id)?
            .get(job_id)
            .cloned()
    }

    fn link_report_workspace(&mut self, api: String, org: String, job: String, folder: PathBuf) {
        self.report_jobs_mut(api, org).insert(job, folder);
    }

    fn report_jobs_mut(&mut self, api: String, org: String) -> &mut ReportJobs {
        self.report_workspaces
            .entry(api)
            .or_default()
            .entry(org)
            .or_default()
    }
}

/// What the previous session left behind.
#[derive(Serialize)]
pub struct RestoredSession {
    pub workspaces: Vec<Workspace>,
    pub analyser: Option<String>,
}

/// Reopens the folders the last session had and makes the analyser it chose
/// the one a run will use. Anything that has since been moved or deleted is
/// dropped: a remembered path is a convenience, never a requirement.
///
/// The executable is adopted here, not merely reported. Handing the interface
/// a path while leaving the analysis state empty showed the reader a
/// configured analyser that every run then refused to find.
#[tauri::command]
pub fn restore_session(
    app: tauri::AppHandle,
    workspace: tauri::State<'_, WorkspaceState>,
    analysis: tauri::State<'_, AnalysisState>,
) -> Result<RestoredSession, String> {
    let remembered = {
        let path = file(&app)?;
        let _lock = lock_session(&path)?;
        let settings = read_settings(&path)?;
        // A crash between an artifact and its index commit may leave only an orphan.
        cleanup_orphan_reports(&path, &settings);
        settings
    };
    // Retry deletions interrupted after the history index commit. Directories
    // without journal entries may still belong to an active analysis.
    purge_retired_artifacts(&app, &remembered.retired_artifacts);
    analysis.custom_analyser.store(
        remembered.analyser_managed == Some(false)
            && remembered
                .analyser
                .as_deref()
                .is_some_and(|path| path.is_file()),
        std::sync::atomic::Ordering::Release,
    );
    let mut open = Vec::new();
    for path in remembered.workspaces {
        if let Ok(restored) = activate(&workspace, path) {
            open.push(restored);
        }
    }
    Ok(RestoredSession {
        workspaces: open,
        analyser: remembered
            .analyser
            .and_then(|path| adopt_analyser(&analysis, path).ok()),
    })
}

/// Opens the bundled third-party licence texts in the system's text viewer.
/// The file is generated by scripts/generate-third-party-notices.cjs.
#[tauri::command]
pub fn open_notices(app: tauri::AppHandle) -> Result<(), String> {
    let path = app
        .path()
        .resolve(
            "THIRD_PARTY_NOTICES.txt",
            tauri::path::BaseDirectory::Resource,
        )
        .map_err(|e| e.to_string())?;
    open::that_detached(path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_folder_links_persist_independently_of_open_folders_and_are_scoped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        std::fs::write(&path, b"{}").unwrap();
        let mut settings = read_settings(&path).unwrap();
        let project = PathBuf::from("project");
        let other = PathBuf::from("other-project");
        assert_eq!(settings.report_workspace("api", "org", "job"), None);
        settings.link_report_workspace("api".into(), "org".into(), "job".into(), project.clone());
        settings.link_report_workspace("api".into(), "other".into(), "job".into(), other.clone());
        save_settings(&path, &settings).unwrap();

        let restored = read_settings(&path).unwrap();
        assert!(restored.workspaces.is_empty());
        assert_eq!(
            restored.report_workspace("api", "org", "job"),
            Some(project)
        );
        assert_eq!(
            restored.report_workspace("api", "other", "job"),
            Some(other)
        );
        assert_eq!(restored.report_workspace("other-api", "org", "job"), None);
        assert_eq!(restored.report_workspace("api", "org", "other-job"), None);
    }

    #[test]
    fn upload_rules_default_to_empty_and_survive_session_updates() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        std::fs::write(&path, b"{}").unwrap();
        let mut settings = read_settings(&path).unwrap();
        assert!(settings.cloud_upload_ignore_rules.is_empty());

        let rules = "docs/\n**/*.png";
        settings.cloud_upload_ignore_rules = rules.into();
        save_settings(&path, &settings).unwrap();
        let mut restored = read_settings(&path).unwrap();
        restored.workspaces.push(PathBuf::from("a"));
        save_settings(&path, &restored).unwrap();
        assert_eq!(
            read_settings(&path).unwrap().cloud_upload_ignore_rules,
            rules
        );
    }

    #[test]
    fn concurrent_sessions_preserve_each_index_update() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.json");
        std::thread::scope(|scope| {
            for id in 0..8 {
                let path = &path;
                scope.spawn(move || {
                    let _lock = lock_session(path).unwrap();
                    let mut settings = read_settings(path).unwrap();
                    settings.workspaces.push(PathBuf::from(id.to_string()));
                    save_settings(path, &settings).unwrap();
                });
            }
        });
        assert_eq!(read_settings(&path).unwrap().workspaces.len(), 8);
    }
    use serde_json::json;

    #[test]
    fn migrates_existing_reports_to_scoped_files_without_sending_their_bodies() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        let body = "a".repeat(64 * 1024);
        let runs: Vec<_> = (0..20)
            .map(|id| {
                json!({
                    "id": id.to_string(), "startedAt": 3, "label": "src/main.c",
                    "files": 1, "exitCode": 0, "cancelled": false,
                    "warnings": [], "report": &body, "reported": true
                })
            })
            .collect();
        let old = serde_json::to_vec(&json!({
            "workspaces": ["workspace-a"],
            "local_runs": { "workspace-a": runs, "workspace-b": [runs[0].clone()] }
        }))
        .unwrap();
        std::fs::write(&path, &old).unwrap();
        let before = std::time::Instant::now();
        let migrated = read_settings(&path).unwrap();
        let migration = before.elapsed();
        assert_eq!(migrated.workspaces, vec![PathBuf::from("workspace-a")]);
        let run = &migrated.local_runs["workspace-a"][0];
        assert!(run.reported && run.report_available && run.report.is_none());
        let report = report_path(&path, "workspace-a", &run.id);
        assert_ne!(report, report_path(&path, "workspace-b", &run.id));
        let mut restored_body = String::new();
        GzDecoder::new(std::fs::File::open(report).unwrap())
            .read_to_string(&mut restored_body)
            .unwrap();
        assert_eq!(restored_body, body);

        let ipc = serde_json::to_vec(&migrated.local_runs["workspace-a"]).unwrap();
        assert!(ipc.len() < 5_000);
        let start = std::time::Instant::now();
        let restored = read_settings(&path).unwrap();
        let restart = start.elapsed();
        assert_eq!(restored.local_runs["workspace-a"].len(), 20);
        eprintln!(
            "21 x 64 KiB legacy reports: session {} -> {} bytes; history IPC {} bytes; migration {:?}; restart {:?}",
            old.len(), std::fs::metadata(path).unwrap().len(), ipc.len(), migration, restart
        );
    }

    #[test]
    fn report_budget_counts_all_folders_and_keeps_compressible_large_reports() {
        let report = "a".repeat(3 * 1024 * 1024);
        assert!(compress_report(&report).unwrap().len() < LOCAL_REPORT_BYTES);

        let entry = |id: &str, started_at| LocalRun {
            id: id.into(),
            started_at,
            label: "src".into(),
            files: 1,
            exit_code: Some(0),
            cancelled: false,
            warnings: vec![],
            report: None,
            report_available: true,
            report_bytes: Some(600),
            report_unavailable: None,
            artifacts_available: false,
            coverage: None,
            reported: false,
        };
        let mut folders = HashMap::from([
            ("older".into(), vec![entry("a", 100)]),
            ("newer".into(), vec![entry("b", 200)]),
        ]);
        assert_eq!(
            trim_report_budget(Path::new("/settings/session.json"), &mut folders, 1000).len(),
            1
        );
        assert!(!folders["older"][0].report_available);
        assert!(matches!(
            folders["older"][0].report_unavailable,
            Some(ReportUnavailable::RetentionBudget)
        ));
        assert!(folders["newer"][0].report_available);
    }

    #[test]
    fn startup_removes_only_unreferenced_artifacts_from_interrupted_updates() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        let body = "retained SARIF";
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({
                "local_runs": { "workspace": [{
                    "id": "keep", "startedAt": 3, "label": "src/main.c",
                    "files": 1, "exitCode": 0, "cancelled": false,
                    "warnings": [], "report": body
                }] }
            }))
            .unwrap(),
        )
        .unwrap();
        let settings = read_settings(&path).unwrap();
        write_report(
            &path,
            "workspace",
            "orphan",
            &compress_report("orphaned").unwrap(),
        )
        .unwrap();
        let kept = report_path(&path, "workspace", "keep");
        let orphan = report_path(&path, "workspace", "orphan");
        assert!(kept.exists() && orphan.exists());
        cleanup_orphan_reports(&path, &settings);
        assert!(kept.exists() && !orphan.exists());
    }

    #[test]
    fn report_indexes_recover_after_an_older_build_rewrites_the_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        let body = compress_report("report survived rollback").unwrap();
        write_report(&path, "workspace", "run-id", &body).unwrap();
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({
                "local_runs": { "workspace": [{
                    "id": "run-id", "startedAt": 3, "label": "src/main.c",
                    "files": 1, "exitCode": 0, "cancelled": false,
                    "warnings": [], "report": null
                }] }
            }))
            .unwrap(),
        )
        .unwrap();
        let settings = read_settings(&path).unwrap();
        let recovered = &settings.local_runs["workspace"][0];
        assert!(recovered.report_available);
        assert_eq!(recovered.report_bytes, Some(body.len()));
        cleanup_orphan_reports(&path, &settings);
        assert!(report_path(&path, "workspace", "run-id").exists());
    }

    #[test]
    fn only_dropped_history_rows_schedule_raw_artifacts_for_deletion() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("session.json");
        let folder = "workspace".to_string();
        let make_run = |id: usize| LocalRun {
            id: id.to_string(),
            started_at: id as u64,
            label: "src".into(),
            files: 1,
            exit_code: Some(0),
            cancelled: false,
            warnings: vec![],
            report: None,
            report_available: true,
            report_bytes: Some(50),
            report_unavailable: None,
            artifacts_available: true,
            coverage: None,
            reported: false,
        };
        let mut settings = Settings::default();
        for id in 0..=LOCAL_RUNS_KEPT {
            insert_history_row(
                &path,
                &mut settings,
                folder.clone(),
                make_run(id),
                &mut Vec::new(),
            );
        }
        assert_eq!(settings.retired_artifacts, ["0"]);
        assert_eq!(settings.local_runs[&folder].len(), LOCAL_RUNS_KEPT);

        trim_report_budget(&path, &mut settings.local_runs, 0);
        assert_eq!(settings.retired_artifacts, ["0"]);
        save_settings(&path, &settings).unwrap();
        let restored = read_settings(&path).unwrap();
        assert_eq!(restored.retired_artifacts, ["0"]);
        assert!(
            deleted_artifacts(&restored.retired_artifacts, |_| Err("file locked".into()))
                .is_empty()
        );
        assert_eq!(
            deleted_artifacts(&restored.retired_artifacts, |_| Ok(())),
            HashSet::from(["0"])
        );
    }

    #[test]
    fn a_corrupt_session_is_left_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        std::fs::write(&path, b"{truncated").unwrap();
        assert!(read_settings(&path).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"{truncated");
    }
}
