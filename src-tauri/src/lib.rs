mod default_app;
mod fs_ops;
mod menu;
mod network;
mod persist;
mod search;
mod watcher;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // A second launch (e.g. a folder opened from Explorer) goes to the running Folio.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            default_app::deliver(app, args.into_iter().skip(1).collect());
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Remembers window size and position between launches.
        .plugin(tauri_plugin_window_state::Builder::new().build())
        .manage(watcher::Watchers::default())
        .manage(search::SearchIndex::default())
        .manage(default_app::PendingOpens::default())
        .setup(|app| {
            // Folders / files given on the command line.
            default_app::deliver(app.handle(), std::env::args().skip(1).collect());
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
            fs_ops::dirs_of,
            network::discover_servers,
            network::connect_server,
            persist::load_json,
            persist::save_json,
            persist::config_dir,
            search::search_configure,
            search::search_status,
            search::search_query,
            default_app::take_pending_opens,
            default_app::is_default_filer,
            default_app::set_default_filer,
            watcher::watch_dir,
            watcher::unwatch_dir,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Folio")
        .run(|_app, _event| {
            // macOS: folders / files sent by Finder, "Show in Finder" in other apps, `open -a Folio`.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                let paths = urls.into_iter().filter_map(|u| u.to_file_path().ok()).map(|p| p.to_string_lossy().into_owned()).collect();
                default_app::deliver(_app, paths);
            }
        });
}
