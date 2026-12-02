use crate::workspace::{document_revision, resolve, root, WorkspaceState};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tauri::Manager;

pub type Revisions = BTreeMap<String, String>;
const RETAINED_RUNS: usize = 24;
const MAX_MANIFEST: u64 = 16 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Upload {
    pub id: String,
    pub org: String,
    pub started_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api: Option<String>,
}

pub fn directory(app: &tauri::AppHandle, folder: &Path) -> Option<PathBuf> {
    let key = format!("{:x}", Sha256::digest(folder.to_string_lossy().as_bytes()));
    Some(
        app.path()
            .app_config_dir()
            .ok()?
            .join("workspace-diagnostics")
            .join(key),
    )
}

pub fn relative_path(root: &Path, file: &Path) -> Option<String> {
    Some(file.strip_prefix(root).ok()?.to_str()?.replace('\\', "/"))
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let input = std::fs::File::open(path).ok()?;
    if input.metadata().ok()?.len() > MAX_MANIFEST {
        return None;
    }
    serde_json::from_reader(std::io::BufReader::new(input)).ok()
}

fn write_json(path: &Path, data: &impl Serialize) -> Result<(), String> {
    let folder = path.parent().ok_or("Missing diagnostics directory")?;
    std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    let mut temporary = tempfile::NamedTempFile::new_in(folder).map_err(|e| e.to_string())?;
    serde_json::to_writer(temporary.as_file_mut(), data).map_err(|e| e.to_string())?;
    if temporary
        .as_file()
        .metadata()
        .map_err(|e| e.to_string())?
        .len()
        > MAX_MANIFEST
    {
        return Err("Workspace diagnostics manifest exceeds the size limit".into());
    }
    temporary.persist(path).map_err(|e| e.to_string())?;
    Ok(())
}

fn trim(directory: &Path) {
    let Ok(files) = std::fs::read_dir(directory) else {
        return;
    };
    let mut runs: Vec<_> = files
        .flatten()
        .filter_map(|file| {
            if file.path().extension()?.to_str()? != "json" {
                return None;
            }
            Some((file.metadata().ok()?.modified().ok()?, file.path()))
        })
        .collect();
    runs.sort_unstable_by(|a, b| b.cmp(a));
    for (_, path) in runs.into_iter().skip(RETAINED_RUNS) {
        let _ = std::fs::remove_file(path.with_extension("upload"));
        let _ = std::fs::remove_file(path);
    }
}

pub fn remember_local(app: &tauri::AppHandle, folder: &Path, id: &str, revisions: &Revisions) {
    if let Some(directory) = directory(app, folder).map(|p| p.join("local")) {
        let _ = write_json(&directory.join(format!("{id}.json")), revisions);
        trim(&directory);
    }
}

fn id_key(id: &str) -> String {
    format!("{:x}", Sha256::digest(id.as_bytes()))
}

pub fn remember_upload(directory: &Path, upload: &Upload, revisions: &Revisions) {
    let directory = directory.join("uploads");
    let key = id_key(&upload.id);
    let path = directory.join(format!("{key}.json"));
    if write_json(&path, revisions).is_err() {
        let _ = write_json(&path, &Revisions::new());
    }
    let _ = write_json(&directory.join(format!("{key}.upload")), upload);
    trim(&directory);
}

pub(crate) fn matches_upload(directory: &Path, api: &str, org: &str, id: &str) -> bool {
    let path = directory
        .join("uploads")
        .join(format!("{}.upload", id_key(id)));
    read_json::<Upload>(&path).is_some_and(|upload| {
        upload.id == id
            && upload.org == org
            && crate::cloud::matches_upload_api(api, upload.api.as_deref())
    })
}

#[tauri::command]
pub async fn workspace_diagnostic_uploads(
    app: tauri::AppHandle,
    state: tauri::State<'_, WorkspaceState>,
    cloud: tauri::State<'_, crate::cloud::Cloud>,
    workspace_id: String,
) -> Result<Vec<Upload>, String> {
    let folder = root(&state, &workspace_id)?;
    let Some(directory) = directory(&app, &folder) else {
        return Ok(Vec::new());
    };
    let api = cloud.base_url().await;
    tokio::task::spawn_blocking(move || {
        std::fs::read_dir(directory.join("uploads"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                (path.extension()?.to_str()? == "upload")
                    .then(|| read_json::<Upload>(&path))
                    .flatten()
                    .filter(|upload| crate::cloud::matches_upload_api(&api, upload.api.as_deref()))
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn verify_diagnostic_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
    run_id: String,
    path: String,
    revision: String,
    org_id: Option<String>,
) -> Result<bool, String> {
    let folder = root(&state, &workspace_id)?;
    let Some(directory) = directory(&app, &folder) else {
        return Ok(false);
    };
    let scope = match org_id {
        Some(org) => Some((app.state::<crate::cloud::Cloud>().base_url().await, org)),
        None => None,
    };
    tokio::task::spawn_blocking(move || {
        if let Some((api, org)) = scope {
            if !matches_upload(&directory, &api, &org, &run_id) {
                return Ok(false);
            }
            return verify_revision(
                &folder,
                &path,
                &revision,
                upload_revisions(&directory, &run_id),
            );
        }
        verify(&folder, &directory, &run_id, &path, &revision)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn verify(
    folder: &Path,
    directory: &Path,
    run_id: &str,
    path: &str,
    revision: &str,
) -> Result<bool, String> {
    let local = uuid::Uuid::parse_str(run_id)
        .ok()
        .and_then(|id| read_json::<Revisions>(&directory.join("local").join(format!("{id}.json"))));
    let revisions = local.or_else(|| upload_revisions(directory, run_id));
    verify_revision(folder, path, revision, revisions)
}

fn upload_revisions(directory: &Path, run_id: &str) -> Option<Revisions> {
    read_json(
        &directory
            .join("uploads")
            .join(format!("{}.json", id_key(run_id))),
    )
}

fn verify_revision(
    folder: &Path,
    path: &str,
    revision: &str,
    revisions: Option<Revisions>,
) -> Result<bool, String> {
    let file = resolve(folder, path)?;
    let Some(path) = relative_path(folder, &file) else {
        return Ok(false);
    };
    Ok(revisions
        .and_then(|revisions| revisions.get(&path).cloned())
        .is_some_and(|fingerprint| {
            fingerprint == revision && document_revision(&file).as_deref() == Some(revision)
        }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_upload_recovery_requires_exact_org_job_and_api_scope() {
        let dir = tempfile::tempdir().unwrap();
        let mut upload = Upload {
            id: "job".into(),
            org: "org".into(),
            started_at: 1,
            api: None,
        };
        let primary = "https://api.coretrace.fr/v1";
        let alternative = "http://localhost:1234/v1";
        remember_upload(dir.path(), &upload, &Revisions::new());
        assert!(matches_upload(dir.path(), primary, "org", "job"));
        assert!(!matches_upload(dir.path(), primary, "other", "job"));
        assert!(!matches_upload(dir.path(), primary, "org", "other"));
        assert!(!matches_upload(dir.path(), alternative, "org", "job"));

        upload.api = Some(alternative.into());
        remember_upload(dir.path(), &upload, &Revisions::new());
        assert!(matches_upload(dir.path(), alternative, "org", "job"));
        assert!(!matches_upload(dir.path(), primary, "org", "job"));
    }

    #[test]
    fn verifies_only_the_recorded_project_run_and_current_document() {
        let source = tempfile::tempdir().unwrap();
        let folder = source.path().canonicalize().unwrap();
        let manifest = tempfile::tempdir().unwrap();
        let directory = manifest.path();
        let path = "source.c";
        let input = folder.join(path);
        std::fs::write(&input, "int source;\r\n").unwrap();
        let revision = document_revision(&input).unwrap();
        let upload = Upload {
            id: "upload-job".into(),
            org: "alpha".into(),
            started_at: 1,
            api: Some("https://api.coretrace.fr/v1".into()),
        };
        let revisions = Revisions::from([(path.into(), revision.clone())]);
        remember_upload(directory, &upload, &revisions);
        assert!(verify(&folder, directory, &upload.id, path, &revision).unwrap());
        assert!(!verify(&folder, directory, "legacy-run", path, &revision).unwrap());
        assert!(!verify(&folder, directory, &upload.id, path, "old revision").unwrap());
        assert!(!verify(
            &folder,
            &directory.join("other-workspace"),
            &upload.id,
            path,
            &revision
        )
        .unwrap());
        std::fs::write(&input, "int source;\n").unwrap();
        assert!(!verify(&folder, directory, &upload.id, path, &revision).unwrap());
    }
}
