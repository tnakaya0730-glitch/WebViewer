use desktop_runtime::jobs::{
    DesktopAssetHandle, DesktopJobStarted, DesktopOptimizeProgress, Jobs, OptimizeMode,
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, async_runtime, ipc::Channel};
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
pub async fn desktop_pick_file(
    window: WebviewWindow,
) -> Result<Option<DesktopAssetHandle>, String> {
    let session = window.state::<Jobs>().session();
    async_runtime::spawn_blocking(move || {
        let selected = window
            .dialog()
            .file()
            .set_parent(&window)
            .add_filter(
                "WebViewer assets",
                &["glb", "ply", "las", "laz", "sog", "json"],
            )
            .blocking_pick_file();
        selected
            .map(|selected| {
                let path = selected.into_path().map_err(|_| "Invalid file selection")?;
                window.state::<Jobs>().register_for_session(&path, session)
            })
            .transpose()
    })
    .await
    .map_err(|_| "Could not open the local asset dialog")?
}

#[tauri::command]
pub fn desktop_start_optimize(
    app: AppHandle,
    jobs: State<'_, Jobs>,
    source_id: String,
    mode: Option<OptimizeMode>,
    replace_layer_id: Option<String>,
    on_progress: Channel<DesktopOptimizeProgress>,
) -> Result<DesktopJobStarted, String> {
    let session = jobs.session();
    let progress_app = app.clone();
    let (started, complete) =
        jobs.enqueue(&source_id, mode, replace_layer_id, move |progress| {
            if progress_app.state::<Jobs>().session() == session {
                let _ = on_progress.send(progress);
            }
        })?;
    async_runtime::spawn_blocking(move || {
        let jobs = app.state::<Jobs>();
        if let Ok(event) = complete.recv()
            && (jobs.session() != session || app.emit("desktop:optimize-complete", &event).is_err())
            && let Some(id) = event.mount.and_then(|mount| mount.mount_id)
        {
            jobs.release_mount(&id);
        }
    });
    Ok(started)
}

#[tauri::command]
pub fn desktop_cancel_optimize(jobs: State<'_, Jobs>, job_id: String) {
    jobs.cancel(&job_id);
}

#[tauri::command]
pub fn desktop_release_mount(jobs: State<'_, Jobs>, mount_id: String) {
    jobs.release_mount(&mount_id);
}
