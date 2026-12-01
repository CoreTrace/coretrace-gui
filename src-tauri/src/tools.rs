use crate::analysis::{active_config, AnalysisState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::Manager;
use tokio::{io::AsyncWriteExt, process::Command, sync::Mutex};

const EXTERNAL: &[&str] = &["cppcheck", "flawfinder", "ikos", "tscancode"];
const PYPI: &str = "https://pypi.org/pypi/flawfinder/json";

#[derive(Default)]
pub struct Toolchain(Mutex<()>);

#[derive(Serialize)]
pub struct ToolStatus {
    name: String,
    found: bool,
    version: Option<String>,
    action: Option<String>,
}

fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("tools/flawfinder"))
}

fn read_config(path: &Path) -> Result<Value, String> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(1024 * 1024 + 1).read_to_end(&mut bytes))
        .map_err(|error| format!("Configuration des outils : {error}"))?;
    if bytes.len() > 1024 * 1024 {
        return Err("La configuration des outils dépasse 1 Mio.".into());
    }
    serde_json::from_slice(&bytes).map_err(|error| format!("Configuration des outils : {error}"))
}

fn required_tools(config: Option<&Value>, recent_ctrace: bool) -> Vec<String> {
    let mut names = Vec::new();
    if config.is_none_or(|config| config["analysis"]["static"].as_bool() == Some(true)) {
        names.extend(EXTERNAL.iter().copied().chain(["ctrace_stack_analyzer"]));
        if recent_ctrace {
            names.push("coretrace-concurrency-analyzer");
        }
    }
    if config.is_some_and(|config| config["analysis"]["dynamic"].as_bool() == Some(true)) {
        names.push("coretrace-runtime-analyzer");
    }
    if let Some(selected) = config.and_then(|config| config["analysis"]["invoke"].as_array()) {
        for name in selected.iter().filter_map(Value::as_str) {
            if !names.contains(&name) {
                names.push(name);
            }
        }
    }
    names.into_iter().map(str::to_owned).collect()
}

fn recovery(name: &str) -> &'static str {
    match (name, std::env::consts::OS) {
        ("cppcheck", "windows") =>
            "Installez le paquet x64 officiel de Cppcheck, puis ajoutez cppcheck.exe au PATH.",
        ("cppcheck", "macos") =>
            "Installez Cppcheck avec votre gestionnaire de paquets, puis vérifiez son accès dans le PATH.",
        ("cppcheck", _) =>
            "Installez le paquet cppcheck de votre distribution, puis revérifiez les outils.",
        ("tscancode", _) =>
            "Indiquez le chemin de TscanCode dans tools.tscancode.path ou ajoutez son binaire compatible au PATH.",
        ("ikos", _) =>
            "Installez IKOS avec sa version compatible de LLVM, puis indiquez tools.ikos.path ou ajoutez le binaire au PATH.",
        ("flawfinder", _) =>
            "Installez Python 3 avec venv et pip, puis relancez la préparation. Vous pouvez aussi configurer tools.flawfinder.path.",
        ("ctrace_stack_analyzer", _) =>
            "Préparez ctrace ou choisissez un exécutable CoreTrace compatible.",
        ("coretrace-concurrency-analyzer", _) =>
            "Choisissez une version de ctrace incluant l’analyseur de concurrence.",
        ("coretrace-python-analyzer", _) =>
            "L’analyse locale de Desktop prend actuellement en charge les fichiers C et C++.",
        ("coretrace-runtime-analyzer", _) =>
            "Choisissez une distribution CoreTrace incluant son analyseur d’exécution.",
        _ => "Vérifiez que la version de ctrace prend en charge cet outil et configurez son exécutable.",
    }
}

async fn run_command(
    program: &OsStr,
    args: &[&OsStr],
    timeout: Duration,
) -> Result<String, String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .kill_on_drop(true)
        .env_remove("PYTHONHOME")
        .env_remove("PYTHONPATH");
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let output = tokio::time::timeout(timeout, command.output())
        .await
        .map_err(|_| "L’outil n’a pas répondu.".to_string())?
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr)
            .chars()
            .take(400)
            .collect());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

async fn version(program: &OsStr) -> Option<String> {
    let output = run_command(program, &[OsStr::new("--version")], Duration::from_secs(5))
        .await
        .ok()?;
    Some(
        output
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(100)
            .collect(),
    )
    .filter(|value: &String| !value.is_empty())
}

fn configured_program(path: &Path) -> bool {
    let name = path.as_os_str();
    let executable = |path: &Path| {
        let is_executable = |file: &Path| {
            let Ok(info) = file.metadata() else {
                return false;
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                info.is_file() && info.permissions().mode() & 0o111 != 0
            }
            #[cfg(not(unix))]
            info.is_file()
        };
        is_executable(path)
            || (cfg!(windows)
                && path.extension().is_none()
                && is_executable(&path.with_extension("exe")))
    };
    if path.is_absolute() || path.components().count() > 1 {
        return executable(path);
    }
    std::env::var_os("PATH").is_some_and(|paths| {
        std::env::split_paths(&paths).any(|folder| executable(&folder.join(name)))
    })
}

#[derive(Clone, Deserialize, Serialize)]
struct Managed {
    version: String,
    directory: String,
}

fn valid_version(version: &str) -> Option<(u32, u32, u32)> {
    let mut parts = version.split('.');
    let numbers = (
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    );
    parts.next().is_none().then_some(numbers)
}

fn private_bin(directory: &Path) -> PathBuf {
    directory.join(if cfg!(windows) { "Scripts" } else { "bin" })
}

fn private_launcher(directory: &Path) -> PathBuf {
    directory.join("launcher").join(launcher_name())
}

fn launcher_name() -> &'static str {
    if cfg!(windows) {
        "flawfinder.exe"
    } else {
        "flawfinder"
    }
}

fn installed(root: &Path) -> Option<Managed> {
    let state: Managed =
        serde_json::from_slice(&std::fs::read(root.join("current.json")).ok()?).ok()?;
    valid_version(&state.version)?;
    let name = state.directory.strip_prefix("runtime-")?;
    if name.is_empty() || !name.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return None;
    }
    private_launcher(&root.join(&state.directory))
        .is_file()
        .then_some(state)
}

pub async fn managed_bin(app: &tauri::AppHandle) -> Option<PathBuf> {
    let root = data_dir(app).ok()?;
    let runtime = root.join(installed(&root)?.directory);
    version(private_launcher(&runtime).as_os_str()).await?;
    Some(runtime.join("launcher"))
}

#[derive(Deserialize)]
struct Index {
    info: Metadata,
    urls: Vec<Wheel>,
}

#[derive(Deserialize)]
struct Metadata {
    version: String,
}

#[derive(Deserialize)]
struct Wheel {
    filename: String,
    url: String,
    size: u64,
    digests: Hashes,
    yanked: bool,
}

#[derive(Deserialize)]
struct Hashes {
    sha256: String,
}

fn select_wheel(index: Index) -> Result<(String, Wheel), String> {
    let version = index.info.version;
    if valid_version(&version).is_none() {
        return Err("Version flawfinder non prise en charge.".into());
    }
    for wheel in index.urls {
        let valid_name = ["py2.py3", "py3"]
            .iter()
            .any(|tag| wheel.filename == format!("flawfinder-{version}-{tag}-none-any.whl"));
        let valid_url = url::Url::parse(&wheel.url).is_ok_and(|url| {
            url.scheme() == "https"
                && url.host_str() == Some("files.pythonhosted.org")
                && url.username().is_empty()
                && url.password().is_none()
                && url.path_segments().and_then(Iterator::last) == Some(&wheel.filename)
        });
        if valid_name
            && valid_url
            && !wheel.yanked
            && (1..=5 * 1024 * 1024).contains(&wheel.size)
            && wheel.digests.sha256.len() == 64
            && wheel
                .digests
                .sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Ok((version, wheel));
        }
    }
    Err("Aucun paquet Python portable vérifié pour flawfinder.".into())
}

async fn wheel_metadata(
    client: &reqwest::Client,
    index_url: &str,
) -> Result<(String, Wheel), String> {
    let mut response = client
        .get(index_url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err("La liste des paquets flawfinder est trop volumineuse.".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    select_wheel(serde_json::from_slice(&bytes).map_err(|error| error.to_string())?)
}

async fn download_wheel(
    client: &reqwest::Client,
    wheel: &Wheel,
    output: &Path,
) -> Result<(), String> {
    let mut response = client
        .get(&wheel.url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| error.to_string())?;
    let mut file = tokio::fs::File::create(output)
        .await
        .map_err(|error| error.to_string())?;
    let mut length = 0u64;
    let mut hash = Sha256::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        length += chunk.len() as u64;
        if length > wheel.size {
            return Err("Taille du paquet flawfinder incorrecte.".into());
        }
        hash.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|error| error.to_string())?;
    }
    if length != wheel.size
        || !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(&wheel.digests.sha256)
    {
        return Err("Le paquet flawfinder a échoué à la vérification SHA-256.".into());
    }
    file.flush().await.map_err(|error| error.to_string())
}

async fn provision(
    root: &Path,
    client: &reqwest::Client,
    release: &str,
    wheel: &Wheel,
) -> Result<String, String> {
    let python = OsStr::new(if cfg!(windows) { "python" } else { "python3" });
    let configured = version(python)
        .await
        .filter(|version| version.starts_with("Python 3."));
    if configured.is_none() {
        return Err("Python 3 est introuvable.".into());
    }
    std::fs::create_dir_all(root).map_err(|error| error.to_string())?;
    let staging = tempfile::Builder::new()
        .prefix("runtime-")
        .tempdir_in(root)
        .map_err(|error| error.to_string())?;
    let runtime = staging.path();
    let archive = runtime.join(&wheel.filename);
    download_wheel(client, wheel, &archive).await?;
    let arg = |value| OsStr::new(value);
    run_command(
        python,
        &[arg("-m"), arg("venv"), runtime.as_os_str()],
        Duration::from_secs(90),
    )
    .await?;
    let isolated = private_bin(runtime).join(if cfg!(windows) {
        "python.exe"
    } else {
        "python3"
    });
    run_command(
        isolated.as_os_str(),
        &[
            arg("-m"),
            arg("pip"),
            arg("--isolated"),
            arg("install"),
            arg("--no-index"),
            arg("--no-deps"),
            archive.as_os_str(),
        ],
        Duration::from_secs(90),
    )
    .await?;
    let launcher = private_launcher(runtime);
    std::fs::create_dir(runtime.join("launcher")).map_err(|error| error.to_string())?;
    std::fs::copy(private_bin(runtime).join(launcher_name()), &launcher)
        .map_err(|error| error.to_string())?;
    let actual = version(launcher.as_os_str())
        .await
        .ok_or("Le programme flawfinder installé ne démarre pas.")?;
    if !actual.split_whitespace().any(|part| part == release) {
        return Err("La version flawfinder installée ne correspond pas au paquet demandé.".into());
    }
    let _ = std::fs::remove_file(archive);
    let record = Managed {
        version: release.into(),
        directory: runtime
            .file_name()
            .and_then(OsStr::to_str)
            .ok_or("Chemin flawfinder invalide.")?
            .into(),
    };
    let mut manifest = tempfile::NamedTempFile::new_in(root).map_err(|error| error.to_string())?;
    serde_json::to_writer(&mut manifest, &record).map_err(|error| error.to_string())?;
    manifest
        .as_file_mut()
        .flush()
        .map_err(|error| error.to_string())?;
    manifest
        .persist(root.join("current.json"))
        .map_err(|error| error.to_string())?;
    // Venv launchers embed their absolute path, so keep the verified generation in place.
    let _ = staging.keep();
    Ok(actual)
}

async fn prepare_flawfinder(root: &Path) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|error| error.to_string())?;
    prepare_flawfinder_from(root, &client, PYPI).await
}

async fn prepare_flawfinder_from(
    root: &Path,
    client: &reqwest::Client,
    index_url: &str,
) -> Result<String, String> {
    let working = if let Some(current) = installed(root) {
        version(private_launcher(&root.join(current.directory)).as_os_str())
            .await
            .map(|actual| (current.version, actual))
    } else {
        None
    };
    let updated = async {
        let (release, wheel) = wheel_metadata(client, index_url).await?;
        if let Some((current, actual)) = &working {
            if valid_version(current) >= valid_version(&release) {
                return Ok(actual.clone());
            }
        }
        provision(root, client, &release, &wheel).await
    }
    .await;
    updated.or_else(|error| working.map(|(_, actual)| actual).ok_or(error))
}

#[tauri::command]
pub async fn probe_tools(
    app: tauri::AppHandle,
    analysis: tauri::State<'_, AnalysisState>,
    toolchain: tauri::State<'_, Toolchain>,
) -> Result<Vec<ToolStatus>, String> {
    let (executable, path) = active_config(&analysis)?;
    let config = path.as_deref().map(read_config).transpose()?;
    let root = data_dir(&app)?;
    let _provisioning = toolchain.0.lock().await;
    let ctrace_version = match &executable {
        Some(path) => version(path.as_os_str()).await,
        None => None,
    };
    let recent_ctrace = ctrace_version
        .as_deref()
        .and_then(|reported| reported.strip_prefix("ctrace v"))
        .and_then(|reported| valid_version(reported.split('-').next()?))
        .is_some_and(|version| version >= (0, 85, 0));
    let mut result = Vec::new();
    for name in required_tools(config.as_ref(), recent_ctrace) {
        let configured = config
            .as_ref()
            .and_then(|config| config["tools"][&name]["path"].as_str())
            .filter(|value| !value.is_empty());
        let command = configured
            .map(|value| {
                let tool = PathBuf::from(value);
                if !tool.is_absolute() && tool.components().count() > 1 {
                    return path
                        .as_deref()
                        .and_then(Path::parent)
                        .unwrap_or(Path::new("."))
                        .join(tool);
                }
                tool
            })
            .unwrap_or_else(|| PathBuf::from(&name));
        let mut detail = None;
        let tool_version = if name == "ctrace_stack_analyzer" {
            executable
                .as_ref()
                .filter(|path| path.is_file())
                .map(|_| "Inclus avec ctrace".into())
        } else if name == "coretrace-concurrency-analyzer" {
            recent_ctrace.then(|| "Inclus avec ctrace".into())
        } else if let Some(_path) = configured {
            // Merely opening a project configuration must not run a program
            // named by that configuration. ctrace invokes it during analysis.
            configured_program(&command).then(|| "Chemin configuré".into())
        } else if name == "coretrace-runtime-analyzer" {
            executable
                .as_deref()
                .and_then(Path::parent)
                .and_then(Path::parent)
                .filter(|root| {
                    root.join("libexec/coretrace/coretrace-runtime-analyzer/bin")
                        .join(if cfg!(windows) {
                            "runtime-analyzer.exe"
                        } else {
                            "runtime-analyzer"
                        })
                        .is_file()
                })
                .map(|_| "Inclus dans la distribution".into())
        } else if name == "coretrace-python-analyzer" {
            None
        } else if name == "flawfinder" && executable.is_some() {
            let existing = if installed(&root).is_none() {
                version(command.as_os_str()).await.filter(|reported| {
                    reported
                        .split_whitespace()
                        .find_map(valid_version)
                        .is_some_and(|version| version >= (2, 0, 0))
                })
            } else {
                None
            };
            let prepared = match existing {
                Some(version) => Ok(version),
                None => prepare_flawfinder(&root).await,
            };
            match prepared {
                Ok(version) => Some(version),
                Err(error) => {
                    detail = Some(error);
                    None
                }
            }
        } else {
            version(command.as_os_str()).await
        };
        let action = tool_version.is_none().then(|| match detail {
            Some(error) => format!("{error} {}", recovery(&name)),
            None => recovery(&name).into(),
        });
        result.push(ToolStatus {
            name,
            found: tool_version.is_some(),
            version: tool_version,
            action,
        });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_selection_requires_only_the_stack_analyser() {
        let config = serde_json::json!({
            "analysis": {"static":false, "invoke":["ctrace_stack_analyzer"]},
            "tools": {"flawfinder":{"path":"flawfinder"}}
        });
        assert_eq!(
            required_tools(Some(&config), true),
            ["ctrace_stack_analyzer"]
        );
        assert!(required_tools(None, false).contains(&"flawfinder".to_string()));
        let both =
            serde_json::json!({"analysis":{"static":true,"dynamic":true,"invoke":["cppcheck"]}});
        let tools = required_tools(Some(&both), true);
        assert_eq!(tools.iter().filter(|name| *name == "cppcheck").count(), 1);
        assert!(tools.contains(&"coretrace-runtime-analyzer".to_string()));
        assert!(tools.contains(&"coretrace-concurrency-analyzer".to_string()));
    }

    #[tokio::test]
    #[ignore = "downloads the official flawfinder wheel into a temporary Python environment"]
    async fn wheel_provisioning_runs_then_retains_the_generation_on_offline_and_bad_download() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        assert!(installed(root).is_none());
        let version = prepare_flawfinder(root).await.unwrap();
        let first = installed(root).unwrap();
        assert!(version.contains(&first.version));
        let executable = private_launcher(&root.join(&first.directory));
        let source = root.join("smoke.c");
        std::fs::write(&source, "int main(void) { return 0; }\n").unwrap();
        let report = run_command(
            executable.as_os_str(),
            &[OsStr::new("--sarif"), source.as_os_str()],
            Duration::from_secs(10),
        )
        .await
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&report).unwrap()["version"],
            "2.1.0"
        );

        let client = reqwest::Client::builder()
            .https_only(true)
            .timeout(Duration::from_secs(12))
            .build()
            .unwrap();
        assert_eq!(
            prepare_flawfinder_from(root, &client, "http://127.0.0.1:1")
                .await
                .unwrap(),
            version
        );
        let (release, mut wheel) = wheel_metadata(&client, PYPI).await.unwrap();
        let correct = std::mem::replace(&mut wheel.digests.sha256, "0".repeat(64));
        assert!(provision(root, &client, &release, &wheel)
            .await
            .unwrap_err()
            .contains("SHA-256"));
        assert_eq!(installed(root).unwrap().directory, first.directory);
        wheel.digests.sha256 = correct;
        provision(root, &client, &release, &wheel).await.unwrap();
        assert_ne!(installed(root).unwrap().directory, first.directory);
        assert!(executable.is_file());
    }
}
