fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&["taskboard_web_session"]),
        ),
    )
    .expect("failed to build Codex Taskboard ACL manifest");
}
