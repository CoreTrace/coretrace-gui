use crate::analysis::{adopt_analyser, AnalysisState};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};
use tauri::Manager;
use tokio::{io::AsyncWriteExt, sync::Notify};

const VERSION: &str = "v0.85.0";
const RELEASE: &str = "https://github.com/CoreTrace/coretrace/releases/download";
const RELEASES: &str = "https://api.github.com/repos/CoreTrace/coretrace/releases?per_page=10";

#[derive(Clone, Serialize)]
struct Package {
    version: Cow<'static, str>,
    bytes: u64,
    #[serde(skip)]
    target: &'static str,
    #[serde(skip)]
    suffix: &'static str,
    #[serde(skip)]
    sha256: Cow<'static, str>,
}

fn target() -> Option<(&'static str, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") if supported_linux() => Some(("linux-amd64", "tar.gz")),
        ("macos", "aarch64") if supported_macos() => Some(("macos-arm64", "dmg")),
        ("macos", "x86_64") if supported_macos() => Some(("macos-amd64", "dmg")),
        ("windows", "x86_64") => Some(("windows-amd64", "zip")),
        _ => None,
    }
}

fn package() -> Option<Package> {
    let (target, suffix) = target()?;
    let (bytes, sha256) = match target {
        "linux-amd64" => (
            96_946_015,
            "49885e0e7fe63e65eece1e9709fb89ffa4e02e9c930fd17efe6f98124dbb9c9d",
        ),
        "macos-arm64" => (
            86_175_180,
            "a0da11353af59ac83e1036e650743fb370e7d1ab78c758975600c4df1092b591",
        ),
        _ => return None,
    };
    Some(Package {
        version: VERSION.into(),
        bytes,
        target,
        suffix,
        sha256: sha256.into(),
    })
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<ReleaseAsset>,
}

#[derive(Deserialize)]
struct ReleaseAsset {
    name: String,
    size: u64,
    digest: Option<String>,
}

fn version_number(version: &str) -> Option<(u32, u32, u32)> {
    let mut parts = version.strip_prefix('v')?.split('.');
    let values = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(values)
}

fn compatible_package(
    releases: Vec<Release>,
    target: &'static str,
    suffix: &'static str,
) -> Option<Package> {
    releases
        .into_iter()
        .filter_map(|release| {
            if release.draft || release.prerelease || version_number(&release.tag_name).is_none() {
                return None;
            }
            let name = format!("coretrace-{}-{target}.{suffix}", release.tag_name);
            let asset = release
                .assets
                .into_iter()
                .find(|asset| asset.name == name)?;
            let digest = asset.digest.as_deref()?.strip_prefix("sha256:")?;
            if !(1..=512 * 1024 * 1024).contains(&asset.size)
                || digest.len() != 64
                || !digest.bytes().all(|byte| byte.is_ascii_hexdigit())
            {
                return None;
            }
            Some(Package {
                version: release.tag_name.into(),
                bytes: asset.size,
                target,
                suffix,
                sha256: digest.to_ascii_lowercase().into(),
            })
        })
        .max_by_key(|package| version_number(&package.version))
}

async fn discover_package(
    target: &'static str,
    suffix: &'static str,
) -> Result<Option<Package>, String> {
    let mut response = reqwest::Client::builder()
        .https_only(true)
        .user_agent("CoreTrace-Desktop")
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|error| error.to_string())?
        .get(RELEASES)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| format!("Impossible de vérifier les versions CoreTrace : {error}"))?;
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Impossible de vérifier les versions CoreTrace : {error}"))?
    {
        if body.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err("La liste des versions CoreTrace est trop volumineuse.".into());
        }
        body.extend_from_slice(&chunk);
    }
    let releases = serde_json::from_slice(&body)
        .map_err(|error| format!("Impossible de vérifier les versions CoreTrace : {error}"))?;
    Ok(compatible_package(releases, target, suffix))
}

fn supported_linux() -> bool {
    static SUPPORTED: OnceLock<bool> = OnceLock::new();
    *SUPPORTED.get_or_init(|| {
        let version = std::process::Command::new("/usr/bin/getconf")
            .arg("GNU_LIBC_VERSION")
            .output()
            .ok()
            .and_then(|result| String::from_utf8(result.stdout).ok());
        version
            .and_then(|version| {
                let mut parts = version.strip_prefix("glibc ")?.trim().split('.');
                Some((
                    parts.next()?.parse::<u32>().ok()?,
                    parts.next()?.parse::<u32>().ok()?,
                ))
            })
            .is_some_and(|version| version >= (2, 34))
    })
}

fn prerequisite() -> Option<&'static str> {
    (cfg!(target_os = "linux") && !Path::new("/usr/include/stdio.h").is_file()).then_some(
        "Installez les en-têtes de la bibliothèque C (libc6-dev sur Debian/Ubuntu ou glibc-devel sur Fedora/RHEL), puis vérifiez à nouveau.",
    )
}

fn supported_macos() -> bool {
    static SUPPORTED: OnceLock<bool> = OnceLock::new();
    *SUPPORTED.get_or_init(|| {
        std::process::Command::new("/usr/bin/sw_vers")
            .arg("-productVersion")
            .output()
            .ok()
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .and_then(|version| version.trim().split('.').next()?.parse::<u32>().ok())
            .is_some_and(|major| major >= 14)
    })
}

#[derive(Default)]
struct Transfer {
    started: AtomicBool,
    received: AtomicU64,
    cancelled: AtomicBool,
    wake: Notify,
}

impl Transfer {
    fn check(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::Acquire) {
            Err("Téléchargement annulé.".into())
        } else {
            Ok(())
        }
    }
}

#[derive(Default)]
pub struct Installer {
    active: Mutex<Option<Arc<Transfer>>>,
    candidate: Mutex<Option<Package>>,
    error: Mutex<Option<String>>,
}

struct Installing<'a>(&'a Installer);

impl Drop for Installing<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.0.active.lock() {
            *active = None;
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    available: Option<Package>,
    installed_version: Option<String>,
    path: Option<String>,
    received: Option<u64>,
    prerequisite: Option<&'static str>,
    managed_error: Option<String>,
}

fn data_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("analyser"))
}

fn selected(analysis: &AnalysisState) -> Result<Option<PathBuf>, String> {
    Ok(analysis
        .executable
        .lock()
        .map_err(|e| e.to_string())?
        .clone())
}

fn managed_version<'a>(root: &Path, path: &'a Path) -> Option<&'a str> {
    let version = path
        .strip_prefix(root)
        .ok()?
        .components()
        .next()?
        .as_os_str()
        .to_str()?;
    version_number(version)?;
    Some(version)
}

#[tauri::command]
pub fn analyser_status(
    app: tauri::AppHandle,
    installer: tauri::State<'_, Installer>,
    analysis: tauri::State<'_, AnalysisState>,
) -> Result<Status, String> {
    let root = data_path(&app)?;
    let path = selected(&analysis)?.filter(|path| path.is_file());
    let installed_version = path
        .as_ref()
        .filter(|_| !analysis.custom_analyser.load(Ordering::Acquire))
        .and_then(|path| managed_version(&root, path))
        .map(str::to_owned);
    let received = installer
        .active
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .filter(|transfer| transfer.started.load(Ordering::Acquire))
        .map(|transfer| transfer.received.load(Ordering::Relaxed));
    let available = installer
        .candidate
        .lock()
        .map_err(|error| error.to_string())?
        .clone()
        .or_else(package)
        .filter(|package| {
            version_number(&package.version)
                >= installed_version.as_deref().and_then(version_number)
        });
    let managed_error = installer
        .error
        .lock()
        .map_err(|error| error.to_string())?
        .clone();
    Ok(Status {
        prerequisite: if path.is_none() || installed_version.is_some() {
            available.as_ref().and_then(|_| prerequisite())
        } else {
            None
        },
        installed_version,
        path: path.map(|p| p.display().to_string()),
        received,
        available,
        managed_error,
    })
}

#[tauri::command]
pub fn cancel_analyser_install(installer: tauri::State<'_, Installer>) -> Result<(), String> {
    if let Some(active) = installer.active.lock().map_err(|e| e.to_string())?.as_ref() {
        active.cancelled.store(true, Ordering::Release);
        active.wake.notify_one();
    }
    Ok(())
}

async fn download(package: &Package, path: &Path, transfer: &Transfer) -> Result<(), String> {
    let url = format!(
        "{RELEASE}/{}/coretrace-{}-{}.{}",
        package.version, package.version, package.target, package.suffix
    );
    let mut output = tokio::fs::File::create(path)
        .await
        .map_err(|e| e.to_string())?;
    let mut digest = Sha256::new();
    let mut length = 0;
    let mut response = reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| e.to_string())?
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| format!("Téléchargement CoreTrace impossible : {e}"))?;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Téléchargement CoreTrace impossible : {e}"))?
    {
        length += chunk.len() as u64;
        if length > package.bytes {
            return Err("Taille du téléchargement CoreTrace incorrecte.".into());
        }
        output.write_all(&chunk).await.map_err(|e| e.to_string())?;
        digest.update(&chunk);
        transfer.received.store(length, Ordering::Relaxed);
    }
    if length != package.bytes || format!("{:x}", digest.finalize()) != package.sha256 {
        return Err("Le téléchargement CoreTrace a échoué à la vérification SHA-256.".into());
    }
    output.flush().await.map_err(|e| e.to_string())
}

fn unpack(
    package: &Package,
    archive: &Path,
    pending: &Path,
    transfer: &Transfer,
) -> Result<PathBuf, String> {
    let name = format!("coretrace-{}-{}", package.version, package.target);
    let distribution = pending.join(&name);
    if package.suffix == "tar.gz" {
        let file = std::fs::File::open(archive).map_err(|e| e.to_string())?;
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(file));
        for entry in tar.entries().map_err(|e| e.to_string())? {
            transfer.check()?;
            if !entry
                .and_then(|mut entry| entry.unpack_in(pending))
                .map_err(|e| e.to_string())?
            {
                return Err("Chemin inattendu dans l’archive CoreTrace.".into());
            }
        }
    } else if package.suffix == "zip" {
        let file = std::fs::File::open(archive).map_err(|error| error.to_string())?;
        let mut zip = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
        let mut size = 0u64;
        for i in 0..zip.len() {
            transfer.check()?;
            let mut entry = zip.by_index(i).map_err(|error| error.to_string())?;
            let path = entry
                .enclosed_name()
                .filter(|path| path.starts_with(&name))
                .ok_or("Chemin inattendu dans l’archive CoreTrace.")?;
            size = size.saturating_add(entry.size());
            if entry.is_symlink() || size > 2 * 1024 * 1024 * 1024 {
                return Err("Archive CoreTrace non prise en charge.".into());
            }
            let path = pending.join(path);
            if entry.is_dir() {
                std::fs::create_dir_all(path).map_err(|error| error.to_string())?;
            } else {
                std::fs::create_dir_all(path.parent().ok_or("Chemin d’archive invalide.")?)
                    .map_err(|error| error.to_string())?;
                let mut output = std::fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(path)
                    .map_err(|error| error.to_string())?;
                std::io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
            }
        }
    } else {
        mount_and_copy(archive, pending, &name)?;
    }
    Ok(distribution)
}

fn mount_and_copy(archive: &Path, pending: &Path, name: &str) -> Result<(), String> {
    use std::process::Command;
    let mount = pending.join("image");
    let status = Command::new("/usr/bin/hdiutil")
        .args(["attach", "-readonly", "-nobrowse", "-mountpoint"])
        .arg(&mount)
        .arg(archive)
        .output()
        .map_err(|e| e.to_string())?;
    if !status.status.success() {
        return Err(format!(
            "Impossible d’ouvrir l’image CoreTrace : {}",
            String::from_utf8_lossy(&status.stderr)
        ));
    }
    let copied = Command::new("/bin/cp")
        .args(["-R", "-P"])
        .arg(mount.join(name))
        .arg(pending.join(name))
        .output();
    let detached = Command::new("/usr/bin/hdiutil")
        .arg("detach")
        .arg(&mount)
        .output();
    if !detached.is_ok_and(|output| output.status.success()) {
        return Err("Impossible d’éjecter l’image CoreTrace.".into());
    }
    if !copied.is_ok_and(|output| output.status.success()) {
        return Err("Impossible de copier l’analyseur CoreTrace.".into());
    }
    Ok(())
}

async fn smoke(executable: &Path, version: &str) -> Result<(), String> {
    let mut command = tokio::process::Command::new(executable);
    command.arg("--version").kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let result = tokio::time::timeout(Duration::from_secs(15), command.output()).await;
    if !matches!(result, Ok(Ok(output)) if output.status.success() &&
        String::from_utf8_lossy(&output.stdout).trim() == format!("ctrace {version}"))
    {
        return Err("L’analyseur CoreTrace ne démarre pas sur cette machine. Vérifiez les prérequis de la version ou choisissez un exécutable installé.".into());
    }
    Ok(())
}

async fn install_release(
    root: &Path,
    package: Package,
    transfer: &Arc<Transfer>,
) -> Result<PathBuf, String> {
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let final_dir = root.join(package.version.as_ref());
    let binary = if package.target == "windows-amd64" {
        "bin/ctrace.exe"
    } else {
        "bin/ctrace"
    };
    let executable = final_dir.join(binary);
    if executable.is_file() {
        transfer.received.store(package.bytes, Ordering::Relaxed);
        smoke(&executable, &package.version).await?;
    } else {
        let staged = tempfile::Builder::new()
            .prefix(".install-")
            .tempdir_in(root)
            .map_err(|e| e.to_string())?;
        let archive = staged.path().join(format!("analyser.{}", package.suffix));
        tokio::select! {
            _ = transfer.wake.notified() => transfer.check()?,
            result = download(&package, &archive, transfer) => result?,
        }
        transfer.check()?;
        let current = transfer.clone();
        let release = package.clone();
        let (staged, prepared) = tokio::task::spawn_blocking(move || {
            let prepared = unpack(&release, &archive, staged.path(), &current)?;
            Ok::<_, String>((staged, prepared))
        })
        .await
        .map_err(|e| e.to_string())??;
        smoke(&prepared.join(binary), &package.version).await?;
        transfer.check()?;
        std::fs::rename(&prepared, &final_dir).map_err(|e| e.to_string())?;
        drop(staged);
    }
    Ok(executable)
}

async fn prepare(
    app: &tauri::AppHandle,
    analysis: &AnalysisState,
    installer: &Installer,
    requested: Option<&str>,
) -> Result<Option<String>, String> {
    let root = data_path(app)?;
    let before = selected(analysis)?.filter(|path| path.is_file());
    if let Some(path) = &before {
        if analysis.custom_analyser.load(Ordering::Acquire)
            || managed_version(&root, path).is_none()
        {
            return Ok(None);
        }
    }

    let transfer = Arc::new(Transfer::default());
    {
        let mut active = installer.active.lock().map_err(|error| error.to_string())?;
        if active.is_some() {
            return Err("CoreTrace setup is already in progress.".into());
        }
        *active = Some(transfer.clone());
    }
    let _installing = Installing(installer);
    *installer.error.lock().map_err(|error| error.to_string())? = None;
    let result = async {
        let (target, suffix) = target().ok_or("No compatible managed ctrace package for this system. Choose an installed ctrace in Settings.")?;
        let verified = if requested.is_some() {
            Ok(installer.candidate.lock().map_err(|error| error.to_string())?.clone())
        } else {
            tokio::select! {
                _ = transfer.wake.notified() => return Err("CoreTrace setup cancelled.".into()),
                result = discover_package(target, suffix) => result,
            }
        };
        let discovered = verified.as_ref().ok().and_then(Clone::clone);
        let package = [discovered, package()].into_iter().flatten()
            .filter(|package| requested.is_none_or(|version| version == package.version))
            .max_by_key(|package| version_number(&package.version))
            .ok_or_else(|| verified.as_ref().err().cloned().unwrap_or_else(|| format!(
                "No official ctrace package for {target}. Choose a compatible installed executable in Settings.",
            )))?;
        *installer.candidate.lock().map_err(|error| error.to_string())? = Some(package.clone());

        if before.as_deref().and_then(|path| managed_version(&root, path)).and_then(version_number)
            .is_some_and(|version| Some(version) >= version_number(&package.version)) {
            if let Err(error) = verified {
                return Err(error);
            }
            return Ok(None);
        }
        if let Some(problem) = prerequisite() {
            return Err(problem.into());
        }
        transfer.started.store(true, Ordering::Release);
        let executable = install_release(&root, package, &transfer).await?;
        let _activation = loop {
            transfer.check()?;
            if selected(analysis)?.filter(|path| path.is_file()) != before || analysis.custom_analyser.load(Ordering::Acquire) {
                return Ok(None);
            }
            if let Ok(guard) = analysis.begin() {
                break guard;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        };
        if selected(analysis)?.filter(|path| path.is_file()) != before || analysis.custom_analyser.load(Ordering::Acquire) {
            return Ok(None);
        }
        let display = adopt_analyser(analysis, executable.clone())?;
        crate::settings::remember_analyser(app, executable, true);
        Ok(Some(display))
    }.await;
    if let Err(error) = &result {
        *installer.error.lock().map_err(|error| error.to_string())? = Some(error.clone());
    }
    result
}

#[tauri::command]
pub async fn prepare_analyser(
    app: tauri::AppHandle,
    analysis: tauri::State<'_, AnalysisState>,
    installer: tauri::State<'_, Installer>,
) -> Result<Option<String>, String> {
    prepare(&app, &analysis, &installer, None).await
}

#[tauri::command]
pub async fn install_analyser(
    app: tauri::AppHandle,
    analysis: tauri::State<'_, AnalysisState>,
    installer: tauri::State<'_, Installer>,
    version: String,
) -> Result<String, String> {
    let installed = prepare(&app, &analysis, &installer, Some(&version)).await?;
    installed
        .or_else(|| {
            selected(&analysis)
                .ok()
                .flatten()
                .map(|path| path.display().to_string())
        })
        .ok_or("No managed ctrace is installed.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_selection_uses_highest_compatible_stable_verified_asset() {
        let release = |version: &str, target: &str, prerelease, digest: Option<String>| {
            serde_json::json!({
                "tag_name": version, "draft": false, "prerelease": prerelease,
                "assets": [{"name": format!("coretrace-{version}-{target}.zip"), "size": 20, "digest": digest}],
            })
        };
        let hash = Some(format!("sha256:{}", "a".repeat(64)));
        let metadata = serde_json::json!([
            release("v1.2.0", "linux-amd64", false, hash.clone()),
            release("v1.1.0", "windows-amd64", true, hash.clone()),
            release("v1.1.0", "windows-amd64", false, None),
            release("v1.0.10", "windows-amd64", false, hash.clone()),
            release("v1.0.9", "windows-amd64", false, hash),
        ]);
        let selected = compatible_package(
            serde_json::from_value(metadata).unwrap(),
            "windows-amd64",
            "zip",
        )
        .unwrap();
        assert_eq!(selected.version, "v1.0.10");
    }

    #[tokio::test]
    #[ignore = "downloads the official analyser release for the host platform"]
    async fn official_release_installs_and_produces_sarif() {
        let package = package().expect("managed analyser target");
        assert!(prerequisite().is_none());
        let scratch = tempfile::tempdir().unwrap();
        let transfer = Arc::new(Transfer::default());
        let executable = install_release(scratch.path(), package.clone(), &transfer)
            .await
            .unwrap();
        assert_eq!(transfer.received.load(Ordering::Relaxed), package.bytes);
        let config = scratch
            .path()
            .join(package.version.as_ref())
            .join("config/tool-config.json");
        let input = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../atp/appendices/datasets/DS02_clean.c")
            .canonicalize()
            .unwrap();
        let report = scratch.path().join("result.sarif");
        let result = tokio::process::Command::new(&executable)
            .arg("--config")
            .arg(config)
            .arg("--input")
            .arg(input)
            .args(["--sarif-format", "--report-file"])
            .arg(&report)
            .output()
            .await
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let report: serde_json::Value =
            serde_json::from_slice(&std::fs::read(report).unwrap()).unwrap();
        assert_eq!(report["version"], "2.1.0");
        let offline = Package {
            bytes: 0,
            sha256: "".into(),
            ..package
        };
        assert_eq!(
            install_release(scratch.path(), offline, &transfer)
                .await
                .unwrap(),
            executable
        );
    }

    #[test]
    fn extracts_a_distribution_into_staging_and_respects_cancellation() {
        let temp = tempfile::tempdir().unwrap();
        let package = Package {
            version: VERSION.into(),
            bytes: 0,
            target: "linux-amd64",
            suffix: "tar.gz",
            sha256: "".into(),
        };
        let archive = temp.path().join("package.tar.gz");
        let encoder = flate2::write::GzEncoder::new(
            std::fs::File::create(&archive).unwrap(),
            flate2::Compression::default(),
        );
        let mut tar = tar::Builder::new(encoder);
        let mut header = tar::Header::new_gnu();
        header.set_size(6);
        header.set_mode(0o755);
        header.set_cksum();
        tar.append_data(
            &mut header,
            format!("coretrace-{VERSION}-linux-amd64/bin/ctrace"),
            b"ctrace".as_slice(),
        )
        .unwrap();
        tar.into_inner().unwrap().finish().unwrap();
        let transfer = Transfer::default();
        let installed = unpack(&package, &archive, temp.path(), &transfer).unwrap();
        assert_eq!(
            std::fs::read(installed.join("bin/ctrace")).unwrap(),
            b"ctrace"
        );
        transfer.cancelled.store(true, Ordering::Release);
        assert!(unpack(&package, &archive, temp.path(), &transfer).is_err());
    }
}
