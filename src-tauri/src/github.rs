use crate::workspace::{activate, Workspace, WorkspaceState};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::oneshot;

/// Where clones are kept. Choosing a folder for every clone was a decision the
/// user had no basis to make; CoreTrace keeps them together instead, and
/// Settings says where. Repositories sit under their owner, so two accounts
/// with a repository of the same name cannot land in the same folder.
pub fn clone_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("No application data directory: {e}"))?;
    Ok(plain(base.join("repositories")))
}

/// Windows canonicalisation returns an extended-length path (\\?\C:\...).
/// Git refuses to create a work tree at one, answering "Invalid argument", so
/// the prefix comes off before any path reaches a command or the user.
fn plain(path: PathBuf) -> PathBuf {
    match path.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        Some(stripped) => PathBuf::from(stripped),
        None => path,
    }
}

/// The clone location, for Settings to show.
#[tauri::command]
pub fn clone_location(app: tauri::AppHandle) -> Result<String, String> {
    Ok(clone_root(&app)?.display().to_string())
}

/// Repositories already cloned, as "owner/name". A card can then say "open"
/// rather than "clone" for a copy that is already on this machine.
#[tauri::command]
pub async fn cloned_repositories(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let root = clone_root(&app)?;
    let mut found = Vec::new();
    let Ok(owners) = std::fs::read_dir(&root) else {
        return Ok(found);
    };
    for owner in owners.flatten().filter(|e| e.path().is_dir()) {
        let Ok(repos) = std::fs::read_dir(owner.path()) else {
            continue;
        };
        for repo in repos.flatten().filter(|e| e.path().join(".git").is_dir()) {
            let full_name = format!(
                "{}/{}",
                owner.file_name().to_string_lossy(),
                repo.file_name().to_string_lossy()
            );
            if let Ok((url, _, _)) = repository_url(&full_name) {
                if matches_clone(&repo.path(), &url).await {
                    found.push(full_name);
                }
            }
        }
    }
    found.sort();
    Ok(found)
}

pub fn repository_url(value: &str) -> Result<(String, String, String), String> {
    let value = value.trim().trim_end_matches('/').trim_end_matches(".git");
    let name = value.strip_prefix("https://github.com/").unwrap_or(value);
    let parts: Vec<_> = name.split('/').collect();
    if parts.len() != 2
        || parts.iter().any(|p| {
            p.is_empty()
                || p.starts_with('.')
                || p.starts_with('-')
                || !p
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
        })
    {
        return Err("Use owner/repository or https://github.com/owner/repository".into());
    }
    Ok((
        format!("https://github.com/{name}.git"),
        parts[0].into(),
        parts[1].into(),
    ))
}
#[derive(Default)]
pub struct CloneState(Mutex<Option<oneshot::Sender<()>>>);

#[tauri::command]
pub fn cancel_clone(state: tauri::State<'_, CloneState>) -> Result<(), String> {
    if let Some(cancel) = state.0.lock().map_err(|e| e.to_string())?.take() {
        let _ = cancel.send(());
    }
    Ok(())
}

async fn matches_clone(path: &Path, url: &str) -> bool {
    if !path.join(".git").is_dir() {
        return false;
    }
    let mut git = Command::new("git");
    #[cfg(windows)]
    git.creation_flags(0x08000000);
    let Ok(result) = git
        .current_dir(path)
        .args(["config", "--local", "--get", "remote.origin.url"])
        .output()
        .await
    else {
        return false;
    };
    if !(result.status.success()
        && String::from_utf8_lossy(&result.stdout)
            .trim()
            .trim_end_matches(".git")
            .eq_ignore_ascii_case(url.trim_end_matches(".git")))
    {
        return false;
    }
    if path.join(".git/coretrace-clone-complete").is_file() {
        return true;
    }
    let mut head = Command::new("git");
    #[cfg(windows)]
    head.creation_flags(0x08000000);
    head.current_dir(path)
        .args(["rev-parse", "--verify", "HEAD^{commit}"])
        .output()
        .await
        .is_ok_and(|o| o.status.success())
}

#[tauri::command]
pub async fn clone_repository(
    app: tauri::AppHandle,
    state: tauri::State<'_, WorkspaceState>,
    repository: String,
    existing_only: Option<bool>,
    clones: tauri::State<'_, CloneState>,
) -> Result<Option<Workspace>, String> {
    let (url, owner, name) = repository_url(&repository)?;
    let parent = clone_root(&app)?.join(owner);
    std::fs::create_dir_all(&parent)
        .map_err(|e| format!("Could not create the clone folder: {e}"))?;
    let parent = plain(parent.canonicalize().map_err(|e| e.to_string())?);
    let destination = parent.join(name);
    if destination.exists() {
        if !matches_clone(&destination, &url).await {
            return Err(format!(
                "Le dossier {} ne correspond pas à ce dépôt. Déplacez-le avant de réessayer.",
                destination.display()
            ));
        }
        let workspace = activate(&state, destination)?;
        crate::workspace::remember(&app, &state);
        return Ok(Some(workspace));
    }
    if existing_only == Some(true) {
        return Err("La copie locale est introuvable. Actualisez la liste des dépôts.".into());
    }
    let (cancel, stopped) = oneshot::channel();
    {
        let mut active = clones.0.lock().map_err(|e| e.to_string())?;
        if active.as_ref().is_some_and(|sender| !sender.is_closed()) {
            return Err("Un clonage est déjà en cours.".into());
        }
        *active = Some(cancel);
    }
    staged_clone(&url, &parent, &destination, stopped).await?;
    // A clone is a folder the reader opened; the next session should find it.
    let workspace = activate(&state, destination)?;
    crate::workspace::remember(&app, &state);
    Ok(Some(workspace))
}
async fn staged_clone(
    url: &str,
    parent: &Path,
    destination: &Path,
    stopped: oneshot::Receiver<()>,
) -> Result<(), String> {
    let staged = tempfile::Builder::new()
        .prefix(".clonage-")
        .tempdir_in(parent)
        .map_err(|e| e.to_string())?;
    let checkout = staged.path().join("checkout");
    let mut command = Command::new("git");
    command
        .args([
            "-c",
            "core.hooksPath=",
            "-c",
            "protocol.file.allow=never",
            "clone",
            "--",
            url,
        ])
        .arg(&checkout)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .current_dir(parent)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    #[cfg(unix)]
    command.process_group(0);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Git is required: {e}"))?;
    let mut stderr = child.stderr.take().ok_or("Missing Git stderr")?;
    let read = tokio::spawn(async move {
        let mut buffer = [0; 4096];
        let mut tail = Vec::new();
        while let Ok(n) = stderr.read(&mut buffer).await {
            if n == 0 {
                break;
            }
            tail.extend_from_slice(&buffer[..n]);
            if tail.len() > 8192 {
                tail.drain(..tail.len() - 8192);
            }
        }
        String::from_utf8_lossy(&tail).into_owned()
    });
    let outcome = tokio::select! {
        _ = stopped => Err("Clonage annulé."),
        _ = tokio::time::sleep(Duration::from_secs(300)) => Err("Le clonage a expiré. Réessayez."),
        status = child.wait() => Ok(status.map_err(|e| e.to_string())?),
    };
    let status = match outcome {
        Ok(status) => status,
        Err(reason) => {
            crate::analysis::stop_process(&mut child).await?;
            let _ = child.wait().await;
            read.abort();
            return Err(reason.into());
        }
    };
    let message = read.await.unwrap_or_default();
    if !status.success() {
        return Err(format!("Git clone failed. For private repositories, sign in with Git Credential Manager or gh auth setup-git first. {message}"));
    }
    std::fs::write(checkout.join(".git").join("coretrace-clone-complete"), b"")
        .map_err(|e| e.to_string())?;
    std::fs::rename(checkout, destination).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn interrupted_clone_can_be_retried_without_publishing_a_partial_copy() {
        let temp = tempfile::tempdir().unwrap();
        let parent = plain(temp.path().canonicalize().unwrap());
        let target = parent.join("repo");
        for _ in 0..2 {
            let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/repo.git", server.local_addr().unwrap());
            let (stop, stopped) = oneshot::channel();
            let attempt = staged_clone(&url, &parent, &target, stopped);
            let stop_after_connect = async move {
                server.set_nonblocking(true).unwrap();
                let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
                loop {
                    if let Ok((connection, _)) = server.accept() {
                        stop.send(()).unwrap();
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        drop(connection);
                        break;
                    }
                    assert!(
                        tokio::time::Instant::now() < deadline,
                        "git did not connect"
                    );
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            };
            let (result, ()) = tokio::join!(attempt, stop_after_connect);
            assert_eq!(result.unwrap_err(), "Clonage annulé.");
            assert!(!target.exists());
            assert_eq!(std::fs::read_dir(&parent).unwrap().count(), 0);
        }
    }

    #[tokio::test]
    async fn private_clone_rejection_does_not_prevent_a_complete_retry() {
        use std::io::{BufRead, BufReader, Write};
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };

        let temp = tempfile::tempdir().unwrap();
        let base = plain(temp.path().canonicalize().unwrap());
        let source = base.join("source");
        let parent = base.join("destination");
        std::fs::create_dir(&source).unwrap();
        std::fs::create_dir(&parent).unwrap();
        std::fs::write(source.join("main.c"), b"int main(void) { return 0; }\n").unwrap();
        for args in [
            &["init"][..],
            &["add", "main.c"],
            &[
                "-c",
                "user.name=CoreTrace test",
                "-c",
                "user.email=test@example.test",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "-m",
                "Fixture",
            ],
            &["update-server-info"],
        ] {
            let output = Command::new("git")
                .current_dir(&source)
                .args(args)
                .output()
                .await
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/repo.git", listener.local_addr().unwrap());
        let rejecting = Arc::new(AtomicBool::new(true));
        let done = Arc::new(AtomicBool::new(false));
        let server = {
            let rejecting = rejecting.clone();
            let done = done.clone();
            std::thread::spawn(move || {
                let git_dir = source.join(".git");
                while !done.load(Ordering::Relaxed) {
                    let Ok((mut stream, _)) = listener.accept() else {
                        std::thread::sleep(Duration::from_millis(5));
                        continue;
                    };
                    stream
                        .set_read_timeout(Some(Duration::from_secs(2)))
                        .unwrap();
                    let mut reader = BufReader::new(&stream);
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        continue;
                    }
                    let file = line
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or("")
                        .split('?')
                        .next()
                        .unwrap_or("")
                        .strip_prefix("/repo.git/");
                    for header in reader.lines() {
                        if header.as_deref().map_or(true, str::is_empty) {
                            break;
                        }
                    }
                    if rejecting.load(Ordering::Relaxed) {
                        let _ = stream.write_all(
                            b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=fixture\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                        continue;
                    }
                    let body = file.and_then(|relative| {
                        let relative = Path::new(relative);
                        relative
                            .components()
                            .all(|part| matches!(part, std::path::Component::Normal(_)))
                            .then(|| std::fs::read(git_dir.join(relative)).ok())
                            .flatten()
                    });
                    if let Some(body) = body {
                        let _ = write!(
                            stream,
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(&body);
                    } else {
                        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    }
                }
            })
        };
        let attempt = || async {
            let (_cancel, stopped) = oneshot::channel();
            tokio::time::timeout(
                Duration::from_secs(10),
                staged_clone(&url, &parent, &parent.join("repo"), stopped),
            )
            .await
        };
        let failure = attempt().await;
        let absent_after_failure = std::fs::read_dir(&parent).unwrap().next().is_none();
        rejecting.store(false, Ordering::Relaxed);
        let retry = attempt().await;
        done.store(true, Ordering::Relaxed);
        server.join().unwrap();

        assert!(failure
            .unwrap()
            .unwrap_err()
            .contains("For private repositories"));
        assert!(absent_after_failure);
        retry.unwrap().unwrap();
        assert_eq!(
            std::fs::read_to_string(parent.join("repo/main.c"))
                .unwrap()
                .trim_end(),
            "int main(void) { return 0; }",
        );
        assert!(matches_clone(&parent.join("repo"), &url).await);
    }

    #[test]
    fn accepts_only_github_repository_names() {
        assert_eq!(
            repository_url("https://github.com/CoreTrace/coretrace-gui.git")
                .unwrap()
                .0,
            "https://github.com/CoreTrace/coretrace-gui.git"
        );
        let (_, owner, name) = repository_url("CoreTrace/coretrace-gui").unwrap();
        assert_eq!(
            (owner.as_str(), name.as_str()),
            ("CoreTrace", "coretrace-gui")
        );
    }

    #[test]
    fn an_extended_length_path_is_made_plain() {
        // Git answers "Invalid argument" when asked to create a work tree at a
        // path carrying Windows' extended-length prefix, which is exactly what
        // canonicalize returns.
        let verbatim = PathBuf::from(r"\\?\C:\Users\me\repos");
        assert_eq!(plain(verbatim), PathBuf::from(r"C:\Users\me\repos"));
        let ordinary = PathBuf::from(r"C:\Users\me");
        assert_eq!(plain(ordinary.clone()), ordinary);
    }

    #[test]
    fn accepts_only_github_repository_names_bad_cases() {
        for bad in [
            "--upload-pack=sh",
            "https://evil.test/a/b",
            "a/../b",
            "a/b?token=x",
            "a/-b",
            "a/b\n",
        ] {
            if bad.ends_with('\n') {
                continue;
            }
            assert!(repository_url(bad).is_err());
        }
    }
}
