use serde::Serialize;
use std::sync::Mutex;
use tauri::{ipc::Channel, AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Default)]
pub struct DesktopUpdate(Mutex<Option<(Update, Option<Vec<u8>>)>>);

#[tauri::command]
pub async fn check_desktop_update(
    app: AppHandle,
    state: State<'_, DesktopUpdate>,
) -> Result<Option<String>, String> {
    if cfg!(debug_assertions) {
        return Ok(None);
    }
    let Some(update) = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    let version = update.version.clone();
    *state.0.lock().map_err(|e| e.to_string())? = Some((update, None));
    Ok(Some(version))
}

#[derive(Clone, Serialize)]
pub struct Progress {
    received: u64,
    total: Option<u64>,
}

#[tauri::command]
pub async fn download_desktop_update(
    state: State<'_, DesktopUpdate>,
    version: String,
    progress: Channel<Progress>,
) -> Result<(), String> {
    let update = state
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .filter(|(u, _)| u.version == version)
        .map(|(u, _)| u.clone())
        .ok_or("La mise à jour demandée est indisponible.")?;
    let mut received = 0;
    let mut last = std::time::Instant::now();
    let bytes = update
        .download(
            |size, total| {
                received += size as u64;
                if last.elapsed().as_millis() >= 100 || total == Some(received) {
                    let _ = progress.send(Progress { received, total });
                    last = std::time::Instant::now();
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    let mut pending = state.0.lock().map_err(|e| e.to_string())?;
    let (_, staged) = pending
        .as_mut()
        .filter(|(u, _)| u.version == version)
        .ok_or("La mise à jour demandée est indisponible.")?;
    *staged = Some(bytes);
    Ok(())
}

#[tauri::command]
pub async fn install_desktop_update(
    app: AppHandle,
    state: State<'_, DesktopUpdate>,
    version: String,
) -> Result<(), String> {
    {
        let pending = state.0.lock().map_err(|e| e.to_string())?;
        let (update, Some(bytes)) = pending
            .as_ref()
            .filter(|(u, _)| u.version == version)
            .ok_or("Téléchargez la mise à jour avant de redémarrer.")?
        else {
            return Err("Téléchargez la mise à jour avant de redémarrer.".into());
        };
        update.install(bytes).map_err(|e| e.to_string())?;
    }
    app.restart()
}
