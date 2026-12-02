use crate::diagnostics::{relative_path, remember_local, Revisions};
use crate::local_tool_options::{capabilities, LocalToolCapabilities, LocalToolOverrides};
use crate::workspace::{document_revision, resolve, root, WorkspaceState};
use serde::{de, Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::File,
    io::{BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime},
};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::oneshot,
};

#[derive(Default)]
pub struct AnalysisState {
    pub(crate) executable: Mutex<Option<PathBuf>>,
    pub(crate) custom_analyser: AtomicBool,
    options: Mutex<AnalysisOptions>,
    cancel: Mutex<Option<oneshot::Sender<()>>>,
    pub(crate) running: AtomicBool,
    /// Set when the reader stops a run. A folder is many child processes in
    /// turn, and stopping one of them is not stopping the analysis.
    stopped: Arc<AtomicBool>,
    folder_progress: Arc<Mutex<Option<FolderProgress>>>,
}
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisOptions {
    config: Option<PathBuf>,
    compile_commands: Option<PathBuf>,
    #[serde(skip)]
    overrides: LocalToolOverrides,
    managed_bin: Option<PathBuf>,
}

// Keep canonical paths for filesystem authorization; normalize only at the CLI boundary.
fn tool_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let value = path.to_string_lossy();
        let value = if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
            format!("//{unc}")
        } else {
            value.strip_prefix(r"\\?\").unwrap_or(&value).to_owned()
        };
        PathBuf::from(value.replace('\\', "/"))
    }
    #[cfg(not(windows))]
    path.to_owned()
}

fn database_entries(database: &Path) -> Option<Vec<serde_json::Value>> {
    let metadata = database.metadata().ok()?;
    if metadata.len() > 10 * 1024 * 1024 {
        return None;
    }
    serde_json::from_slice(&std::fs::read(database).ok()?).ok()
}

fn database_input(row: &serde_json::Value) -> Option<PathBuf> {
    let path = PathBuf::from(row["file"].as_str()?);
    let candidate = if path.is_absolute() {
        path
    } else {
        PathBuf::from(row["directory"].as_str()?).join(path)
    };
    candidate.canonicalize().ok()
}

fn database_paths(root: &Path, stopped: &AtomicBool) -> Vec<PathBuf> {
    let mut folders = vec![(root.to_owned(), 0_u8)];
    let mut databases = Vec::new();
    while let Some((folder, depth)) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(folder) else {
            continue;
        };
        for entry in entries.flatten() {
            if stopped.load(Ordering::Acquire) {
                return databases;
            }
            let path = entry.path();
            if path.is_file() && entry.file_name() == "compile_commands.json" {
                databases.push(path);
            } else if depth < 3
                && path.is_dir()
                && entry.file_name() != ".git"
                && entry.file_name() != "node_modules"
            {
                folders.push((path, depth + 1));
            }
        }
    }
    databases.sort();
    databases
}

fn discover_database(root: &Path, input: &Path) -> Option<PathBuf> {
    database_paths(root, &AtomicBool::new(false))
        .into_iter()
        .find(|path| {
            database_entries(path).is_some_and(|rows| {
                rows.iter()
                    .filter_map(database_input)
                    .any(|path| path == input)
            })
        })
}

fn index_databases(root: &Path, stopped: &AtomicBool) -> HashMap<PathBuf, PathBuf> {
    let mut index = HashMap::new();
    for database in database_paths(root, stopped) {
        if stopped.load(Ordering::Acquire) {
            break;
        }
        let Some(rows) = database_entries(&database) else {
            continue;
        };
        for row in &rows {
            if stopped.load(Ordering::Acquire) {
                return index;
            }
            if let Some(input) = database_input(row) {
                index.entry(input).or_insert_with(|| database.clone());
            }
        }
    }
    index
}

fn generated_database(root: &Path, input: &Path, destination: &Path) -> Result<PathBuf, String> {
    let compiler = if input
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("c"))
    {
        "clang"
    } else {
        "clang++"
    };
    let mut arguments = vec![
        compiler.into(),
        "-c".into(),
        tool_path(input).display().to_string(),
    ];
    let include = root.join("include");
    if include.is_dir() {
        arguments.insert(1, format!("-I{}", tool_path(&include).display()));
    }
    let database = destination.join("compile_commands.json");
    let rows = serde_json::json!([{
        "directory": tool_path(input.parent().unwrap_or(root)).display().to_string(),
        "file": tool_path(input).display().to_string(),
        "arguments": arguments,
    }]);
    std::fs::write(
        &database,
        serde_json::to_vec(&rows).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    Ok(database)
}

pub(crate) fn active_config(
    state: &AnalysisState,
) -> Result<(Option<PathBuf>, Option<PathBuf>), String> {
    let executable = state.executable.lock().map_err(|error| error.to_string())?;
    let options = state.options.lock().map_err(|error| error.to_string())?;
    Ok((executable.clone(), options.config.clone()))
}

#[tauri::command]
pub fn analysis_options(state: tauri::State<'_, AnalysisState>) -> Result<AnalysisOptions, String> {
    Ok(state.options.lock().map_err(|e| e.to_string())?.clone())
}

#[tauri::command]
pub async fn choose_analysis_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AnalysisState>,
    kind: String,
    clear: bool,
) -> Result<AnalysisOptions, String> {
    let title = match kind.as_str() {
        "config" => "Select the ctrace tool configuration",
        "compileCommands" => "Select compile_commands.json for this project",
        _ => return Err("Unknown analysis setting".into()),
    };
    let path = if clear {
        None
    } else {
        let Some(file) = app
            .dialog()
            .file()
            .set_title(title)
            .add_filter("JSON", &["json"])
            .blocking_pick_file()
        else {
            return analysis_options(state);
        };
        let path = file
            .into_path()
            .map_err(|e| e.to_string())?
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if !path.is_file() {
            return Err("Choose a JSON file".into());
        }
        Some(path)
    };
    let mut options = state.options.lock().map_err(|e| e.to_string())?;
    match kind.as_str() {
        "config" => options.config = path,
        _ => options.compile_commands = path,
    }
    Ok(options.clone())
}
pub(crate) struct Running<'a>(&'a AnalysisState);
impl AnalysisState {
    pub(crate) fn begin(&self) -> Result<Running<'_>, String> {
        let _cancel = self.cancel.lock().map_err(|error| error.to_string())?;
        self.running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "An analysis is already running".to_string())?;
        self.stopped.store(false, Ordering::Release);
        Ok(Running(self))
    }

    fn child_cancellation(&self) -> Result<Option<oneshot::Receiver<()>>, String> {
        let mut active = self.cancel.lock().map_err(|error| error.to_string())?;
        if self.stopped.load(Ordering::Acquire) {
            return Ok(None);
        }
        let (sender, receiver) = oneshot::channel();
        *active = Some(sender);
        Ok(Some(receiver))
    }

    fn publish_folder_progress(&self, discovering: bool, counts: FolderCounts) {
        if let Ok(mut progress) = self.folder_progress.lock() {
            *progress = Some(FolderProgress {
                discovering,
                counts,
            });
        }
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        let mut cancel = self
            .0
            .cancel
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        *cancel = None;
        if let Ok(mut progress) = self.0.folder_progress.lock() {
            *progress = None;
        }
        self.0.running.store(false, Ordering::Release);
    }
}

use crate::settings::LocalCoverage as Coverage;

#[derive(Clone, Copy, Default, Serialize)]
struct FolderCounts {
    discovered: usize,
    completed: usize,
    skipped: usize,
    failed: usize,
}

#[derive(Clone, Copy, Serialize)]
pub struct FolderProgress {
    discovering: bool,
    counts: FolderCounts,
}

#[tauri::command]
pub fn local_analysis_progress(
    state: tauri::State<'_, AnalysisState>,
) -> Result<Option<FolderProgress>, String> {
    state
        .folder_progress
        .lock()
        .map(|progress| *progress)
        .map_err(|error| error.to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultView {
    /// The history entry this result became; a report refers to it.
    run_id: String,
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    report: Option<String>,
    cancelled: bool,
    warnings: Vec<String>,
    coverage: Coverage,
    counts: Option<FolderCounts>,
    artifacts_available: bool,
}

impl ResultView {
    /// What the history keeps of this run.
    fn as_history(
        &self,
        started_at: u64,
        label: String,
        files: usize,
    ) -> crate::settings::LocalRun {
        crate::settings::LocalRun {
            id: if self.run_id.is_empty() {
                uuid::Uuid::new_v4().to_string()
            } else {
                self.run_id.clone()
            },
            started_at,
            label,
            files,
            exit_code: self.exit_code,
            cancelled: self.cancelled,
            warnings: self.warnings.clone(),
            report: self.report.clone(),
            report_available: false,
            report_bytes: None,
            report_unavailable: None,
            artifacts_available: self.artifacts_available,
            coverage: Some(self.coverage.clone()),
            reported: false,
        }
    }
}

fn execution_warnings(stdout: &str, stderr: &str, has_report: bool) -> Vec<String> {
    let output = format!("{stdout}\n{stderr}").to_lowercase();
    let mut warnings = Vec::new();
    if [
        "failed to create process",
        "can't open file",
        "could not find or open any of the paths",
        "failed to analyze:",
        "compilation failed:",
        "model load error:",
        "model ignored:",
    ]
    .iter()
    .any(|message| output.contains(message))
    {
        warnings.push("Un ou plusieurs outils n’ont pas pu terminer l’analyse. Vérifiez leur installation, la configuration et les chemins d’inclusion dans la sortie de ctrace.".into());
    }
    if !has_report {
        warnings.push("Aucun rapport structuré lisible dans l’aperçu. L’absence de diagnostics ne confirme pas la réussite de l’analyse.".into());
    }
    warnings
}

// Some ctrace tools emit SARIF to their captured output instead of --report-file.
fn sarif_from_output(stdout: &str, stderr: &str) -> Option<String> {
    let mut runs = Vec::new();
    let mut parsed = false;
    for mut remaining in [stdout, stderr] {
        while !remaining.is_empty() {
            let line_end = remaining.find('\n').map_or(remaining.len(), |i| i + 1);
            let candidate = remaining.trim_start();
            if candidate.starts_with('{') {
                let mut stream =
                    serde_json::Deserializer::from_str(candidate).into_iter::<serde_json::Value>();
                if let Some(Ok(value)) = stream.next() {
                    if value["version"] == "2.1.0" {
                        if let Some(report_runs) = value["runs"].as_array() {
                            parsed = true;
                            runs.extend(report_runs.iter().cloned());
                        }
                    }
                    remaining = &candidate[stream.byte_offset()..];
                    continue;
                }
            }
            remaining = &remaining[line_end..];
        }
    }
    parsed.then(|| serde_json::json!({"version":"2.1.0", "runs":runs}).to_string())
}

#[tauri::command]
pub async fn choose_analyser(
    app: tauri::AppHandle,
    state: tauri::State<'_, AnalysisState>,
) -> Result<Option<String>, String> {
    let Some(file) = app
        .dialog()
        .file()
        .set_title("Select the installed ctrace executable")
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|e| e.to_string())?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let _selection = state.begin()?;
    let display = adopt_analyser(&state, path.clone())?;
    state.custom_analyser.store(true, Ordering::Release);
    crate::settings::remember_analyser(&app, path, false);
    Ok(Some(display))
}

/// Makes an executable the one a local analysis runs, and takes the tool
/// configuration sitting beside it if none was chosen. Returns the path as the
/// interface shows it.
///
/// Both the picker and a restored session go through here: a session that
/// restored only the displayed path left the reader looking at an analyser the
/// runs could not find.
pub fn adopt_analyser(state: &AnalysisState, path: PathBuf) -> Result<String, String> {
    if !path.is_file() {
        return Err("Choose an installed ctrace executable".into());
    }
    let display = tool_path(&path).display().to_string();
    let mut executable = state.executable.lock().map_err(|e| e.to_string())?;
    let mut options = state.options.lock().map_err(|e| e.to_string())?;
    if options.config.is_none()
        || options.config == executable.as_deref().and_then(distribution_config)
    {
        options.config = distribution_config(&path);
    }
    *executable = Some(path);
    Ok(display)
}

fn distribution_config(path: &Path) -> Option<PathBuf> {
    let path = tool_path(path);
    let parent = path.parent()?;
    parent
        .join("config/tool-config.json")
        .canonicalize()
        .ok()
        .or_else(|| {
            parent
                .parent()?
                .join("config/tool-config.json")
                .canonicalize()
                .ok()
        })
}
async fn capture(mut reader: impl AsyncRead + Unpin) -> String {
    let mut out = Vec::new();
    let mut chunk = [0; 8192];
    let mut truncated = false;
    while let Ok(count) = reader.read(&mut chunk).await {
        if count == 0 {
            break;
        }
        let remaining = (1024 * 1024_usize).saturating_sub(out.len());
        out.extend_from_slice(&chunk[..count.min(remaining)]);
        truncated |= count > remaining;
    }
    let mut text = String::from_utf8_lossy(&out).into_owned();
    if truncated {
        text.push_str("\n[Output truncated after 1 MiB]");
    }
    text
}

const FILE_PREVIEW_BYTES: usize = 1024 * 1024;
const REPORT_FILE_BYTES: usize = 10 * 1024 * 1024;
const FOLDER_LOG_BYTES: usize = 128 * 1024;
const FOLDER_REPORT_BYTES: usize = 1024 * 1024;

fn read_prefix(path: &Path, limit: usize) -> std::io::Result<(Vec<u8>, bool)> {
    let mut buffer = Vec::new();
    File::open(path)?
        .take((limit + 1) as u64)
        .read_to_end(&mut buffer)?;
    let truncated = buffer.len() > limit;
    buffer.truncate(limit);
    Ok((buffer, truncated))
}

fn log_preview(path: &Path) -> String {
    let (bytes, truncated) = read_prefix(path, FILE_PREVIEW_BYTES).unwrap_or_default();
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if truncated {
        text.push_str("\n[Output truncated after 1 MiB]");
    }
    text
}

#[derive(Deserialize)]
struct ReportArrays {
    findings: Option<StreamedArray>,
    runs: Option<StreamedArray>,
}

struct StreamedArray;

impl<'de> Deserialize<'de> for StreamedArray {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ArrayVisitor;

        impl<'de> de::Visitor<'de> for ArrayVisitor {
            type Value = StreamedArray;

            fn expecting(&self, description: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                description.write_str("a report array")
            }

            fn visit_seq<A: de::SeqAccess<'de>>(
                self,
                mut entries: A,
            ) -> Result<Self::Value, A::Error> {
                while entries.next_element::<de::IgnoredAny>()?.is_some() {}
                Ok(StreamedArray)
            }
        }

        deserializer.deserialize_seq(ArrayVisitor)
    }
}

fn read_report(
    path: &Path,
    stdout: &str,
    stderr: &str,
    cancelled: bool,
) -> (Option<String>, Coverage, bool) {
    let mut coverage = Coverage::default();
    if cancelled {
        coverage.absent = 1;
        return (None, coverage, false);
    }
    match read_prefix(path, REPORT_FILE_BYTES) {
        Ok((bytes, false)) if !bytes.iter().all(u8::is_ascii_whitespace) => {
            if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                if value["findings"].is_array() || value["runs"].is_array() {
                    coverage.valid = 1;
                    return (String::from_utf8(bytes).ok(), coverage, false);
                }
            }
            coverage.unreadable = 1;
        }
        Ok((_, true)) => {
            // Validate the full report without retaining the contents of its arrays.
            if let Ok(file) = File::open(path) {
                match serde_json::from_reader::<_, ReportArrays>(BufReader::new(file)) {
                    Ok(report) if report.findings.is_some() || report.runs.is_some() => {
                        coverage.valid = 1;
                        return (None, coverage, true);
                    }
                    Err(error) if error.is_io() => {}
                    _ => coverage.unreadable = 1,
                }
            }
        }
        _ => {}
    }
    if let Some(report) = sarif_from_output(stdout, stderr) {
        coverage.valid = 1;
        coverage.unreadable = 0;
        return (Some(report), coverage, false);
    }
    coverage.unavailable = usize::from(coverage.unreadable == 0);
    (None, coverage, false)
}
#[tauri::command]
pub async fn local_tool_capabilities(
    state: tauri::State<'_, AnalysisState>,
) -> Result<LocalToolCapabilities, String> {
    let executable = state.executable.lock().map_err(|e| e.to_string())?.clone();
    let config = state
        .options
        .lock()
        .map_err(|e| e.to_string())?
        .config
        .clone();
    match executable {
        Some(executable) => Ok(capabilities(&executable, config.as_deref()).await),
        None => Ok(LocalToolCapabilities::default()),
    }
}

#[tauri::command]
pub async fn analyse_local(
    app: tauri::AppHandle,
    state: tauri::State<'_, AnalysisState>,
    workspace: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
    path: String,
    overrides: Option<LocalToolOverrides>,
) -> Result<ResultView, String> {
    let root = root(&workspace, &workspace_id)?;
    let input = resolve(&root, &path)?;
    if !input.is_file() || input.to_string_lossy().contains(',') {
        return Err("Choose one source file without a comma in its path".into());
    }
    let _running = state.begin()?;
    let executable = state
        .executable
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or("Choose the installed ctrace executable in Settings first")?;
    let mut receiver = state.child_cancellation()?.ok_or("Analysis was stopped")?;
    let mut options = state.options.lock().map_err(|e| e.to_string())?.clone();
    if let Some(overrides) = overrides {
        options.overrides = tokio::select! {
            _ = &mut receiver => return Err("Analysis was stopped".into()),
            result = overrides.validate(&executable, options.config.as_deref()) => result?,
        };
    }
    options.managed_bin =
        crate::tools::managed_bin(&app, &executable, options.config.as_deref()).await;
    let started_at = crate::settings::now_unix();
    let revision = source_fingerprint(&input);
    let mut view = run_analysis(&executable, &root, &input, &options, receiver).await?;
    let history = view.as_history(started_at, path, 1);
    view.run_id = history.id.clone();
    let mut revisions = Revisions::new();
    if !view.cancelled && view.report.is_some() {
        record_revision(&mut revisions, &root, &input, revision);
    }
    remember_local(&app, &root, &view.run_id, &revisions);
    crate::settings::remember_local_run(&app, &root, history);
    Ok(view)
}

fn source_fingerprint(file: &Path) -> Option<(String, SystemTime)> {
    let modified = file.metadata().ok()?.modified().ok()?;
    let revision = document_revision(file)?;
    (file.metadata().ok()?.modified().ok()? == modified).then_some((revision, modified))
}

fn record_revision(
    revisions: &mut Revisions,
    root: &Path,
    file: &Path,
    before: Option<(String, SystemTime)>,
) {
    if let Some((path, fingerprint)) = relative_path(root, file).zip(before) {
        if source_fingerprint(file).as_ref() == Some(&fingerprint) {
            revisions.insert(path, fingerprint.0);
        }
    }
}

pub(crate) async fn stop_process(child: &mut tokio::process::Child) -> Result<(), String> {
    if child.try_wait().map_err(|e| e.to_string())?.is_some() {
        return Ok(());
    }
    if let Some(pid) = child.id() {
        #[cfg(windows)]
        {
            let system_root =
                std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
            let mut kill = Command::new(PathBuf::from(system_root).join("System32/taskkill.exe"));
            kill.args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(0x08000000);
            if let Ok(result) = kill.output().await {
                if result.status.success() {
                    let _ = child.wait().await;
                    return Ok(());
                }
            }
        }
        #[cfg(unix)]
        {
            let _ = Command::new("kill")
                .args(["-KILL", "--", &format!("-{pid}")])
                .output()
                .await;
        }
    }
    child.kill().await.map_err(|e| e.to_string())
}
async fn run_analysis(
    executable: &Path,
    root: &Path,
    input: &Path,
    options: &AnalysisOptions,
    receiver: oneshot::Receiver<()>,
) -> Result<ResultView, String> {
    let database = options
        .compile_commands
        .clone()
        .or_else(|| discover_database(root, input));
    run_analysis_with_database(
        executable,
        root,
        input,
        options,
        database.as_deref(),
        None,
        receiver,
    )
    .await
}

async fn run_analysis_with_database(
    executable: &Path,
    root: &Path,
    input: &Path,
    options: &AnalysisOptions,
    database: Option<&Path>,
    artifacts: Option<&Path>,
    mut receiver: oneshot::Receiver<()>,
) -> Result<ResultView, String> {
    let temp = tempfile::tempdir().map_err(|e| e.to_string())?;
    let output_dir = artifacts.unwrap_or_else(|| temp.path());
    let report_path = output_dir.join("report.sarif");
    let generated;
    let database = match database {
        Some(database) => database,
        None => {
            generated = generated_database(root, input, temp.path())?;
            &generated
        }
    };
    let mut command = Command::new(executable);
    if let Some(bin) = &options.managed_bin {
        let system_path = std::env::var_os("PATH").unwrap_or_default();
        let paths = std::iter::once(bin.clone()).chain(std::env::split_paths(&system_path));
        let path = std::env::join_paths(paths).map_err(|error| error.to_string())?;
        command.env("PATH", path);
    }
    if let Some(config) = &options.config {
        command.arg("--config").arg(tool_path(config));
    } else {
        command.arg("--static");
    }
    options.overrides.apply(&mut command);
    command.arg("--compile-commands").arg(tool_path(database));
    command
        .arg("--input")
        .arg(tool_path(input))
        .args(["--sarif-format", "--report-file"])
        .arg(tool_path(&report_path))
        .arg("--output-file")
        .arg(tool_path(&output_dir.join("ctrace.out")))
        .current_dir(tool_path(
            options
                .config
                .as_deref()
                .and_then(Path::parent)
                .unwrap_or(root),
        ))
        .kill_on_drop(true);
    let stdout_path = output_dir.join("stdout.log");
    let stderr_path = output_dir.join("stderr.log");
    if artifacts.is_some() {
        command.stdout(File::create(&stdout_path).map_err(|error| error.to_string())?);
        command.stderr(File::create(&stderr_path).map_err(|error| error.to_string())?);
    } else {
        command.stdout(std::process::Stdio::piped());
        command.stderr(std::process::Stdio::piped());
    }
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Cannot start ctrace: {e}"))?;
    let mut captures = if artifacts.is_none() {
        Some((
            tokio::spawn(capture(child.stdout.take().ok_or("Missing stdout")?)),
            tokio::spawn(capture(child.stderr.take().ok_or("Missing stderr")?)),
        ))
    } else {
        None
    };
    let (status, cancelled) = tokio::select! {
        status = child.wait() => (status.map_err(|e| e.to_string())?, false),
        _ = &mut receiver => { stop_process(&mut child).await?; (child.wait().await.map_err(|e| e.to_string())?, true) },
        _ = tokio::time::sleep(Duration::from_secs(900)) => {
            let _ = stop_process(&mut child).await;
            if let Some((stdout, stderr)) = captures {
                stdout.abort();
                stderr.abort();
            }
            return Err("Analysis exceeded 15 minutes and was stopped".into());
        }
    };
    let (stdout_text, stderr_text) = if let Some((mut stdout, mut stderr)) = captures.take() {
        let read_output = async {
            (
                (&mut stdout).await.unwrap_or_default(),
                (&mut stderr).await.unwrap_or_default(),
            )
        };
        match tokio::time::timeout(Duration::from_secs(5), read_output).await {
            Ok(output) => output,
            Err(_) => {
                stdout.abort();
                stderr.abort();
                (String::new(), "Output pipe did not close".into())
            }
        }
    } else {
        (log_preview(&stdout_path), log_preview(&stderr_path))
    };
    let (report, coverage, oversized) =
        read_report(&report_path, &stdout_text, &stderr_text, cancelled);
    let mut warnings = execution_warnings(&stdout_text, &stderr_text, coverage.valid > 0);
    if oversized {
        warnings.push("Le rapport est trop volumineux pour l’aperçu.".into());
    }
    Ok(ResultView {
        run_id: String::new(),
        exit_code: status.code(),
        stdout: stdout_text,
        stderr: stderr_text,
        report,
        cancelled,
        warnings,
        coverage,
        counts: None,
        artifacts_available: false,
    })
}
/// Extensions ctrace reads. A workspace holds far more than sources, and
/// handing the tool a README costs a process launch to be told so.
fn analysable(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            matches!(
                extension.to_ascii_lowercase().as_str(),
                "c" | "cc" | "cpp" | "cxx" | "c++" | "h" | "hh" | "hpp" | "hxx"
            )
        })
}

/// Every source file in the folder, in a stable order so two runs of the same
/// workspace report their findings the same way round.
///
/// The walk is iterative: depth is a property of the reader's project, not
/// something to trust the call stack with.
fn source_files(root: &Path, stopped: &AtomicBool, discovered: impl Fn(usize)) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else {
            continue;
        };
        for entry in entries.flatten() {
            if stopped.load(Ordering::Acquire) {
                return found;
            }
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_dir() {
                if !crate::pack::excluded(&name) {
                    folders.push(path);
                }
            } else if kind.is_file() && analysable(&path) {
                found.push(path);
                discovered(found.len());
            }
        }
    }
    found.sort();
    found
}

/// Merges the reports of several files into the one shape the interface reads.
/// A report that cannot be parsed is dropped rather than sinking the whole
/// batch: one unreadable file should not hide the findings of the rest.
#[derive(Default)]
struct ReportPreview {
    findings: String,
    runs: String,
    parsed: bool,
    truncated: bool,
}

impl ReportPreview {
    fn push(&mut self, report: &str) {
        if self.truncated {
            return;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(report) else {
            return;
        };
        let (target, values, overhead, sarif) = if let Some(list) = value["findings"].as_array() {
            (&mut self.findings, list, self.runs.len(), false)
        } else if let Some(list) = value["runs"].as_array() {
            // SARIF results keep their own shape: the interface reads them as
            // runs, and found nothing when they were filed under "findings".
            (&mut self.runs, list, self.findings.len(), true)
        } else {
            return;
        };
        self.parsed = true;
        for item in values {
            if sarif && item["results"].as_array().is_none_or(Vec::is_empty) {
                continue;
            }
            let item = item.to_string();
            if target.len() + item.len() + overhead + 32 > FOLDER_REPORT_BYTES {
                self.truncated = true;
                break;
            }
            if !target.is_empty() {
                target.push(',');
            }
            target.push_str(&item);
        }
    }

    fn finish(self) -> Option<String> {
        let any_preview = !self.findings.is_empty() || !self.runs.is_empty();
        (self.parsed && (!self.truncated || any_preview)).then(|| {
            format!(
                r#"{{"findings":[{}],"runs":[{}]}}"#,
                self.findings, self.runs
            )
        })
    }
}

fn append_log_preview(target: &mut String, name: &str, log: &str) -> bool {
    if log.is_empty() {
        return false;
    }
    let mut truncated = false;
    for text in ["=== ", name, " ===\n", log, "\n"] {
        let remaining = FOLDER_LOG_BYTES.saturating_sub(target.len());
        let end = text.floor_char_boundary(remaining.min(text.len()));
        target.push_str(&text[..end]);
        truncated |= end != text.len();
    }
    truncated
}

fn retain_warning(warnings: &mut Vec<String>, warning: String) {
    if warnings.len() < 20 && !warnings.contains(&warning) {
        warnings.push(warning);
    }
}

fn artifact_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("local-run-artifacts"))
        .map_err(|error| error.to_string())
}

fn record_artifact(manifest: &mut impl Write, value: serde_json::Value) -> Result<(), String> {
    serde_json::to_writer(&mut *manifest, &value).map_err(|error| error.to_string())?;
    writeln!(manifest).map_err(|error| error.to_string())
}

/// Analyses every source file in the open folder, one after another.
///
/// This is what a cloud analysis does to a whole workspace, done locally: the
/// reader asked for the folder to be analysed, not whichever file happened to
/// be in front of them.
#[tauri::command]
pub async fn analyse_local_folder(
    app: tauri::AppHandle,
    state: tauri::State<'_, AnalysisState>,
    workspace: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
    overrides: Option<LocalToolOverrides>,
) -> Result<ResultView, String> {
    let root = root(&workspace, &workspace_id)?;
    let _running = state.begin()?;
    let executable = state
        .executable
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
        .ok_or("Choose the installed ctrace executable in Settings first")?;
    let mut options = state
        .options
        .lock()
        .map_err(|error| error.to_string())?
        .clone();
    if let Some(overrides) = overrides {
        options.overrides = overrides
            .validate(&executable, options.config.as_deref())
            .await?;
        if state.stopped.load(Ordering::Acquire) {
            return Err("Analysis was stopped".into());
        }
    }
    options.managed_bin =
        crate::tools::managed_bin(&app, &executable, options.config.as_deref()).await;
    let started_at = crate::settings::now_unix();
    let run_id = uuid::Uuid::new_v4().to_string();
    let artifacts = artifact_root(&app)?.join(&run_id);
    let mut revisions = Revisions::new();
    let mut view = run_folder(
        &state,
        &executable,
        &root,
        &options,
        &artifacts,
        &mut revisions,
    )
    .await?;
    view.run_id = run_id;
    let label = root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let completed = view.counts.as_ref().map_or(0, |counts| counts.completed);
    let history = view.as_history(started_at, label, completed);
    remember_local(&app, &root, &view.run_id, &revisions);
    crate::settings::remember_local_run(&app, &root, history);
    Ok(view)
}

async fn run_folder(
    state: &AnalysisState,
    executable: &Path,
    root: &Path,
    options: &AnalysisOptions,
    artifacts: &Path,
    revisions: &mut Revisions,
) -> Result<ResultView, String> {
    let started = SystemTime::now();
    state.publish_folder_progress(true, FolderCounts::default());
    let discovery = {
        let root = root.to_owned();
        let stopped = Arc::clone(&state.stopped);
        let progress = Arc::clone(&state.folder_progress);
        let explicit_database = options.compile_commands.is_some();
        tokio::task::spawn_blocking(move || {
            let files = source_files(&root, &stopped, |discovered| {
                if let Ok(mut guard) = progress.lock() {
                    if let Some(progress) = guard.as_mut() {
                        progress.counts.discovered = discovered;
                    }
                }
            });
            let index = if !explicit_database && !files.is_empty() {
                index_databases(&root, &stopped)
            } else {
                HashMap::new()
            };
            (files, index)
        })
    };
    let (files, index) = discovery.await.map_err(|error| error.to_string())?;
    if files.is_empty() && !state.stopped.load(Ordering::Acquire) {
        return Err("This folder holds no C or C++ source files to analyse".into());
    }
    std::fs::create_dir_all(artifacts).map_err(|error| error.to_string())?;
    let mut manifest = BufWriter::new(
        File::create(artifacts.join("manifest.jsonl")).map_err(|error| error.to_string())?,
    );

    let mut counts = FolderCounts {
        discovered: files.len(),
        ..FolderCounts::default()
    };
    state.publish_folder_progress(false, counts);
    let mut coverage = Coverage::default();
    let mut report = ReportPreview::default();
    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut short_log = false;
    let mut warnings = Vec::new();
    let mut exit_code = Some(0);

    for (position, file) in files.iter().enumerate() {
        let Some(receiver) = state.child_cancellation()? else {
            break;
        };
        let name = file
            .strip_prefix(root)
            .unwrap_or(file)
            .display()
            .to_string();
        if file.to_string_lossy().contains(',') {
            counts.skipped += 1;
            state.publish_folder_progress(false, counts);
            record_artifact(
                &mut manifest,
                serde_json::json!({
                    "source": name, "status": "skipped", "reason": "A comma in the path is unsupported",
                }),
            )?;
            continue;
        }
        let directory = format!("{:08}", position + 1);
        let output_dir = artifacts.join(&directory);
        std::fs::create_dir(&output_dir).map_err(|error| error.to_string())?;
        let database = options
            .compile_commands
            .as_deref()
            .or_else(|| index.get(file).map(PathBuf::as_path));
        // A report for one source may also mention a different source in the
        // folder. Exclude files touched since the first invocation could start.
        let revision = source_fingerprint(file).filter(|(_, modified)| *modified <= started);
        let result = run_analysis_with_database(
            executable,
            root,
            file,
            options,
            database,
            Some(&output_dir),
            receiver,
        )
        .await;
        let result = match result {
            Ok(result) => result,
            Err(reason) => {
                counts.failed += 1;
                state.publish_folder_progress(false, counts);
                coverage.unavailable += 1;
                exit_code = Some(1);
                retain_warning(&mut warnings, format!("{name} : {reason}"));
                record_artifact(
                    &mut manifest,
                    serde_json::json!({
                        "source": name, "directory": directory, "status": "failed", "reason": reason,
                    }),
                )?;
                continue;
            }
        };
        let status = if result.cancelled {
            counts.skipped += 1;
            "skipped"
        } else if result.exit_code == Some(0) {
            counts.completed += 1;
            "completed"
        } else {
            counts.failed += 1;
            exit_code = result.exit_code;
            "failed"
        };
        state.publish_folder_progress(false, counts);
        short_log |= append_log_preview(&mut stdout, &name, &result.stdout);
        short_log |= append_log_preview(&mut stderr, &name, &result.stderr);
        if let Some(text) = &result.report {
            report.push(text);
            if !result.cancelled {
                record_revision(revisions, root, file, revision);
            }
        }
        coverage.valid += result.coverage.valid;
        coverage.unavailable += result.coverage.unavailable;
        coverage.unreadable += result.coverage.unreadable;
        record_artifact(
            &mut manifest,
            serde_json::json!({
                "source": name, "directory": directory, "status": status, "exitCode": result.exit_code,
                "coverage": result.coverage,
            }),
        )?;
        for warning in result.warnings {
            retain_warning(&mut warnings, warning);
        }
        if result.cancelled {
            break;
        }
    }

    revisions.retain(|path, _| {
        std::fs::metadata(root.join(path))
            .and_then(|metadata| metadata.modified())
            .is_ok_and(|modified| modified <= started)
    });
    let cancelled = state.stopped.load(Ordering::Acquire);
    counts.skipped = counts.discovered - counts.completed - counts.failed;
    state.publish_folder_progress(false, counts);
    coverage.absent += counts.skipped;
    if short_log || report.truncated {
        warnings.insert(0, "Aperçu limité. Les rapports et journaux complets sont conservés dans les fichiers de l’analyse.".into());
    }
    record_artifact(
        &mut manifest,
        serde_json::json!({
            "counts": counts, "coverage": coverage, "cancelled": cancelled,
        }),
    )?;
    manifest.flush().map_err(|error| error.to_string())?;
    Ok(ResultView {
        run_id: String::new(),
        exit_code,
        stdout,
        stderr,
        report: report.finish(),
        cancelled,
        warnings,
        coverage,
        counts: Some(counts),
        artifacts_available: true,
    })
}

fn local_artifact_dir(base: &Path, run_id: &str) -> Result<Option<PathBuf>, String> {
    let id = uuid::Uuid::parse_str(run_id).map_err(|error| error.to_string())?;
    let base = match base.canonicalize() {
        Ok(base) => base,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let expected = base.join(id.to_string());
    let directory = match expected.canonicalize() {
        Ok(directory) => directory,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    if directory != expected || !directory.is_dir() {
        return Err("Ce dossier de résultats n’est pas disponible.".into());
    }
    Ok(Some(directory))
}

pub(crate) fn remove_local_artifacts(app: &tauri::AppHandle, run_id: &str) -> Result<(), String> {
    if let Some(directory) = local_artifact_dir(&artifact_root(app)?, run_id)? {
        std::fs::remove_dir_all(directory).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn open_local_artifacts(app: tauri::AppHandle, run_id: String) -> Result<(), String> {
    let directory = local_artifact_dir(&artifact_root(&app)?, &run_id)?
        .ok_or("Ce dossier de résultats n’est pas disponible.")?;
    open::that(directory).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn cancel_local(state: tauri::State<'_, AnalysisState>) -> Result<(), String> {
    // Recorded before the current child is stopped: a folder analysis reads it
    // between files and would otherwise start the next one.
    {
        let mut active = state.cancel.lock().map_err(|error| error.to_string())?;
        if !state.running.load(Ordering::Acquire) {
            return Ok(());
        }
        state.stopped.store(true, Ordering::Release);
        if let Some(sender) = active.take() {
            let _ = sender.send(());
        }
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        while state.running.load(Ordering::Acquire) {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .map_err(|_| "Analysis has not stopped yet; keep the window open and try again")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    fn merge_reports(reports: &[String]) -> Option<String> {
        let mut preview = ReportPreview::default();
        for report in reports {
            preview.push(report);
        }
        preview.finish()
    }

    #[test]
    fn a_report_preview_marks_omitted_findings_without_leaving_invalid_json() {
        let mut preview = ReportPreview::default();
        let text =
            serde_json::json!({"findings": [{"message": "a".repeat(64 * 1024)}]}).to_string();
        for _ in 0..64 {
            preview.push(&text);
        }
        assert!(preview.truncated);
        let text = preview.finish().unwrap();
        assert!(text.len() <= FOLDER_REPORT_BYTES);
        let report: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert!(!report["findings"].as_array().unwrap().is_empty());
    }

    #[test]
    fn oversized_reports_keep_distinct_valid_and_unreadable_coverage() {
        let fixture = tempfile::tempdir().unwrap();
        let report = fixture.path().join("report.sarif");
        let mut writer = BufWriter::new(File::create(&report).unwrap());
        writer
            .write_all(br#"{"runs":[{"results":[{"message":""#)
            .unwrap();
        std::io::copy(
            &mut std::io::repeat(b'a').take(REPORT_FILE_BYTES as u64),
            &mut writer,
        )
        .unwrap();
        writer.write_all(br#""}]}]}"#).unwrap();
        writer.flush().unwrap();
        drop(writer);

        let (preview, coverage, oversized) = read_report(&report, "", "", false);
        assert!(preview.is_none());
        assert!(oversized);
        assert_eq!((coverage.valid, coverage.unreadable), (1, 0));
        let invalid = std::fs::OpenOptions::new()
            .write(true)
            .open(&report)
            .unwrap();
        invalid
            .set_len(invalid.metadata().unwrap().len() - 1)
            .unwrap();
        let (_, coverage, _) = read_report(&report, "", "", false);
        assert_eq!((coverage.valid, coverage.unreadable), (0, 1));
    }

    #[test]
    fn cancellation_stops_discovery_after_the_last_reported_source() {
        let fixture = tempfile::tempdir().unwrap();
        for i in 0..10 {
            std::fs::write(fixture.path().join(format!("{i}.c")), "").unwrap();
        }
        let stopped = AtomicBool::new(false);
        let files = source_files(fixture.path(), &stopped, |discovered| {
            assert_eq!(discovered, 1);
            stopped.store(true, Ordering::Release);
        });
        assert_eq!(files.len(), 1);
    }

    #[tokio::test]
    async fn a_verbose_folder_run_streams_full_artifacts_and_bounds_its_result() {
        let fixture = tempfile::tempdir().unwrap();
        let source = fixture.path().join("fixture.rs");
        std::fs::write(&source, include_str!("../tests/fixtures/ctrace.rs")).unwrap();
        let executable = fixture.path().join(if cfg!(windows) {
            "ctrace.exe"
        } else {
            "ctrace"
        });
        let build = std::process::Command::new("rustc")
            .arg(&source)
            .arg("-o")
            .arg(&executable)
            .output()
            .unwrap();
        assert!(
            build.status.success(),
            "{}",
            String::from_utf8_lossy(&build.stderr)
        );
        let root = fixture.path().join("workspace");
        std::fs::create_dir(&root).unwrap();
        for (file, content) in [
            ("a.cpp", "verbose"),
            ("b.cpp", "clean"),
            ("fail.cpp", "fail"),
            ("skip,comma.c", "clean"),
        ] {
            std::fs::write(root.join(file), content).unwrap();
        }
        let artifacts = fixture.path().join("artifacts");
        let state = AnalysisState::default();
        let _running = state.begin().unwrap();
        let view = run_folder(
            &state,
            &executable,
            &root,
            &AnalysisOptions::default(),
            &artifacts,
            &mut Revisions::new(),
        )
        .await
        .unwrap();
        assert!(view.stdout.len() <= FOLDER_LOG_BYTES);
        assert!(view.stderr.len() <= FOLDER_LOG_BYTES);
        assert!(view.report.is_some());
        assert!(view.artifacts_available);
        assert_eq!(view.exit_code, Some(1));
        let counts = view.counts.unwrap();
        assert_eq!(
            (
                counts.discovered,
                counts.completed,
                counts.skipped,
                counts.failed
            ),
            (4, 2, 1, 1)
        );
        assert_eq!((view.coverage.valid, view.coverage.absent), (3, 1));
        {
            let snapshot = state.folder_progress.lock().unwrap().unwrap();
            assert!(!snapshot.discovering);
            assert_eq!(snapshot.counts.discovered, 4);
            assert_eq!(snapshot.counts.completed, 2);
            assert_eq!(snapshot.counts.failed, 1);
            assert_eq!(snapshot.counts.skipped, 1);
        }
        drop(_running);
        assert!(state.folder_progress.lock().unwrap().is_none());
        assert!(artifacts.join("00000001/report.sarif").is_file());
        for file in ["stdout.log", "stderr.log"] {
            let full = artifacts.join("00000001").join(file);
            assert!(full.metadata().unwrap().len() > FILE_PREVIEW_BYTES as u64);
        }
        let manifest = std::fs::read_to_string(artifacts.join("manifest.jsonl")).unwrap();
        let summary: serde_json::Value =
            serde_json::from_str(manifest.lines().last().unwrap()).unwrap();
        assert_eq!(summary["counts"]["completed"], 2);
        assert_eq!(summary["counts"]["failed"], 1);
    }

    #[tokio::test]
    async fn stopping_at_discovery_returns_a_cancelled_result_without_starting_a_tool() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("root");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("a.c"), "int f(void) { return 0; }").unwrap();
        let state = AnalysisState::default();
        let _running = state.begin().unwrap();
        state.stopped.store(true, Ordering::Release);
        let view = run_folder(
            &state,
            &fixture.path().join("does-not-exist"),
            &root,
            &AnalysisOptions::default(),
            &fixture.path().join("artifacts"),
            &mut Revisions::new(),
        )
        .await
        .unwrap();
        assert!(view.cancelled);
        let counts = view.counts.unwrap();
        assert_eq!(
            (counts.discovered, counts.completed, counts.failed),
            (0, 0, 0)
        );
    }

    #[test]
    fn an_empty_sarif_result_is_still_a_readable_folder_report() {
        let empty = r#"{"version":"2.1.0","runs":[]}"#.to_owned();
        assert_eq!(
            merge_reports(&[empty]).unwrap(),
            r#"{"findings":[],"runs":[]}"#
        );
        assert!(merge_reports(&["invalid".into()]).is_none());
    }

    use super::*;
    #[test]
    fn discovers_only_a_database_that_contains_the_active_file() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("src/main.cpp");
        std::fs::create_dir_all(input.parent().unwrap()).unwrap();
        std::fs::write(&input, "int main() {}").unwrap();
        let input = input.canonicalize().unwrap();
        let wrong = dir.path().join("a/compile_commands.json");
        let right = dir.path().join("build/compile_commands.json");
        std::fs::create_dir_all(wrong.parent().unwrap()).unwrap();
        std::fs::create_dir_all(right.parent().unwrap()).unwrap();
        std::fs::write(
            &wrong,
            r#"[{"directory":"C:/elsewhere","file":"other.cpp","arguments":["clang++"]}]"#,
        )
        .unwrap();
        std::fs::write(&right, serde_json::json!([{"directory": input.parent().unwrap(), "file": input, "arguments": ["clang++"]}]).to_string()).unwrap();
        assert_eq!(discover_database(dir.path(), &input).unwrap(), right);
    }

    #[test]
    fn indexes_relative_entries_with_existing_precedence_and_no_repeat_reads() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("a/compile_commands.json");
        let second = dir.path().join("b/compile_commands.json");
        let matched = dir.path().join("matched.cpp");
        let fallback = dir.path().join("fallback.cpp");
        for source in [&matched, &fallback] {
            std::fs::write(source, "int f() { return 0; }").unwrap();
        }
        for database in [&first, &second] {
            std::fs::create_dir(database.parent().unwrap()).unwrap();
            std::fs::write(
                database,
                serde_json::json!([
                    {"file": "missing-directory.cpp"},
                    {"directory": dir.path(), "file": "matched.cpp"},
                ])
                .to_string(),
            )
            .unwrap();
        }
        let matched = matched.canonicalize().unwrap();
        let fallback = fallback.canonicalize().unwrap();
        let index = index_databases(dir.path(), &AtomicBool::new(false));
        assert_eq!(
            index.get(&matched),
            discover_database(dir.path(), &matched).as_ref()
        );
        std::fs::remove_file(&first).unwrap();
        std::fs::remove_file(&second).unwrap();
        assert_eq!(index.get(&matched), Some(&first));
        assert!(!index.contains_key(&fallback));
        assert!(index_databases(dir.path(), &AtomicBool::new(true)).is_empty());
    }
    #[test]
    fn generates_a_minimal_database_with_the_workspace_include_directory() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("include")).unwrap();
        let input = dir.path().join("main.cpp");
        std::fs::write(&input, "int main() {}").unwrap();
        let database = generated_database(dir.path(), &input, dir.path()).unwrap();
        let text = std::fs::read_to_string(database).unwrap();
        assert!(text.contains("clang++"));
        assert!(text.contains("-I"));
        assert!(text.contains("main.cpp"));
    }
    #[test]
    fn collects_complete_sarif_documents_from_tool_output() {
        let stdout = "Running cppcheck\n{\n\"version\":\"2.1.0\",\"runs\":[{\"results\":[]}]\n}\nDiagnostics summary\n";
        let report: serde_json::Value =
            serde_json::from_str(&sarif_from_output(stdout, stdout).unwrap()).unwrap();
        assert_eq!(report["runs"].as_array().unwrap().len(), 2);
        assert!(sarif_from_output("{broken\n{\"ok\":true}\n", "").is_none());
        assert!(sarif_from_output("{\"version\":\"2.1.0\",\"runs\":[", "").is_none());
    }
    #[test]
    fn tool_failures_are_not_confused_with_a_clean_report() {
        for failure in [
            "Error: Failed to create process",
            "python: can't open file 'flawfinder.py'",
            "Failed to analyze: file.cpp",
            "Compilation failed: file.cpp",
        ] {
            assert!(!execution_warnings(failure, "", true).is_empty());
        }
        assert!(!execution_warnings("", "", false).is_empty());
        assert!(execution_warnings(
            "Diagnostics summary: error=1",
            "file.c: error: buffer overflow",
            true
        )
        .is_empty());
    }
    #[tokio::test]
    async fn native_process_returns_reports_and_can_be_cancelled() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("fixture.rs");
        std::fs::write(&source, include_str!("../tests/fixtures/ctrace.rs")).unwrap();
        let executable = dir.path().join(if cfg!(windows) {
            "ctrace.exe"
        } else {
            "ctrace"
        });
        let compile = std::process::Command::new("rustc")
            .arg(&source)
            .arg("-o")
            .arg(&executable)
            .output()
            .unwrap();
        assert!(
            compile.status.success(),
            "{}",
            String::from_utf8_lossy(&compile.stderr)
        );
        let input = dir.path().join("file with spaces.c");
        std::fs::write(&input, "int main() {}").unwrap();
        let (_sender, receiver) = oneshot::channel();
        let input = input.canonicalize().unwrap();
        let config = dir.path().join("tool config.json");
        let database = dir.path().join("compile_commands.json");
        std::fs::write(&config, "{}").unwrap();
        std::fs::write(&database, "[]").unwrap();
        let options = AnalysisOptions {
            config: Some(config.canonicalize().unwrap()),
            compile_commands: Some(database.canonicalize().unwrap()),
            ..AnalysisOptions::default()
        };
        let result = run_analysis(&executable, dir.path(), &input, &options, receiver)
            .await
            .unwrap();
        assert_eq!(result.exit_code, Some(1));
        assert!(result.stdout.contains("analysis complete"));
        assert!(result.stderr.contains("fixture diagnostic"));
        assert!(result.report.unwrap().contains("2.1.0"));
        assert!(!result.cancelled);
        std::fs::write(&input, "wait").unwrap();
        let (sender, receiver) = oneshot::channel();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let _ = sender.send(());
        });
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            run_analysis(
                &executable,
                dir.path(),
                &input,
                &AnalysisOptions::default(),
                receiver,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(result.cancelled);
    }
    #[test]
    fn adopting_an_analyser_is_what_lets_a_run_find_it() {
        // A restored session used to set only the path the interface displays.
        // The run reads this state, so it still refused for want of an
        // executable while the settings page showed one.
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("ctrace.exe");
        std::fs::write(&executable, b"not a real tool").unwrap();
        let state = AnalysisState::default();
        assert!(state.executable.lock().unwrap().is_none());

        let display = adopt_analyser(&state, executable.canonicalize().unwrap()).unwrap();

        assert!(display.ends_with("ctrace.exe"), "{display}");
        assert!(
            !display.contains(r#"\\?\"#),
            "the interface never shows the extended form"
        );
        assert!(state.executable.lock().unwrap().is_some());
        assert!(adopt_analyser(&state, dir.path().join("absent.exe")).is_err());
    }
    #[test]
    fn a_folder_analysis_reads_sources_and_skips_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/x")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("src/main.c"), "int main(void){return 0;}").unwrap();
        std::fs::write(root.join("src/util.hpp"), "#pragma once").unwrap();
        std::fs::write(root.join("README.md"), "not source").unwrap();
        std::fs::write(root.join("node_modules/x/a.c"), "int a;").unwrap();
        std::fs::write(root.join(".git/config"), "int b;").unwrap();

        let found = source_files(root, &AtomicBool::new(false), |_| {});
        let names: Vec<String> = found
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["main.c", "util.hpp"], "{names:?}");
    }

    #[test]
    fn merging_keeps_every_finding_and_survives_an_unreadable_report() {
        let merged = merge_reports(&[
            r#"{"findings":[{"message":"one"}]}"#.into(),
            "not json at all".into(),
            r#"{"runs":[{"results":[{"message":{"text":"two"}}]}]}"#.into(),
            r#"{"findings":[{"message":"three"}]}"#.into(),
        ])
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(value["findings"].as_array().unwrap().len(), 2);
        assert_eq!(value["runs"][0]["results"][0]["message"]["text"], "two");
        assert!(merge_reports(&[r#"{"unsupported":[]}"#.into()]).is_none());
        // Empty diagnostics count as a readable report.
        assert!(merge_reports(&[r#"{"findings":[]}"#.into()]).is_some());
        assert!(merge_reports(&[]).is_none());
    }

    #[tokio::test]
    async fn the_analyser_runs_from_the_path_settings_actually_stores() {
        // Settings canonicalises the chosen executable, and on Windows that
        // returns the extended-length \?\ form. Spawning that form together
        // with a working directory is refused with "the filename, directory
        // name, or volume label syntax is incorrect", so every local analysis
        // failed before ctrace was reached.
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("fixture.rs");
        std::fs::write(&source, include_str!("../tests/fixtures/ctrace.rs")).unwrap();
        let executable = dir.path().join(if cfg!(windows) {
            "ctrace.exe"
        } else {
            "ctrace"
        });
        let compile = std::process::Command::new("rustc")
            .arg(&source)
            .arg("-o")
            .arg(&executable)
            .output()
            .unwrap();
        assert!(
            compile.status.success(),
            "{}",
            String::from_utf8_lossy(&compile.stderr)
        );
        let input = dir.path().join("main.c");
        std::fs::write(&input, "int main() {}").unwrap();
        let stored = executable.canonicalize().unwrap();
        let overrides = LocalToolOverrides {
            stack_limit: Some(65536),
            smt_timeout_ms: Some(100),
        }
        .validate(&stored, None)
        .await
        .unwrap();
        let (_sender, receiver) = oneshot::channel();
        let result = run_analysis(
            &stored,
            dir.path(),
            &input.canonicalize().unwrap(),
            &AnalysisOptions {
                overrides,
                ..AnalysisOptions::default()
            },
            receiver,
        )
        .await
        .unwrap();
        assert_eq!(result.exit_code, Some(1));
        assert!(result.stdout.contains("--stack-limit 65536"));
        assert!(result.stdout.contains("--smt-timeout-ms 100"));
    }
    #[cfg(windows)]
    #[test]
    fn external_tools_receive_compatible_disk_and_unc_paths() {
        assert_eq!(
            tool_path(Path::new(r"\\?\C:\work folder\file.cpp")),
            PathBuf::from("C:/work folder/file.cpp")
        );
        assert_eq!(
            tool_path(Path::new(r"\\?\UNC\server\share\file.cpp")),
            PathBuf::from("//server/share/file.cpp")
        );
        assert_eq!(
            tool_path(Path::new(r"C:\work\file.cpp")),
            PathBuf::from("C:/work/file.cpp")
        );
    }
    #[tokio::test]
    async fn output_is_bounded_without_blocking_the_child() {
        let bytes = vec![b'x'; 2 * 1024 * 1024];
        let output = capture(bytes.as_slice()).await;
        assert!(output.len() < 1024 * 1024 + 100);
        assert!(output.ends_with("[Output truncated after 1 MiB]"));
    }
    #[test]
    fn cancellation_keeps_the_run_locked_until_cleanup() {
        let state = AnalysisState::default();
        state.running.store(true, Ordering::Release);
        let running = Running(&state);
        let (sender, _receiver) = oneshot::channel();
        *state.cancel.lock().unwrap() = Some(sender);
        state
            .cancel
            .lock()
            .unwrap()
            .take()
            .unwrap()
            .send(())
            .unwrap();
        assert!(state.running.load(Ordering::Acquire));
        drop(running);
        assert!(!state.running.load(Ordering::Acquire));
    }
}
