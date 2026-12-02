use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    sync::Mutex,
};
use tauri_plugin_dialog::DialogExt;

pub(crate) const MAX_FILE: u64 = 4 * 1024 * 1024;
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
}
/// Every folder currently open. A project is often several directories — a
/// library beside the application that uses it — and analysing one meant
/// closing the other.
#[derive(Default)]
pub struct WorkspaceState(pub Mutex<Vec<Workspace>>);
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    path: String,
    directory: bool,
}
#[derive(Serialize)]
pub struct Document {
    content: String,
    revision: String,
}

/// Opens a folder, or returns the one already open at that path: asking for a
/// folder twice means wanting to work in it, not wanting two of it.
pub fn activate(state: &WorkspaceState, path: PathBuf) -> Result<Workspace, String> {
    let path = path.canonicalize().map_err(|e| e.to_string())?;
    activate_canonical(state, path).map(|(workspace, _)| workspace)
}

fn activate_canonical(state: &WorkspaceState, path: PathBuf) -> Result<(Workspace, bool), String> {
    if !path.is_dir() {
        return Err("Choose a folder".into());
    }
    let mut open = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(existing) = open.iter().find(|w| w.path == path) {
        return Ok((existing.clone(), false));
    }
    let workspace = Workspace {
        id: uuid::Uuid::new_v4().to_string(),
        name: path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into(),
        path,
    };
    open.push(workspace.clone());
    Ok((workspace, true))
}
pub fn root(state: &WorkspaceState, id: &str) -> Result<PathBuf, String> {
    state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .iter()
        .find(|w| w.id == id)
        .map(|w| w.path.clone())
        .ok_or("Workspace changed; reopen the file".into())
}

/// The folders open now, in the order they were opened.
#[tauri::command]
pub fn workspaces(state: tauri::State<'_, WorkspaceState>) -> Result<Vec<Workspace>, String> {
    Ok(state.0.lock().map_err(|e| e.to_string())?.clone())
}

pub(crate) fn linked_root(path: PathBuf) -> Option<PathBuf> {
    // A symlink or junction installed in place of the chosen folder must not
    // silently grant access to a different project.
    let canonical = path.canonicalize().ok()?;
    (canonical.as_os_str() == path.as_os_str() && canonical.is_dir()).then_some(canonical)
}

#[tauri::command]
pub async fn open_report_workspace(
    app: tauri::AppHandle,
    state: tauri::State<'_, WorkspaceState>,
    cloud: tauri::State<'_, crate::cloud::Cloud>,
    org_id: String,
    job_id: String,
) -> Result<Option<Workspace>, String> {
    crate::cloud::segment(&org_id)?;
    crate::cloud::segment(&job_id)?;
    let api = cloud.base_url().await;
    let folder = match crate::settings::report_workspace(&app, &api, &org_id, &job_id)? {
        Some(path) => linked_root(path),
        None => {
            let open = state.0.lock().map_err(|e| e.to_string())?.clone();
            let mut matching = open.into_iter().filter_map(|workspace| {
                let folder = linked_root(workspace.path)?;
                let directory = crate::diagnostics::directory(&app, &folder)?;
                crate::diagnostics::matches_upload(&directory, &api, &org_id, &job_id)
                    .then_some(folder)
            });
            match (matching.next(), matching.next()) {
                (Some(folder), None) => linked_root(crate::settings::recover_report_workspace(
                    &app, api, org_id, job_id, folder,
                )?),
                _ => None,
            }
        }
    };
    let Some(folder) = folder else {
        return Ok(None);
    };
    let (workspace, opened) = activate_canonical(&state, folder)?;
    if opened {
        remember(&app, &state);
    }
    Ok(Some(workspace))
}

#[tauri::command]
pub async fn remember_report_workspace(
    app: tauri::AppHandle,
    state: tauri::State<'_, WorkspaceState>,
    cloud: tauri::State<'_, crate::cloud::Cloud>,
    org_id: String,
    job_id: String,
    workspace_id: String,
) -> Result<(), String> {
    crate::cloud::segment(&org_id)?;
    crate::cloud::segment(&job_id)?;
    let api = cloud.base_url().await;
    let folder = linked_root(root(&state, &workspace_id)?)
        .ok_or("The selected folder is no longer available")?;
    crate::settings::remember_report_workspace(&app, api, org_id, job_id, folder)
}

#[derive(Serialize)]
pub struct FileIndex {
    paths: Vec<String>,
    partial: bool,
}

#[tauri::command]
pub async fn list_all_files(
    state: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
) -> Result<FileIndex, String> {
    let root = root(&state, &workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || collect_files(&root))
        .await
        .map_err(|e| e.to_string())?
}

fn collect_files(root: &Path) -> Result<FileIndex, String> {
    const CAP: usize = 100_000;
    let mut partial = false;
    let mut found = Vec::new();
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else {
            partial = true;
            continue;
        };
        for entry in entries {
            let Ok(entry) = entry else {
                partial = true;
                continue;
            };
            let Ok(kind) = entry.file_type() else {
                partial = true;
                continue;
            };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_symlink() || is_restricted_entry_name(&name) {
                continue;
            }
            let path = entry.path();
            if kind.is_dir() {
                if !crate::pack::excluded(&name) && !name.starts_with('.') {
                    folders.push(path);
                }
                continue;
            }
            if let Ok(relative) = path.strip_prefix(root) {
                found.push(relative.to_string_lossy().replace('\\', "/"));
                if found.len() >= CAP {
                    found.sort();
                    return Ok(FileIndex {
                        paths: found,
                        partial: true,
                    });
                }
            }
        }
    }
    found.sort();
    Ok(FileIndex {
        paths: found,
        partial,
    })
}

/// Writes the open folders down so the next session finds them.
pub fn remember(app: &tauri::AppHandle, state: &WorkspaceState) {
    if let Ok(open) = state.0.lock() {
        crate::settings::remember_workspaces(app, open.iter().map(|w| w.path.clone()).collect());
    }
}

/// Closes one folder. The files on disk are untouched.
#[tauri::command]
pub fn close_workspace(
    app: tauri::AppHandle,
    state: tauri::State<'_, WorkspaceState>,
    id: String,
) -> Result<Vec<Workspace>, String> {
    let remaining = {
        let mut open = state.0.lock().map_err(|e| e.to_string())?;
        open.retain(|w| w.id != id);
        open.clone()
    };
    remember(&app, &state);
    Ok(remaining)
}
fn is_restricted_entry_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(".git") || name.contains(':')
}

pub fn resolve(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let path = Path::new(relative);
    if path
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
        && !relative.is_empty()
    {
        return Err("Only workspace-relative paths are allowed".into());
    }
    if path
        .components()
        .any(|c| is_restricted_entry_name(&c.as_os_str().to_string_lossy()))
    {
        return Err("Git metadata and alternate streams cannot be edited".into());
    }
    let resolved = root.join(path).canonicalize().map_err(|e| e.to_string())?;
    if !resolved.starts_with(root) {
        return Err("Path leaves the selected workspace".into());
    }
    if resolved
        .strip_prefix(root)
        .map_err(|e| e.to_string())?
        .components()
        .any(|c| c.as_os_str().to_string_lossy().eq_ignore_ascii_case(".git"))
    {
        return Err("Git metadata cannot be edited through an alias".into());
    }
    Ok(resolved)
}
fn read(path: &Path) -> Result<Document, String> {
    if !path.is_file() || path.metadata().map_err(|e| e.to_string())?.len() > MAX_FILE {
        return Err("Choose a text file smaller than 4 MiB".into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|e| e.to_string())?
        .take(MAX_FILE + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > MAX_FILE as usize {
        return Err("File exceeds 4 MiB".into());
    }
    let content = String::from_utf8(bytes).map_err(|_| "This file is not UTF-8 text")?;
    if content.contains('\0') {
        return Err("Binary files cannot be edited".into());
    }
    let revision = format!("{:x}", Sha256::digest(content.as_bytes()));
    Ok(Document { content, revision })
}

pub(crate) fn document_revision(path: &Path) -> Option<String> {
    read(path).ok().map(|document| document.revision)
}
async fn git_read(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let mut command = tokio::process::Command::new("git");
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    command.current_dir(root).args(args).kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(5), command.output())
        .await
        .map_err(|_| "La vérification du dépôt Git a expiré.")?
        .map_err(|_| "Impossible de vérifier le dépôt Git local.")?;
    output
        .status
        .success()
        .then_some(output.stdout)
        .ok_or_else(|| "Ce dossier ne contient pas la révision analysée.".into())
}

fn git_origin(value: &str) -> Option<(String, String)> {
    if let Ok(url) = url::Url::parse(value) {
        let host = url.host_str()?.to_owned();
        return Some((
            host,
            url.path()
                .trim_matches('/')
                .trim_end_matches(".git")
                .to_owned(),
        ));
    }
    let (_, address) = value.split_once('@')?;
    let (host, path) = address.split_once(':')?;
    Some((
        host.to_owned(),
        path.trim_matches('/').trim_end_matches(".git").to_owned(),
    ))
}

/// Return only the provider and repository name. An origin URL may contain credentials.
#[tauri::command]
pub async fn workspace_repository_origin(
    state: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
) -> Result<Option<(String, String)>, String> {
    let folder = root(&state, &workspace_id)?;
    let Ok(prefix) = git_read(&folder, &["rev-parse", "--show-prefix"]).await else {
        return Ok(None);
    };
    if !String::from_utf8_lossy(&prefix).trim().is_empty() {
        return Ok(None);
    }
    let Ok(remote) = git_read(&folder, &["config", "--get", "remote.origin.url"]).await else {
        return Ok(None);
    };
    Ok(git_origin(String::from_utf8_lossy(&remote).trim()))
}

#[tauri::command]
pub async fn verify_finding_source(
    state: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
    path: String,
    repository: String,
    host: String,
    commit: String,
    allow_other_head: Option<bool>,
) -> Result<Document, String> {
    let folder = root(&state, &workspace_id)?;
    verify_revision_with_head(
        &folder,
        &path,
        &repository,
        &host,
        &commit,
        !allow_other_head.unwrap_or(false),
    )
    .await
}

#[cfg(test)]
async fn verify_revision(
    root: &Path,
    path: &str,
    repository: &str,
    host: &str,
    commit: &str,
) -> Result<Document, String> {
    verify_revision_with_head(root, path, repository, host, commit, true).await
}

async fn verify_revision_with_head(
    root: &Path,
    path: &str,
    repository: &str,
    host: &str,
    commit: &str,
    require_head: bool,
) -> Result<Document, String> {
    if !matches!(commit.len(), 40 | 64) || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("La plateforme n’a pas indiqué le commit analysé.".into());
    }
    let file = resolve(root, path)?;
    let prefix = git_read(root, &["rev-parse", "--show-prefix"]).await?;
    if !String::from_utf8_lossy(&prefix).trim().is_empty() {
        return Err("Ouvrez la racine du dépôt analysé.".into());
    }
    let remote = git_read(root, &["config", "--get", "remote.origin.url"]).await?;
    let actual = git_origin(String::from_utf8_lossy(&remote).trim());
    if !actual.is_some_and(|(remote_host, name)| {
        remote_host.eq_ignore_ascii_case(host)
            && if host.eq_ignore_ascii_case("github.com") {
                name.eq_ignore_ascii_case(repository)
            } else {
                name == repository
            }
    }) {
        return Err("Ce dossier ne correspond pas au dépôt analysé.".into());
    }
    if require_head
        && !String::from_utf8_lossy(&git_read(root, &["rev-parse", "HEAD"]).await?)
            .trim()
            .eq_ignore_ascii_case(commit)
    {
        return Err("Ce dossier n’est pas positionné sur le commit analysé.".into());
    }
    let source = format!("{commit}:{path}");
    let size = git_read(root, &["cat-file", "-s", &source]).await?;
    if String::from_utf8_lossy(&size)
        .trim()
        .parse::<u64>()
        .unwrap_or(u64::MAX)
        > MAX_FILE
    {
        return Err("Le fichier du commit analysé dépasse 4 Mio.".into());
    }
    let content = git_read(root, &["cat-file", "blob", &source]).await?;
    let content =
        String::from_utf8(content).map_err(|_| "Le fichier analysé n’est pas du texte UTF-8.")?;
    let document = read(&file)?;
    if document.content.replace("\r\n", "\n") != content.replace("\r\n", "\n") {
        return Err("Le fichier local diffère de la version analysée.".into());
    }
    Ok(document)
}

#[tauri::command]
pub async fn choose_workspace(
    app: tauri::AppHandle,
    state: tauri::State<'_, WorkspaceState>,
) -> Result<Option<Workspace>, String> {
    match app.dialog().file().blocking_pick_folder() {
        Some(path) => {
            let workspace = activate(&state, path.into_path().map_err(|e| e.to_string())?)?;
            remember(&app, &state);
            Ok(Some(workspace))
        }
        None => Ok(None),
    }
}
#[derive(Serialize)]
pub struct DirectoryPage {
    entries: Vec<Entry>,
    total: usize,
}

#[tauri::command]
pub async fn list_files(
    state: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
    path: String,
    offset: usize,
) -> Result<DirectoryPage, String> {
    let root = root(&state, &workspace_id)?;
    tauri::async_runtime::spawn_blocking(move || directory_page(&root, &path, offset))
        .await
        .map_err(|e| e.to_string())?
}

fn directory_page(root: &Path, path: &str, offset: usize) -> Result<DirectoryPage, String> {
    const PAGE_SIZE: usize = 100;
    let entries = folder_entries(root, path)?;
    let total = entries.len();
    let entries = entries.into_iter().skip(offset).take(PAGE_SIZE).collect();
    Ok(DirectoryPage { entries, total })
}

fn folder_entries(root: &Path, path: &str) -> Result<Vec<Entry>, String> {
    let dir = resolve(root, path)?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_symlink()
            || is_restricted_entry_name(&name)
            || matches!(name.as_str(), "node_modules" | "target" | ".next" | ".venv")
        {
            continue;
        }
        entries.push(Entry {
            path: entry
                .path()
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/"),
            name,
            directory: kind.is_dir(),
        });
    }
    entries.sort_by(|a, b| {
        b.directory
            .cmp(&a.directory)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(entries)
}
#[tauri::command]
pub fn read_file(
    state: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
    path: String,
) -> Result<Document, String> {
    read(&resolve(&root(&state, &workspace_id)?, &path)?)
}
#[tauri::command]
pub fn save_file(
    state: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
    path: String,
    content: String,
    revision: String,
) -> Result<Document, String> {
    save(
        &resolve(&root(&state, &workspace_id)?, &path)?,
        &content,
        &revision,
    )
}
#[tauri::command]
pub fn save_file_copy(
    state: tauri::State<'_, WorkspaceState>,
    workspace_id: String,
    path: String,
    content: String,
) -> Result<Document, String> {
    save_copy(&root(&state, &workspace_id)?, &path, &content)
}

fn save_copy(root: &Path, relative: &str, content: &str) -> Result<Document, String> {
    if content.len() > MAX_FILE as usize || content.contains('\0') {
        return Err("Invalid or oversized text".into());
    }
    let path = Path::new(relative);
    let name = path.file_name().ok_or("Choose a filename")?;
    if is_restricted_entry_name(&name.to_string_lossy())
        || path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("Choose a workspace-relative filename".into());
    }
    let parent = path
        .parent()
        .and_then(Path::to_str)
        .ok_or("Missing parent folder")?;
    let parent = resolve(root, parent)?;
    let target = parent.join(name);
    let mut temporary = tempfile::NamedTempFile::new_in(&parent).map_err(|e| e.to_string())?;
    temporary
        .write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    temporary
        .persist_noclobber(&target)
        .map_err(|e| e.to_string())?;
    read(&target)
}

fn save(path: &Path, content: &str, revision: &str) -> Result<Document, String> {
    if content.len() > MAX_FILE as usize || content.contains('\0') {
        return Err("Invalid or oversized text".into());
    }
    if read(path)?.revision != revision {
        return Err("FILE_CONFLICT: File changed on disk; your draft has been kept.".into());
    }
    let permissions = fs::metadata(path).map_err(|e| e.to_string())?.permissions();
    if permissions.readonly() {
        return Err("File is read-only".into());
    }
    let mut temporary =
        tempfile::NamedTempFile::new_in(path.parent().ok_or("Missing parent folder")?)
            .map_err(|e| e.to_string())?;
    temporary
        .write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    temporary
        .as_file()
        .set_permissions(permissions)
        .map_err(|e| e.to_string())?;
    temporary.as_file().sync_all().map_err(|e| e.to_string())?;
    if read(path)?.revision != revision {
        return Err("FILE_CONFLICT: File changed while saving; your draft has been kept.".into());
    }
    temporary.persist(path).map_err(|e| e.to_string())?;
    read(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_reopens_its_canonical_folder_and_rejects_missing_or_replaced_roots() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        fs::create_dir(&project).unwrap();
        let project = project.canonicalize().unwrap();
        assert_eq!(linked_root(project.clone()), Some(project.clone()));
        let mut alias = project.as_os_str().to_os_string();
        alias.push("/.");
        assert_eq!(linked_root(PathBuf::from(alias)), None);

        let state = WorkspaceState::default();
        let (first, opened) =
            activate_canonical(&state, linked_root(project.clone()).unwrap()).unwrap();
        assert!(opened);
        let (reopened, opened) =
            activate_canonical(&state, linked_root(project.clone()).unwrap()).unwrap();
        assert!(!opened);
        assert_eq!(first.id, reopened.id);

        fs::remove_dir(&project).unwrap();
        assert_eq!(linked_root(project.clone()), None);
        fs::write(&project, "file").unwrap();
        assert_eq!(linked_root(project), None);
    }
    #[tokio::test]
    async fn finding_revisions_distinguish_same_paths_in_two_checkouts() {
        let dir = tempfile::tempdir().unwrap();
        let correct = dir.path().join("correct");
        let other = dir.path().join("other");
        for (root, repository) in [(&correct, "a/project"), (&other, "b/project")] {
            fs::create_dir_all(root.join("src")).unwrap();
            fs::write(root.join("src/main.cpp"), b"int main() {}\n").unwrap();
            git_read(root, &["init"]).await.unwrap();
            git_read(
                root,
                &[
                    "remote",
                    "add",
                    "origin",
                    &format!("https://github.com/{repository}.git"),
                ],
            )
            .await
            .unwrap();
            git_read(root, &["add", "--", "src/main.cpp"])
                .await
                .unwrap();
            git_read(
                root,
                &[
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.com",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "-m",
                    "Build",
                ],
            )
            .await
            .unwrap();
        }
        let correct = correct.canonicalize().unwrap();
        let other = other.canonicalize().unwrap();
        let sha =
            String::from_utf8(git_read(&correct, &["rev-parse", "HEAD"]).await.unwrap()).unwrap();
        let sha = sha.trim();
        assert!(
            verify_revision(&correct, "src/main.cpp", "a/project", "github.com", sha)
                .await
                .is_ok()
        );
        assert!(
            verify_revision(&other, "src/main.cpp", "a/project", "github.com", sha)
                .await
                .is_err()
        );
        fs::write(correct.join("src/main.cpp"), b"// modified source\n").unwrap();
        assert!(
            verify_revision(&correct, "src/main.cpp", "a/project", "github.com", sha)
                .await
                .is_err()
        );
    }

    #[test]
    fn pages_wide_directories_and_indexes_past_twenty_thousand_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for n in 0..20_001 {
            fs::File::create(root.join(format!("file-{n:05}.c"))).unwrap();
        }
        let page = directory_page(&root, "", 20_000).unwrap();
        assert_eq!(page.total, 20_001);
        assert_eq!(page.entries.len(), 1);
        assert_eq!(page.entries[0].name, "file-20000.c");
        let index = collect_files(&root).unwrap();
        assert!(!index.partial);
        assert_eq!(index.paths.len(), 20_001);
        assert_eq!(index.paths.last().unwrap(), "file-20000.c");
    }
    #[test]
    fn conflict_copy_cannot_replace_the_original_or_leave_the_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::write(root.join("main.c"), "original").unwrap();
        assert!(save_copy(&root, "main.c", "draft").is_err());
        assert!(save_copy(&root, "../outside.c", "draft").is_err());
        assert!(save_copy(&root, "main.c:stream", "draft").is_err());
        assert_eq!(fs::read_to_string(root.join("main.c")).unwrap(), "original");
        assert_eq!(
            save_copy(&root, "main.c.draft", "draft").unwrap().content,
            "draft"
        );
    }
    #[test]
    fn save_preserves_external_changes_and_updates_revision() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("code.ts");
        fs::write(&path, "original").unwrap();
        let original = read(&path).unwrap();
        let changed = save(&path, "draft", &original.revision).unwrap();
        assert_eq!(changed.content, "draft");
        assert_ne!(changed.revision, original.revision);
        fs::write(&path, "external change").unwrap();
        assert!(save(&path, "stale draft", &changed.revision).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), "external change");
    }
    #[test]
    fn atomic_save_does_not_modify_a_hard_link_target() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("external");
        let alias = dir.path().join("alias");
        fs::write(&original, "original").unwrap();
        fs::hard_link(&original, &alias).unwrap();
        let revision = read(&alias).unwrap().revision;
        save(&alias, "edited", &revision).unwrap();
        assert_eq!(fs::read_to_string(original).unwrap(), "original");
    }
    #[test]
    fn file_pickers_skip_restricted_names() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("src/.git")).unwrap();
        for path in [
            ".GiT",
            ".gitignore",
            ".gitattributes",
            "src/main.c",
            "src/.git/config",
        ] {
            fs::write(root.join(path), "text").unwrap();
        }
        #[cfg(unix)]
        fs::write(root.join("notes:private.txt"), "text").unwrap();

        let root_names: Vec<_> = folder_entries(&root, "")
            .unwrap()
            .into_iter()
            .map(|entry| entry.name)
            .collect();
        assert_eq!(root_names, ["src", ".gitattributes", ".gitignore"]);

        let src_names: Vec<_> = folder_entries(&root, "src")
            .unwrap()
            .into_iter()
            .map(|entry| entry.name)
            .collect();
        assert_eq!(src_names, ["main.c"]);

        assert_eq!(
            collect_files(&root).unwrap().paths,
            [".gitattributes", ".gitignore", "src/main.c"]
        );
    }

    #[test]
    fn rejects_escape_and_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        fs::write(base.join("code.ts"), "hello").unwrap();
        assert!(resolve(&base, "code.ts").is_ok());
        for path in [
            "../secret",
            "/etc/passwd",
            "C:\\Windows",
            ".git/config",
            "code.ts:secret",
        ] {
            assert!(resolve(&base, path).is_err(), "{path}");
        }
    }
    #[test]
    fn stale_workspace_and_binary_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let state = WorkspaceState::default();
        // A folder that is no longer open cannot be read through. It used to go
        // stale by being replaced; now it goes stale by being closed, since
        // opening a second folder no longer discards the first.
        let first = activate(&state, dir.path().into()).unwrap();
        state.0.lock().unwrap().clear();
        assert!(root(&state, &first.id).is_err());
        fs::write(dir.path().join("binary"), b"abc\0def").unwrap();
        assert!(read(&dir.path().join("binary")).is_err());
    }

    #[test]
    fn several_folders_stay_open_together() {
        // A project is often more than one directory, and opening the second
        // used to close the first.
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("engine");
        let b = dir.path().join("tools");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();

        let state = WorkspaceState::default();
        let first = activate(&state, a.clone()).unwrap();
        let second = activate(&state, b).unwrap();
        assert_ne!(first.id, second.id);

        // Both remain reachable by their own id.
        assert!(root(&state, &first.id).is_ok());
        assert!(root(&state, &second.id).is_ok());

        // Opening the same folder again is the same folder, not a second copy.
        assert_eq!(activate(&state, a).unwrap().id, first.id);
        assert_eq!(state.0.lock().unwrap().len(), 2);
    }

    #[test]
    fn closing_one_folder_leaves_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("engine");
        let b = dir.path().join("tools");
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();

        let state = WorkspaceState::default();
        let first = activate(&state, a).unwrap();
        let second = activate(&state, b).unwrap();
        state.0.lock().unwrap().retain(|w| w.id != first.id);

        assert!(root(&state, &first.id).is_err());
        assert!(root(&state, &second.id).is_ok());
    }
}
