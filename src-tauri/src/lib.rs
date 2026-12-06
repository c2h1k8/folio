mod fs_ops;
mod menu;
mod network;
mod persist;
mod watcher;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Remembers window size and position between launches.
        .plugin(tauri_plugin_window_state::Builder::new().build())
        .manage(watcher::Watchers::default())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_menu(menu::build(app.handle())?)?;
            #[cfg(not(target_os = "macos"))]
            let _ = app;
            Ok(())
        })
        .on_menu_event(|app, event| menu::forward(app, event.id().as_ref()))
        .invoke_handler(tauri::generate_handler![
            fs_ops::list_dir,
            fs_ops::home_dir,
            fs_ops::places,
            fs_ops::open_path,
            fs_ops::reveal_path,
            fs_ops::trash_paths,
            fs_ops::rename_path,
            fs_ops::create_dir,
            fs_ops::create_file,
            fs_ops::copy_paths,
            fs_ops::move_paths,
            fs_ops::open_terminal,
            fs_ops::quick_look,
            fs_ops::read_preview,
            fs_ops::mount_source,
            network::discover_servers,
            network::connect_server,
            persist::load_json,
            persist::save_json,
            persist::config_dir,
            watcher::watch_dir,
            watcher::unwatch_dir,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Folio");
}
