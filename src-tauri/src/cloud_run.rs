use crate::cloud::Cloud;
use crate::diagnostics::{self, Upload};
use crate::pack::{pack, Packed};
use crate::upload_ignore::UploadIgnore;
use crate::workspace::{linked_root, root, WorkspaceState};
use chrono::{DateTime, Utc};
use futures_util::stream;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Manager;
use tokio::{io::AsyncReadExt, sync::Notify};

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolConfig {
    config_version: u8,
    tools: BTreeMap<String, BTreeMap<String, Value>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct QuotedTool {
    id: String,
    version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    config: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    options: Option<Value>,
}

/// Where a cloud run has got to. The frontend polls this; the desktop pushes no
/// Tauri events anywhere and this is not the place to start.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "phase", rename_all = "lowercase")]
pub enum Phase {
    Idle,
    Packing {
        files: usize,
        bytes: u64,
    },
    Uploading {
        files: usize,
        total: u64,
        transferred: u64,
    },
    Verifying,
    Quoting,
    Quoted {
        job: String,
        ctu: i64,
        org: String,
        deadline: Option<DateTime<Utc>>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        tools: Vec<QuotedTool>,
    },
    Expired {
        job: String,
        org: String,
    },
    Running {
        job: String,
    },
    #[serde(rename = "stop_requested")]
    StopRequested,
    Done {
        job: String,
    },
    Failed {
        reason: String,
    },
    Rejected {
        job: String,
        reason: String,
    },
    Detached {
        job: String,
        reason: String,
    },
    Cancelled {
        spent: bool,
    },
}

/// One run at a time, its cancellation flag, and the archive it owns.
#[derive(Default, Debug)]
pub struct RunState {
    running: AtomicBool,
    cancel: Arc<AtomicBool>,
    stop: Notify,
    confirmed: AtomicBool,
    phase: Arc<Mutex<Option<Phase>>>,
    archive: Mutex<Option<tempfile::TempDir>>,
}

/// Clears the run when it ends, however it ends: the flag, the cancellation,
/// and the temporary archive, which goes with the directory holding it.
#[derive(Debug)]
pub struct Running<'a>(&'a RunState);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.cancel.store(false, Ordering::Release);
        *self.0.archive.lock().unwrap() = None;
        self.0.running.store(false, Ordering::Release);
    }
}

impl RunState {
    pub fn phase(&self) -> Phase {
        let phase = self.phase.lock().unwrap().clone().unwrap_or(Phase::Idle);
        if self.cancelled()
            && matches!(
                phase,
                Phase::Packing { .. }
                    | Phase::Uploading { .. }
                    | Phase::Verifying
                    | Phase::Quoting
                    | Phase::Running { .. }
            )
        {
            return Phase::StopRequested;
        }
        match phase {
            Phase::Quoted {
                job,
                org,
                deadline: Some(deadline),
                ..
            } if deadline <= Utc::now() => Phase::Expired { job, org },
            phase => phase,
        }
    }

    fn set(&self, phase: Phase) {
        *self.phase.lock().unwrap() = Some(phase);
    }

    fn offer_quote(&self, quote: Phase) -> bool {
        let mut phase = self.phase.lock().unwrap();
        if self.cancelled() {
            return false;
        }
        *phase = Some(quote);
        true
    }

    /// Takes the run, or says why it cannot. The words match the ones a local
    /// analysis uses, because to the reader it is the same refusal.
    fn acquire(&self) -> Result<(), String> {
        self.running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| "An analysis is already running".to_string())
    }

    pub fn begin(&self) -> Result<Running<'_>, String> {
        self.acquire()?;
        if matches!(self.phase(), Phase::Quoted { .. }) {
            self.running.store(false, Ordering::Release);
            return Err("An analysis is already running".into());
        }
        self.cancel.store(false, Ordering::Release);
        self.confirmed.store(false, Ordering::Release);
        Ok(Running(self))
    }

    pub fn request_cancel(&self) {
        let _phase = self.phase.lock().unwrap();
        self.cancel.store(true, Ordering::Release);
        self.stop.notify_waiters();
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    fn check_cancelled(&self) -> Result<(), String> {
        if self.cancelled() {
            Err("Cancelled".into())
        } else {
            Ok(())
        }
    }

    async fn wait_for_cancel(&self) {
        let stop = self.stop.notified();
        if !self.cancelled() {
            stop.await;
        }
    }

    /// True once the confirmation has been posted, which is the moment CTU can
    /// have moved.
    fn spent(&self) -> bool {
        self.confirmed.load(Ordering::Acquire)
    }

    #[cfg(test)]
    fn archive_path(&self) -> Option<PathBuf> {
        self.archive
            .lock()
            .unwrap()
            .as_ref()
            .map(|d| d.path().join("workspace.tar.zst"))
    }
}

/// Authorises an upload, sends the archive to the presigned URL, and waits for
/// the platform to verify it. Returns the input a job can reference.
pub(crate) async fn upload(
    cloud: &Cloud,
    org: &str,
    packed: &Packed,
    state: &RunState,
) -> Result<String, String> {
    state.check_cancelled()?;
    state.set(Phase::Uploading {
        files: packed.files,
        total: packed.size,
        transferred: 0,
    });
    let authorised = cloud
        .request(
            Method::POST,
            "/uploads",
            Some(org),
            Some(json!({"declared_sha256": packed.sha256, "declared_size": packed.size})),
        )
        .await?;
    let upload_id = authorised["upload_id"]
        .as_str()
        .ok_or("The platform authorised no upload")?
        .to_owned();
    let put_url = authorised["put_url"]
        .as_str()
        .ok_or("The platform returned no upload address")?
        .to_owned();
    let max_bytes = authorised["max_bytes"].as_u64().unwrap_or(u64::MAX);
    if packed.size > max_bytes {
        // Refused here rather than after the whole archive has travelled.
        return Err(format!(
            "The archive is too large: {} bytes, and this plan allows {max_bytes}.",
            packed.size
        ));
    }

    let put_url = url::Url::parse(&put_url).map_err(|_| "Adresse d’envoi invalide.")?;
    let loopback = matches!(
        put_url.host_str(),
        Some("127.0.0.1" | "[::1]" | "localhost")
    );
    let secure_transport = put_url.scheme() == "https" || (put_url.scheme() == "http" && loopback);
    if !secure_transport
        || put_url.host_str().is_none()
        || !put_url.username().is_empty()
        || put_url.password().is_some()
        || put_url.fragment().is_some()
    {
        return Err(
            "L’adresse d’envoi doit utiliser HTTPS et ne contenir aucun identifiant.".into(),
        );
    }
    state.check_cancelled()?;
    let archive = tokio::fs::File::open(&packed.path)
        .await
        .map_err(|e| format!("Cannot read the archive: {e}"))?;
    let progress = Arc::clone(&state.phase);
    let files = packed.files;
    let total = packed.size;
    let chunks = stream::try_unfold(
        (archive, progress, 0),
        move |(mut archive, progress, transferred)| async move {
            let mut chunk = vec![0; 64 * 1024];
            let count = archive.read(&mut chunk).await?;
            if count == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            chunk.truncate(count);
            let transferred = transferred + count as u64;
            let mut phase = progress.lock().unwrap();
            if matches!(phase.as_ref(), Some(Phase::Uploading { .. })) {
                *phase = Some(Phase::Uploading {
                    files,
                    total,
                    transferred,
                });
            }
            drop(phase);
            Ok(Some((chunk, (archive, progress, transferred))))
        },
    );
    let client = cloud.http().await;
    let put = client
        .put(put_url)
        .header("Content-Type", "application/zstd")
        .header("Content-Length", packed.size)
        .body(reqwest::Body::wrap_stream(chunks))
        .send();
    let response = tokio::select! {
        biased;
        _ = state.wait_for_cancel() => return Err("Cancelled".into()),
        response = put => response.map_err(|e| format!("The upload did not complete: {}", e.without_url()))?,
    };
    if !response.status().is_success() {
        return Err(format!(
            "The upload was refused (HTTP {}).",
            response.status().as_u16()
        ));
    }

    state.check_cancelled()?;
    state.set(Phase::Verifying);
    cloud
        .request(
            Method::POST,
            &format!("/uploads/{upload_id}/complete"),
            Some(org),
            None,
        )
        .await?;

    // The bytes have gone; what follows is the platform checking them, and
    // saying "sending" through that reads as a stalled upload.
    for _ in 0..120 {
        state.check_cancelled()?;
        let status = cloud
            .request(
                Method::GET,
                &format!("/uploads/{upload_id}"),
                Some(org),
                None,
            )
            .await?;
        state.check_cancelled()?;
        // The platform's states are authorized, completed, verified, rejected
        // and expired; an input id appears once it is verified.
        match status["state"].as_str().unwrap_or_default() {
            "verified" | "consumed" => {
                return status["input_id"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| "The upload is verified but names no input.".into())
            }
            "expired" => return Err("The upload expired before it was verified.".into()),
            "rejected" => {
                // The platform's own words: it knows why, and rewording loses that.
                return Err(status["reject_reason"]
                    .as_str()
                    .unwrap_or("The upload was rejected.")
                    .to_owned());
            }
            _ => {
                tokio::select! {
                    _ = state.wait_for_cancel() => return Err("Cancelled".into()),
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                }
            }
        }
    }
    Err("The platform did not finish verifying the upload.".into())
}

#[derive(Default)]
pub(crate) struct UploadOptions {
    ignore: UploadIgnore,
    app: Option<tauri::AppHandle>,
}

/// Packs the workspace, uploads it, and creates the job. Stops at the quote:
/// auto_confirm is never sent, so nothing is spent until the user approves.
pub(crate) async fn start(
    state: &RunState,
    cloud: &Cloud,
    root: PathBuf,
    org: &str,
    tools: Vec<String>,
    config: Option<ToolConfig>,
    options: UploadOptions,
) -> Result<(), String> {
    match run_until_quote(state, cloud, root, org, tools, config, options).await {
        Err(reason) if reason == "Cancelled" || state.cancelled() => {
            state.set(Phase::Cancelled {
                spent: state.spent(),
            });
            Ok(())
        }
        Err(reason) => {
            state.set(Phase::Failed {
                reason: reason.clone(),
            });
            Err(reason)
        }
        ok => ok,
    }
}

async fn run_until_quote(
    state: &RunState,
    cloud: &Cloud,
    root: PathBuf,
    org: &str,
    tools: Vec<String>,
    config: Option<ToolConfig>,
    options: UploadOptions,
) -> Result<(), String> {
    if config.as_ref().is_some_and(|config| {
        config.config_version != 2
            || config.tools.is_empty()
            || config
                .tools
                .iter()
                .any(|(id, options)| options.is_empty() || !tools.contains(id))
    }) {
        return Err("La configuration doit nommer une sélection explicite d’outils.".into());
    }
    state.set(Phase::Packing { files: 0, bytes: 0 });
    let UploadOptions { ignore, app } = options;
    let started_at = crate::settings::now_unix();
    let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
    let pack_root = root.clone();
    let cancel = Arc::clone(&state.cancel);
    let phase = Arc::clone(&state.phase);
    let (dir, packed) = tokio::task::spawn_blocking(move || {
        let archive = dir.path().join("workspace.tar.zst");
        let packed = pack(&pack_root, &archive, &cancel, &ignore, &|files, bytes| {
            *phase.lock().unwrap() = Some(Phase::Packing { files, bytes });
        })?;
        Ok::<_, String>((dir, packed))
    })
    .await
    .map_err(|error| error.to_string())??;
    *state.archive.lock().unwrap() = Some(dir);

    state.check_cancelled()?;
    let input = upload(cloud, org, &packed, state).await?;

    state.check_cancelled()?;
    // The platform sees an upload, not a project. Naming the folder is the only
    // way a history of uploads can say what each one was.
    let label = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut body = json!({
        "input_id": input,
        "allow_partial": tools.is_empty(),
        "idempotency_key": uuid::Uuid::new_v4().to_string(),
        "label": label,
    });
    if !tools.is_empty() {
        body["tools"] = json!(tools);
    }
    state.set(Phase::Quoting);
    let preview = if let Some(config) = &config {
        body["config"] = serde_json::to_value(config).map_err(|e| e.to_string())?;
        // The preview identifies inherited values against the same uploaded input and resolved versions.
        // A missing preview route on an older platform still leaves the quoted job authoritative.
        let request = cloud.request(
            Method::POST,
            "/config/preview",
            Some(org),
            Some(json!({"input_id": input, "tools": tools, "config": config})),
        );
        let preview = tokio::select! {
            _ = state.wait_for_cancel() => return Err("Cancelled".into()),
            result = request => result.ok(),
        };
        preview
    } else {
        None
    };
    let job = cloud
        .request(Method::POST, "/jobs", Some(org), Some(body))
        .await?;
    let id = job["id"]
        .as_str()
        .ok_or("The platform created no job")?
        .to_owned();

    if let Some(app) = app {
        let api = cloud.base_url().await;
        let upload = Upload {
            id: id.clone(),
            org: org.to_owned(),
            started_at,
            api: Some(api.clone()),
        };
        let revisions = packed.revisions;
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(directory) = diagnostics::directory(&app, &root) {
                diagnostics::remember_upload(&directory, &upload, &revisions);
            }
            if let Err(reason) =
                crate::settings::remember_report_workspace(&app, api, upload.org, upload.id, root)
            {
                eprintln!("Local report folder: {reason}");
            }
        })
        .await;
    }

    // The job is created before it is priced: the meter runs, then the job
    // parks at awaiting_confirmation carrying its quote. Reading the cost off
    // the creation answer showed zero and invited approval of a real charge.
    let path = format!("/jobs/{id}");
    for _ in 0..150 {
        if state.cancelled() {
            return cancel_job(state, cloud, org, &id).await;
        }
        let job = match cloud.request(Method::GET, &path, Some(org), None).await {
            Ok(job) => job,
            Err(_) if state.cancelled() => return cancel_job(state, cloud, org, &id).await,
            Err(reason) => return detach(state, &id, reason),
        };
        if terminal_job(state, &id, &job) {
            return Ok(());
        }
        match job["status"].as_str().unwrap_or_default() {
            "awaiting_confirmation" => {
                let mut quote = parse_quote(&job, id.clone(), org)?;
                if let Phase::Quoted { tools: quoted, .. } = &mut quote {
                    *quoted = quoted_tools(&job, preview.as_ref());
                    if !tools.is_empty()
                        && (tools.len() != quoted.len()
                            || !tools
                                .iter()
                                .all(|id| quoted.iter().any(|tool| &tool.id == id)))
                    {
                        return Err("Le devis ne correspond pas à la sélection des outils.".into());
                    }
                    if config
                        .as_ref()
                        .is_some_and(|config| !matches_requested_options(config, quoted))
                    {
                        return Err("Le devis ne confirme pas tous les paramètres demandés. L’analyse peut être relancée.".into());
                    }
                }
                if state.offer_quote(quote) {
                    return Ok(());
                }
                return cancel_job(state, cloud, org, &id).await;
            }
            _ => {
                tokio::select! {
                    _ = state.wait_for_cancel() => {},
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {},
                }
            }
        }
    }
    detach(
        state,
        &id,
        "The platform has not priced this analysis yet.".into(),
    )
}

fn terminal_job(state: &RunState, id: &str, job: &Value) -> bool {
    let phase = match job["status"].as_str() {
        Some("completed") => Phase::Done { job: id.into() },
        Some("rejected") => Phase::Rejected {
            job: id.into(),
            reason: job["rejection_reason"]
                .as_str()
                .unwrap_or("The platform refused the analysis.")
                .to_owned(),
        },
        Some("cancelled") => Phase::Cancelled {
            spent: state.spent(),
        },
        _ => return false,
    };
    state.set(phase);
    true
}

fn detach(state: &RunState, id: &str, reason: String) -> Result<(), String> {
    state.set(Phase::Detached {
        job: id.into(),
        reason,
    });
    Ok(())
}

async fn cancel_job(state: &RunState, cloud: &Cloud, org: &str, id: &str) -> Result<(), String> {
    match cloud
        .request(Method::POST, &format!("/jobs/{id}/cancel"), Some(org), None)
        .await
    {
        Ok(_) => state.set(Phase::Cancelled {
            spent: state.spent(),
        }),
        Err(reason) => match cloud
            .request(Method::GET, &format!("/jobs/{id}"), Some(org), None)
            .await
        {
            Ok(job) if terminal_job(state, id, &job) => {}
            _ => return detach(state, id, reason),
        },
    }
    Ok(())
}

fn quoted_tools(job: &Value, preview: Option<&Value>) -> Vec<QuotedTool> {
    let Some(runs) = job["runs"].as_array() else {
        return Vec::new();
    };
    let preview_tools = preview.and_then(|preview| preview["tools"].as_array());
    runs.iter()
        .filter_map(|run| {
            let id = run["tool"].as_str()?;
            let version = run["version"].as_str()?;
            let config = run
                .get("effective_config")
                .filter(|value| value.is_object());
            // Registry pins can move between requests. Never present inherited values
            // from a preview unless it matches the version and options stored on the paid job.
            let options = preview_tools
                .and_then(|tools| {
                    tools.iter().find(|row| {
                        row["id"] == id
                            && row["version"] == version
                            && row
                                .get("effective_config")
                                .filter(|value| value.is_object())
                                == config
                    })
                })
                .and_then(|row| row.get("options"))
                .filter(|value| value.is_array())
                .cloned();
            Some(QuotedTool {
                id: id.into(),
                version: version.into(),
                config: config.cloned(),
                options,
            })
        })
        .collect()
}

fn matches_requested_options(config: &ToolConfig, quoted: &[QuotedTool]) -> bool {
    config.tools.iter().all(|(id, options)| {
        quoted.iter().any(|tool| {
            &tool.id == id
                && tool.config.as_ref().is_some_and(|effective| {
                    options
                        .iter()
                        .all(|(key, value)| effective.get(key) == Some(value))
                })
        })
    })
}

fn parse_quote(job: &Value, id: String, org: &str) -> Result<Phase, String> {
    let ctu = job["reserved_ctu"]
        .as_i64()
        // The frontend must be able to display the exact amount as a JS number.
        .filter(|ctu| (0..=9_007_199_254_740_991).contains(ctu))
        .ok_or("La plateforme n’a pas fourni un montant CTU valide. Relancez l’analyse pour obtenir un nouveau devis.")?;
    let mut deadline = None;
    for field in ["confirm_deadline", "quote_expires_at"] {
        if let Some(value) = job.get(field).filter(|value| !value.is_null()) {
            let time = value
                .as_str()
                .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
                .map(|value| value.with_timezone(&Utc))
                .ok_or("La plateforme a fourni une échéance de devis invalide. Relancez l’analyse pour obtenir un nouveau devis.")?;
            deadline = Some(deadline.map_or(time, |current: DateTime<Utc>| current.min(time)));
        }
    }
    Ok(Phase::Quoted {
        job: id,
        ctu,
        org: org.to_owned(),
        deadline,
        tools: Vec::new(),
    })
}

/// Approves the quote and follows the job to its conclusion. This is the call
/// that spends CTU; nothing before it does.
pub(crate) async fn confirm(
    state: &RunState,
    cloud: &Cloud,
    reviewed_job: &str,
) -> Result<(), String> {
    state.acquire()?;
    let _running = Running(state);
    let quote = state.phase();
    let (id, org) = match &quote {
        Phase::Quoted { job, org, .. } if job == reviewed_job => (job.as_str(), org.as_str()),
        Phase::Expired { .. } => return Err("Le devis a expiré. Relancez l’analyse.".into()),
        _ => return Err("Ce devis n’est plus disponible.".into()),
    };
    state.check_cancelled()?;
    state.set(Phase::Running { job: id.into() });
    if let Err(reason) = cloud
        .request(
            Method::POST,
            &format!("/jobs/{id}/confirm"),
            Some(org),
            None,
        )
        .await
    {
        let job = match cloud
            .request(Method::GET, &format!("/jobs/{id}"), Some(org), None)
            .await
        {
            Ok(job) => job,
            Err(_) => return detach(state, id, reason),
        };
        if job["status"] == "awaiting_confirmation" {
            if state.cancelled() {
                return cancel_job(state, cloud, org, id).await;
            }
            state.set(quote);
            return Err(reason);
        }
        if terminal_job(state, id, &job) {
            return Ok(());
        }
        if !matches!(
            job["status"].as_str(),
            Some("queued" | "running" | "finalizing")
        ) {
            return detach(state, id, reason);
        }
    }
    state.confirmed.store(true, Ordering::Release);

    follow_confirmed_job(state, cloud, org, id).await
}

async fn follow_confirmed_job(
    state: &RunState,
    cloud: &Cloud,
    org: &str,
    id: &str,
) -> Result<(), String> {
    let path = format!("/jobs/{id}");
    let mut consecutive_errors = 0;
    for _ in 0..900 {
        if state.cancelled() {
            return cancel_job(state, cloud, org, id).await;
        }
        match cloud.request(Method::GET, &path, Some(org), None).await {
            Ok(job) => {
                if terminal_job(state, id, &job) {
                    return Ok(());
                }
                consecutive_errors = 0;
            }
            Err(reason) => {
                consecutive_errors += 1;
                if consecutive_errors == 3 && !state.cancelled() {
                    return detach(state, id, reason);
                }
            }
        }
        tokio::select! {
            _ = state.wait_for_cancel() => {},
            _ = tokio::time::sleep(Duration::from_secs(2)) => {},
        }
    }
    detach(
        state,
        id,
        "The analysis is taking longer than expected.".into(),
    )
}

#[tauri::command]
pub async fn cloud_run_start(
    app: tauri::AppHandle,
    cloud: tauri::State<'_, Cloud>,
    run: tauri::State<'_, RunState>,
    workspace_id: String,
    org: String,
    tools: Vec<String>,
    config: Option<ToolConfig>,
) -> Result<(), String> {
    let folder = linked_root(root(&app.state::<WorkspaceState>(), &workspace_id)?)
        .ok_or("The selected folder is no longer available")?;
    let ignore = UploadIgnore::parse(&crate::settings::cloud_upload_ignore_rules(app.clone())?)?;
    let running = run.begin()?;
    let options = UploadOptions {
        ignore,
        app: Some(app),
    };
    let outcome = start(&run, &cloud, folder, &org, tools, config, options).await;
    drop(running);
    outcome
}

#[tauri::command]
pub fn cloud_run_status(run: tauri::State<'_, RunState>) -> Phase {
    run.phase()
}

#[tauri::command]
pub async fn cloud_run_confirm(
    cloud: tauri::State<'_, Cloud>,
    run: tauri::State<'_, RunState>,
    job: String,
) -> Result<(), String> {
    confirm(&run, &cloud, &job).await
}

/// Refuses a quote. While the run is packing, uploading or executing, a loop
/// reads the cancellation flag and stops; parked on its quote, nothing is
/// running to read it, so the refusal has to cancel the job itself. Nothing
/// was spent: the confirmation is what spends.
pub(crate) async fn refuse(
    state: &RunState,
    cloud: &Cloud,
    reviewed_job: &str,
) -> Result<(), String> {
    state.acquire()?;
    let _running = Running(state);
    let Phase::Quoted { job, org, .. } = state.phase() else {
        return Ok(());
    };
    if job != reviewed_job {
        return Ok(());
    }
    state.set(Phase::StopRequested);
    cancel_job(state, cloud, &org, &job).await
}

#[tauri::command]
pub async fn cloud_run_cancel(
    cloud: tauri::State<'_, Cloud>,
    run: tauri::State<'_, RunState>,
    job: Option<String>,
) -> Result<(), String> {
    if let Some(job) = job {
        return refuse(&run, &cloud, &job).await;
    }
    run.request_cancel();
    if let Phase::Quoted { job, .. } = run.phase() {
        return refuse(&run, &cloud, &job).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud::Session;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::sync::mpsc;

    const UPLOAD_AUTHORISED: &str = r#"{"upload_id":"u1","put_url":"{BASE}/put","expires_at":"2030-01-01T00:00:00Z","max_bytes":1048576}"#;
    const UPLOAD_TINY_LIMIT: &str = r#"{"upload_id":"u1","put_url":"{BASE}/put","expires_at":"2030-01-01T00:00:00Z","max_bytes":10}"#;
    const VERIFYING: &str = r#"{"upload_id":"u1","state":"verifying"}"#;
    const READY: &str = r#"{"upload_id":"u1","state":"verified","input_id":"in-1"}"#;
    const REJECTED: &str =
        r#"{"upload_id":"u1","state":"rejected","reject_reason":"too many files"}"#;
    const CREATED_JOB: &str = r#"{"id":"job-1","status":"preparing_input","created_at":"2026-01-01T00:00:00Z","runs":[]}"#;
    const QUOTING_JOB: &str =
        r#"{"id":"job-1","status":"quoting","created_at":"2026-01-01T00:00:00Z","runs":[]}"#;
    const QUOTED_JOB: &str = r#"{"id":"job-1","status":"awaiting_confirmation","created_at":"2026-01-01T00:00:00Z","runs":[],"quote_id":"q1","reserved_ctu":4000,"confirm_deadline":"2030-01-01T00:00:00Z"}"#;

    /// A platform that answers a scripted list of replies in order and records
    /// the paths it was asked for.
    struct Stub {
        base: String,
        paths: mpsc::Receiver<String>,
        job_payload: mpsc::Receiver<Value>,
    }

    fn stub_platform(replies: Vec<(u16, &'static str)>) -> Stub {
        stub_platform_with_put_gate(replies, None)
    }

    fn stub_platform_with_put_gate(
        replies: Vec<(u16, &'static str)>,
        put_gate: Option<mpsc::Receiver<()>>,
    ) -> Stub {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let base = format!("http://{address}");
        let (tx, paths) = mpsc::channel();
        let (payload_tx, job_payload) = mpsc::channel();
        let origin = base.clone();
        std::thread::spawn(move || {
            for (status, body) in replies {
                let Ok((mut stream, _)) = listener.accept() else {
                    return;
                };
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                let path = first.split_whitespace().nth(1).unwrap_or("").to_string();
                let _ = tx.send(path.clone());
                let mut length = 0usize;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.to_lowercase().starts_with("content-length:") {
                        length = line.split(':').nth(1).unwrap().trim().parse().unwrap();
                    }
                    if line == "\r\n" {
                        break;
                    }
                }
                let mut body_in = vec![0u8; length];
                let _ = reader.read_exact(&mut body_in);
                if path == "/v1/jobs" {
                    let _ = payload_tx.send(serde_json::from_slice(&body_in).unwrap());
                }
                if path == "/put" {
                    if let Some(gate) = &put_gate {
                        let _ = gate.recv_timeout(Duration::from_secs(5));
                    }
                }
                let body = body.replace("{BASE}", &origin);
                let response = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        Stub {
            base,
            paths,
            job_payload,
        }
    }

    impl Stub {
        fn cloud(&self) -> Cloud {
            Cloud(tokio::sync::Mutex::new(Session::for_tests(format!(
                "{}/v1",
                self.base
            ))))
        }
        fn seen(&self) -> Vec<String> {
            let mut out = Vec::new();
            while let Ok(path) = self.paths.try_recv() {
                out.push(path);
            }
            out
        }
        async fn wait_for_path(&self, expected: &str) {
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    if self.paths.try_recv().is_ok_and(|path| path == expected) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
        }
    }

    fn workspace() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("work");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.c"), b"int a;").unwrap();
        (dir, root)
    }

    fn tiny_archive() -> (tempfile::TempDir, Packed) {
        let (dir, root) = workspace();
        let out = dir.path().join("archive.tar.zst");
        let packed = pack(
            &root,
            &out,
            &AtomicBool::new(false),
            &UploadIgnore::default(),
            &|_, _| {},
        )
        .unwrap();
        (dir, packed)
    }

    #[tokio::test]
    async fn selected_tool_options_are_sent_and_verified_on_the_quote() {
        let quoted = r#"{"id":"job-1","status":"awaiting_confirmation","reserved_ctu":42,"runs":[{"tool":"stack","version":"2.1","effective_config":{"depth":5}}]}"#;
        let preview = r#"{"tools":[{"id":"stack","version":"2.1","effective_config":{"depth":5},"options":[{"name":"depth","value":5,"source":"request"},{"name":"smt","value":true,"source":"default"}]}]}"#;
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, READY),
            (200, preview),
            (201, CREATED_JOB),
            (200, quoted),
        ]);
        let (_directory, root) = workspace();
        let state = RunState::default();
        let config = json!({"config_version":2,"tools":{"stack":{"depth":5}}});
        start(
            &state,
            &stub.cloud(),
            root,
            "alpha",
            vec!["stack".into()],
            Some(serde_json::from_value(config.clone()).unwrap()),
            UploadOptions::default(),
        )
        .await
        .unwrap();
        let sent = stub.job_payload.try_recv().unwrap();
        assert_eq!(sent["tools"], json!(["stack"]));
        assert_eq!(sent["config"], config);
        assert_eq!(sent["allow_partial"], false);
        assert!(sent.get("auto_confirm").is_none());
        let serialized = serde_json::to_value(state.phase()).unwrap();
        assert_eq!(serialized["tools"][0]["config"], json!({"depth":5}));
        assert_eq!(serialized["tools"][0]["options"][1]["source"], "default");
    }

    #[tokio::test]
    async fn a_platform_that_ignores_the_config_does_not_get_an_approval() {
        let quoted = r#"{"id":"job-1","status":"awaiting_confirmation","reserved_ctu":42,"runs":[{"tool":"stack","version":"2.1","effective_config":{}}]}"#;
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, READY),
            (404, "{}"),
            (201, CREATED_JOB),
            (200, quoted),
        ]);
        let (_directory, root) = workspace();
        let state = RunState::default();
        let config =
            serde_json::from_value(json!({"config_version":2,"tools":{"stack":{"depth":5}}}))
                .unwrap();
        // Keep the workspace alive while the staged archive reads it.
        assert!(start(
            &state,
            &stub.cloud(),
            root,
            "alpha",
            vec!["stack".into()],
            Some(config),
            UploadOptions::default(),
        )
        .await
        .is_err());
        assert!(matches!(state.phase(), Phase::Failed { .. }));
        assert!(!stub.seen().iter().any(|path| path.ends_with("/confirm")));
    }

    #[tokio::test]
    async fn uploads_then_waits_for_the_input_id() {
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, READY),
        ]);
        let (_dir, packed) = tiny_archive();
        let input = upload(&stub.cloud(), "alpha", &packed, &RunState::default())
            .await
            .unwrap();
        assert_eq!(input, "in-1");
        assert_eq!(
            stub.seen(),
            vec![
                "/v1/uploads",
                "/put",
                "/v1/uploads/u1/complete",
                "/v1/uploads/u1"
            ]
        );
    }

    #[tokio::test]
    async fn sending_archive_bytes_does_not_hold_the_shared_session() {
        let (release, gate) = mpsc::channel();
        let stub = stub_platform_with_put_gate(
            vec![
                (201, UPLOAD_AUTHORISED),
                (200, ""),
                (202, VERIFYING),
                (200, READY),
            ],
            Some(gate),
        );
        let (_dir, packed) = tiny_archive();
        let cloud = stub.cloud();
        let state = RunState::default();
        let inspect = async {
            stub.wait_for_path("/put").await;
            assert!(cloud.0.try_lock().is_ok());
            release.send(()).unwrap();
        };
        let (input, ()) = tokio::join!(upload(&cloud, "alpha", &packed, &state), inspect);
        assert_eq!(input.unwrap(), "in-1");
    }

    #[tokio::test]
    async fn cancellation_interrupts_an_upload_and_shows_transferred_bytes() {
        let (release, gate) = mpsc::channel();
        let stub =
            stub_platform_with_put_gate(vec![(201, UPLOAD_AUTHORISED), (200, "")], Some(gate));
        let (_dir, packed) = tiny_archive();
        let cloud = stub.cloud();
        let state = RunState::default();
        let stop = async {
            stub.wait_for_path("/put").await;
            tokio::time::timeout(Duration::from_secs(3), async {
                while !matches!(state.phase(), Phase::Uploading { transferred, .. } if transferred == packed.size) {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }).await.unwrap();
            state.request_cancel();
            assert_eq!(state.phase(), Phase::StopRequested);
        };
        let (result, ()) = tokio::join!(upload(&cloud, "alpha", &packed, &state), stop);
        assert_eq!(result.unwrap_err(), "Cancelled");
        release.send(()).unwrap();
        assert!(
            stub.seen().is_empty(),
            "the interrupted transfer was not finalized"
        );
    }

    #[tokio::test]
    async fn cancellation_during_verification_does_not_create_a_job() {
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, VERIFYING),
        ]);
        let (_dir, root) = workspace();
        let cloud = stub.cloud();
        let state = RunState::default();
        let stop = async {
            stub.wait_for_path("/v1/uploads/u1").await;
            assert_eq!(state.phase(), Phase::Verifying);
            state.request_cancel();
            assert_eq!(state.phase(), Phase::StopRequested);
        };
        let (result, ()) = tokio::join!(
            start(
                &state,
                &cloud,
                root,
                "alpha",
                vec![],
                None,
                UploadOptions::default()
            ),
            stop
        );
        result.unwrap();
        assert_eq!(state.phase(), Phase::Cancelled { spent: false });
        assert!(stub.seen().is_empty());
    }

    #[tokio::test]
    async fn the_upload_is_finished_when_the_platform_says_verified() {
        // The states are authorized, completed, verified, rejected and expired.
        // Waiting for a "ready" that never comes cost two minutes and then
        // failed an upload the platform had accepted in three seconds.
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, r#"{"upload_id":"u1","state":"completed"}"#),
            (
                200,
                r#"{"upload_id":"u1","state":"verified","input_id":"in-7"}"#,
            ),
        ]);
        let (_dir, packed) = tiny_archive();
        let input = upload(&stub.cloud(), "alpha", &packed, &RunState::default())
            .await
            .unwrap();
        assert_eq!(input, "in-7");
    }

    #[tokio::test]
    async fn an_expired_upload_says_so_rather_than_waiting() {
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, r#"{"upload_id":"u1","state":"expired"}"#),
        ]);
        let (_dir, packed) = tiny_archive();
        let err = upload(&stub.cloud(), "alpha", &packed, &RunState::default())
            .await
            .unwrap_err();
        assert!(err.contains("expired"), "err = {err}");
    }

    #[tokio::test]
    async fn an_archive_over_the_authorised_size_is_refused_before_it_travels() {
        let stub = stub_platform(vec![(201, UPLOAD_TINY_LIMIT)]);
        let (_dir, packed) = tiny_archive();
        let err = upload(&stub.cloud(), "alpha", &packed, &RunState::default())
            .await
            .unwrap_err();
        assert!(err.contains("too large"), "err = {err}");
        assert_eq!(stub.seen(), vec!["/v1/uploads"], "nothing was sent");
    }

    #[tokio::test]
    async fn a_rejected_upload_is_reported_in_the_platforms_words() {
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, REJECTED),
        ]);
        let (_dir, packed) = tiny_archive();
        let err = upload(&stub.cloud(), "alpha", &packed, &RunState::default())
            .await
            .unwrap_err();
        assert!(err.contains("too many files"), "err = {err}");
    }

    #[tokio::test]
    async fn the_run_parks_on_its_quote_and_spends_nothing_until_confirmed() {
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, READY),
            (201, CREATED_JOB),
            (200, QUOTING_JOB),
            (200, QUOTED_JOB),
        ]);
        let state = RunState::default();
        let (_dir, root) = workspace();
        start(
            &state,
            &stub.cloud(),
            root,
            "alpha",
            vec![],
            None,
            UploadOptions::default(),
        )
        .await
        .unwrap();

        match state.phase() {
            Phase::Quoted { ctu, ref job, .. } => {
                assert_eq!(ctu, 4000);
                assert_eq!(job, "job-1");
            }
            other => panic!("phase = {other:?}"),
        }
        assert!(
            !stub.seen().iter().any(|p| p.ends_with("/confirm")),
            "nothing was confirmed"
        );
    }

    #[tokio::test]
    async fn refusing_a_quote_cancels_the_job_and_spends_nothing() {
        // Refuser did nothing: the cancellation flag was raised and, with the
        // run parked on its quote, nothing was running to read it. The notice
        // stayed and the job waited on the platform until its deadline.
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, READY),
            (201, CREATED_JOB),
            (200, QUOTING_JOB),
            (200, QUOTED_JOB),
            (200, ""),
        ]);
        let state = RunState::default();
        let (_dir, root) = workspace();
        start(
            &state,
            &stub.cloud(),
            root,
            "alpha",
            vec![],
            None,
            UploadOptions::default(),
        )
        .await
        .unwrap();
        assert!(matches!(state.phase(), Phase::Quoted { .. }));

        refuse(&state, &stub.cloud(), "job-1").await.unwrap();

        assert!(
            matches!(state.phase(), Phase::Cancelled { spent: false }),
            "phase = {:?}",
            state.phase()
        );
        assert!(
            stub.seen()
                .iter()
                .any(|p| p.ends_with("/jobs/job-1/cancel")),
            "the platform was told: {:?}",
            stub.seen()
        );
        assert!(
            !stub.seen().iter().any(|p| p.ends_with("/confirm")),
            "nothing was confirmed"
        );
    }

    #[tokio::test]
    async fn the_cost_is_read_after_the_platform_has_priced_the_job() {
        // A job is created before it is priced. Reading the cost off the
        // creation answer showed 0 CTU and invited approval of a real charge.
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, READY),
            (201, CREATED_JOB),
            (200, QUOTING_JOB),
            (200, QUOTED_JOB),
        ]);
        let state = RunState::default();
        let (_dir, root) = workspace();
        start(
            &state,
            &stub.cloud(),
            root,
            "alpha",
            vec![],
            None,
            UploadOptions::default(),
        )
        .await
        .unwrap();
        match state.phase() {
            Phase::Quoted { ctu, .. } => {
                assert_eq!(ctu, 4000, "the priced total, not the empty one")
            }
            other => panic!("phase = {other:?}"),
        }
    }

    #[test]
    fn only_a_valid_explicit_amount_can_be_quoted() {
        for quote in [
            json!({}),
            json!({"reserved_ctu": null}),
            json!({"reserved_ctu": "0"}),
            json!({"reserved_ctu": -1}),
            json!({"reserved_ctu": 1.5}),
            json!({"reserved_ctu": 9_007_199_254_740_993_i64}),
        ] {
            assert!(
                parse_quote(&quote, "job-1".into(), "alpha").is_err(),
                "{quote}"
            );
        }
        let zero = parse_quote(
            &json!({"reserved_ctu": 0, "confirm_deadline": null}),
            "job-1".into(),
            "alpha",
        );
        assert!(matches!(
            zero,
            Ok(Phase::Quoted {
                ctu: 0,
                deadline: None,
                ..
            })
        ));
        assert!(parse_quote(
            &json!({"reserved_ctu": 0, "confirm_deadline": "tomorrow"}),
            "job-1".into(),
            "alpha",
        )
        .is_err());
    }

    #[tokio::test]
    async fn confirmation_cannot_send_a_stale_or_expired_quote() {
        let stub = stub_platform(vec![]);
        let state = RunState::default();
        let quote = |job| parse_quote(&job, "job-1".into(), "alpha").unwrap();
        state.set(quote(json!({"reserved_ctu": 300})));
        let cloud = stub.cloud();
        assert!(confirm(&state, &cloud, "old-job").await.is_err());
        assert!(matches!(state.phase(), Phase::Quoted { .. }));

        state.set(quote(json!({
            "reserved_ctu": 300,
            "confirm_deadline": "2099-01-01T00:00:00Z",
            "quote_expires_at": "2000-01-01T00:00:00Z",
        })));
        assert_eq!(
            state.phase(),
            Phase::Expired {
                job: "job-1".into(),
                org: "alpha".into(),
            }
        );
        assert!(confirm(&state, &cloud, "job-1").await.is_err());
        assert!(state.begin().is_ok(), "an expired quote permits a new run");
        assert!(stub.seen().is_empty());
    }

    #[tokio::test]
    async fn a_refused_analysis_says_why_instead_of_quoting_nothing() {
        let stub = stub_platform(vec![
            (201, UPLOAD_AUTHORISED),
            (200, ""),
            (202, VERIFYING),
            (200, READY),
            (201, CREATED_JOB),
            (
                200,
                r#"{"id":"job-1","status":"rejected","rejection_reason":"insufficient CTU","created_at":"2026-01-01T00:00:00Z","runs":[]}"#,
            ),
        ]);
        let state = RunState::default();
        let (_dir, root) = workspace();
        start(
            &state,
            &stub.cloud(),
            root,
            "alpha",
            vec![],
            None,
            UploadOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(
            state.phase(),
            Phase::Rejected {
                job: "job-1".into(),
                reason: "insufficient CTU".into(),
            }
        );
    }

    #[tokio::test]
    async fn cancelling_before_the_quote_is_approved_confirms_nothing() {
        let stub = stub_platform(vec![]);
        let state = RunState::default();
        let (_dir, root) = workspace();
        state.request_cancel();
        start(
            &state,
            &stub.cloud(),
            root,
            "alpha",
            vec![],
            None,
            UploadOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(state.phase(), Phase::Cancelled { spent: false });
        assert!(stub.seen().is_empty(), "nothing reached the platform");
    }

    #[tokio::test]
    async fn the_run_finishes_when_the_platform_says_completed() {
        // Waiting for a "succeeded" the platform never sends would have polled
        // for half an hour after the user had already paid.
        let stub = stub_platform(vec![
            (
                200,
                r#"{"id":"job-1","status":"queued","created_at":"2026-01-01T00:00:00Z","runs":[]}"#,
            ),
            (
                200,
                r#"{"id":"job-1","status":"running","created_at":"2026-01-01T00:00:00Z","runs":[]}"#,
            ),
            (
                200,
                r#"{"id":"job-1","status":"completed","conclusion":"findings","created_at":"2026-01-01T00:00:00Z","runs":[]}"#,
            ),
        ]);
        let state = RunState::default();
        state.set(
            parse_quote(
                &serde_json::from_str(QUOTED_JOB).unwrap(),
                "job-1".into(),
                "alpha",
            )
            .unwrap(),
        );
        confirm(&state, &stub.cloud(), "job-1").await.unwrap();
        assert_eq!(
            state.phase(),
            Phase::Done {
                job: "job-1".into()
            }
        );
    }

    #[tokio::test]
    async fn unrelated_requests_run_between_job_status_reads() {
        let stub = stub_platform(vec![
            (200, "{}"),
            (200, r#"{"status":"running"}"#),
            (200, r#"{"quota":100}"#),
            (200, r#"{"status":"completed"}"#),
        ]);
        let state = RunState::default();
        let cloud = stub.cloud();
        state.set(parse_quote(&json!({"reserved_ctu": 3}), "job-1".into(), "alpha").unwrap());
        let read_quota = async {
            tokio::time::timeout(Duration::from_secs(1), async {
                loop {
                    if stub
                        .paths
                        .try_recv()
                        .is_ok_and(|path| path == "/v1/jobs/job-1")
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                let quota = cloud
                    .request(Method::GET, "/quota", Some("alpha"), None)
                    .await
                    .unwrap();
                assert_eq!(quota["quota"], 100);
            })
            .await
            .unwrap();
        };
        let (result, ()) = tokio::join!(confirm(&state, &cloud, "job-1"), read_quota);
        result.unwrap();
    }

    #[tokio::test]
    async fn sending_stop_during_execution_requires_a_platform_outcome() {
        let stub = stub_platform(vec![
            (200, "{}"),
            (200, r#"{"status":"running"}"#),
            (503, r#"{"title":"Connection lost"}"#),
            (200, r#"{"status":"running"}"#),
        ]);
        let state = RunState::default();
        let cloud = stub.cloud();
        state.set(parse_quote(&json!({"reserved_ctu": 3}), "job-1".into(), "alpha").unwrap());
        let stop = async {
            stub.wait_for_path("/v1/jobs/job-1").await;
            state.request_cancel();
            assert_eq!(state.phase(), Phase::StopRequested);
        };
        let (result, ()) = tokio::join!(confirm(&state, &cloud, "job-1"), stop);
        result.unwrap();
        assert!(
            matches!(state.phase(), Phase::Detached { job, reason } if job == "job-1" && reason.contains("Connection lost"))
        );
        assert_eq!(stub.seen(), vec!["/v1/jobs/job-1/cancel", "/v1/jobs/job-1"]);
    }

    #[tokio::test]
    async fn a_remote_cancellation_is_never_a_completed_report() {
        let stub = stub_platform(vec![(200, "{}"), (200, r#"{"status":"cancelled"}"#)]);
        let state = RunState::default();
        state.set(parse_quote(&json!({"reserved_ctu": 3}), "job-1".into(), "alpha").unwrap());
        confirm(&state, &stub.cloud(), "job-1").await.unwrap();
        assert_eq!(state.phase(), Phase::Cancelled { spent: true });
    }

    #[tokio::test]
    async fn a_second_run_is_refused_while_one_is_going() {
        let state = RunState::default();
        let _guard = state.begin().unwrap();
        assert_eq!(state.begin().unwrap_err(), "An analysis is already running");
    }

    #[tokio::test]
    async fn the_temporary_archive_is_gone_when_the_run_ends() {
        let stub = stub_platform(vec![(500, r#"{"title":"nope"}"#)]);
        let state = RunState::default();
        let (_dir, root) = workspace();
        {
            let _running = state.begin().unwrap();
            let _ = start(
                &state,
                &stub.cloud(),
                root,
                "alpha",
                vec![],
                None,
                UploadOptions::default(),
            )
            .await;
            assert!(
                state.archive_path().is_some_and(|p| p.exists()),
                "the archive exists while the run does"
            );
        }
        assert!(
            state.archive_path().is_none(),
            "the archive goes when the run ends"
        );
    }

    #[tokio::test]
    async fn a_failed_run_says_what_the_platform_said() {
        let stub = stub_platform(vec![(500, r#"{"title":"Storage unavailable"}"#)]);
        let state = RunState::default();
        let (_dir, root) = workspace();
        let _ = start(
            &state,
            &stub.cloud(),
            root,
            "alpha",
            vec![],
            None,
            UploadOptions::default(),
        )
        .await;
        match state.phase() {
            Phase::Failed { reason } => {
                assert!(reason.contains("Storage unavailable"), "reason = {reason}")
            }
            other => panic!("phase = {other:?}"),
        }
    }
}
