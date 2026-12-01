use crate::analysis::{adopt_analyser, AnalysisState};
use crate::workspace::{activate, root, Workspace, WorkspaceState};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

/// Local runs kept per folder. Enough to see what was analysed lately and
/// reopen it; not an archive.
const LOCAL_RUNS_KEPT: usize = 20;
const LOCAL_REPORT_BYTES: usize = 1024 * 1024;
static SESSION_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCoverage {
    pub valid: usize,
    pub absent: usize,
    pub unavailable: usize,
    pub unreadable: usize,
}

/// One analysis run on this machine, as the history shows it. The tool's raw
/// output is not kept: it is large, and the report is what the reader comes
/// back for.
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
    #[serde(default)]
    pub coverage: Option<LocalCoverage>,
    /// Whether a report of this run was sent to the team.
    #[serde(default)]
    pub reported: bool,
}

/// What the application remembers between sessions. Choosing the ctrace
/// executable and reopening the same folders every time is work the reader
/// already did once.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// The ctrace executable a local analysis runs.
    pub analyser: Option<PathBuf>,
    /// The folders that were open, in the order they were opened.
    pub workspaces: Vec<PathBuf>,
    /// Recent local runs, by folder, newest first.
    pub local_runs: HashMap<String, Vec<LocalRun>>,
}

fn folder_key(folder: &Path) -> String {
    folder.display().to_string()
}

/// Adds a run to its folder's history, dropping the oldest past the cap.
pub fn remember_local_run(app: &tauri::AppHandle, folder: &Path, mut run: LocalRun) {
    update(app, |path, settings| {
        let key = folder_key(folder);
        if let Some(report) = run
            .report
            .take()
            .filter(|report| report.len() <= LOCAL_REPORT_BYTES)
        {
            write_report(path, &key, &run.id, &report)?;
            run.report_available = true;
        }
        let runs = settings.local_runs.entry(key.clone()).or_default();
        runs.insert(0, run);
        Ok(runs
            .drain(LOCAL_RUNS_KEPT.min(runs.len())..)
            .map(|run| report_path(path, &key, &run.id))
            .collect())
    });
}

/// Marks a run as reported, so the button says so after a restart too.
pub fn remember_reported(app: &tauri::AppHandle, folder: &Path, run_id: &str) {
    update(app, |_, settings| {
        if let Some(runs) = settings.local_runs.get_mut(&folder_key(folder)) {
            for run in runs.iter_mut().filter(|r| r.id == run_id) {
                run.reported = true;
            }
        }
        Ok(Vec::new())
    });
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
        let _lock = SESSION_LOCK.lock().unwrap();
        let settings = read_settings(&path)?;
        let run = settings
            .local_runs
            .get(&key)
            .and_then(|runs| runs.iter().find(|run| run.id == run_id))
            .ok_or("Analyse introuvable dans cet historique.")?;
        if !run.report_available {
            return Ok(None);
        }
        std::fs::read_to_string(report_path(&path, &key, &run.id))
            .map(Some)
            .map_err(|e| format!("Impossible de lire le rapport conservé : {e}"))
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
        .join(format!("{hash:x}.sarif"))
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("No configuration directory")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    temporary.write_all(bytes).map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn write_report(path: &Path, folder: &str, run_id: &str, report: &str) -> Result<(), String> {
    atomic_write(&report_path(path, folder, run_id), report.as_bytes())
}

fn save_settings(path: &Path, settings: &Settings) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?;
    atomic_write(path, &bytes)
}

fn read_settings(path: &Path) -> Result<Settings, String> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Settings::default()),
        Err(e) => return Err(format!("Impossible de lire la session locale : {e}")),
    };
    let mut settings: Settings = serde_json::from_slice(&bytes)
        .map_err(|e| format!("La session locale est illisible. Le fichier a été conservé : {e}"))?;
    let mut migrated = false;
    for (folder, runs) in &mut settings.local_runs {
        for run in runs {
            if let Some(report) = run.report.take() {
                // Older reports retain their original bytes; the size cap applies to new history.
                write_report(path, folder, &run.id, &report)?;
                run.report_available = true;
                migrated = true;
            }
        }
    }
    if migrated {
        // Commit metadata only once all its referenced reports are persisted.
        save_settings(path, &settings)?;
    }
    Ok(settings)
}

fn read_session(app: &tauri::AppHandle) -> Result<Settings, String> {
    let path = file(app)?;
    let _lock = SESSION_LOCK.lock().unwrap();
    read_settings(&path)
}

fn update(
    app: &tauri::AppHandle,
    change: impl FnOnce(&Path, &mut Settings) -> Result<Vec<PathBuf>, String>,
) {
    let result = (|| {
        let path = file(app)?;
        let _lock = SESSION_LOCK.lock().unwrap();
        let mut settings = read_settings(&path)?;
        let removed = change(&path, &mut settings)?;
        save_settings(&path, &settings)?;
        for report in removed {
            let _ = std::fs::remove_file(report);
        }
        Ok::<(), String>(())
    })();
    if let Err(reason) = result {
        eprintln!("Session locale : {reason}");
    }
}

/// Records the executable, keeping the folders already remembered.
pub fn remember_analyser(app: &tauri::AppHandle, analyser: PathBuf) {
    update(app, |_, settings| {
        settings.analyser = Some(analyser);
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
    let remembered = read_session(&app)?;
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
        assert_eq!(std::fs::read_to_string(report).unwrap(), body);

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
    fn a_corrupt_session_is_left_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.json");
        std::fs::write(&path, b"{truncated").unwrap();
        assert!(read_settings(&path).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"{truncated");
    }
}
