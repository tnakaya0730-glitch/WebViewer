#![forbid(unsafe_code)]

mod commands;

use std::sync::Mutex;

use desktop_runtime::{jobs::Jobs, server::Server};
use tauri::{DragDropEvent, Emitter, Manager, RunEvent, WebviewEvent, async_runtime};

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let server = Server::start()?;
            let jobs = Jobs::start(&app.path().app_cache_dir()?, server.mounts())?;
            app.manage(Mutex::new(server));
            app.manage(jobs);
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                let _ = webview.eval("console.info('[WebViewer desktop]', {crossOriginIsolated: self.crossOriginIsolated, webgpu: !!navigator.gpu})");
            }
        })
        .on_webview_event(|webview, event| {
            if webview.label() != "main" { return; }
            if let WebviewEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                let paths = paths.clone();
                let app = webview.app_handle().clone();
                async_runtime::spawn_blocking(move || {
                    let jobs = app.state::<Jobs>();
                    for path in paths {
                        match jobs.register(&path) {
                            Ok(handle) => {
                                if app.emit("desktop:file-dropped", &handle).is_err()
                                    && let Some(id) = handle.mount_id
                                {
                                    jobs.release_mount(&id);
                                }
                            }
                            Err(error) => eprintln!("Could not open dropped asset: {error}"),
                        }
                    }
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::desktop_pick_file,
            commands::desktop_start_optimize,
            commands::desktop_cancel_optimize,
            commands::desktop_release_mount,
        ])
        .build(tauri::generate_context!())
        .expect("could not initialize WebViewer")
        .run(|app, event| {
            if matches!(event, RunEvent::Exit) {
                app.state::<Jobs>().shutdown();
                app.state::<Mutex<Server>>().lock().unwrap().shutdown();
            }
        });
}
