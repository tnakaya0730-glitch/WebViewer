fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "desktop_pick_file",
            "desktop_start_optimize",
            "desktop_cancel_optimize",
            "desktop_release_mount",
        ]),
    ))
    .expect("could not build the Tauri application");
}
