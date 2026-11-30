fn main() {
    // generate_context! embeds the built Vite assets into the executable.
    println!("cargo:rerun-if-changed=../workbench-dist");
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "check_sidecar",
            "set_preview",
            "check_pty",
            "desktop_request",
            "desktop_paste_text",
            "set_title_bar_theme",
            "desktop_ui_ready",
            "desktop_ui_drop",
        ]),
    ))
    .expect("build Tauri configuration");
}
