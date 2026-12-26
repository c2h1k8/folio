mod appearance;
mod archive;
mod fileattrs;
mod inuse;
mod localtime;
mod hashing;
mod disktools;
mod eject;
mod photos;
mod clipboard;
mod casing;
mod cloud;
mod shellmenu;
mod default_app;
mod dragout;
mod dropon;
mod fs_ops;
mod git;
mod gitedit;
mod gitlog;
mod gitrepo;
mod grep;
mod icons;
mod jobs;
mod launcher;
mod media;
mod menu;
mod migemo;
mod network;
mod persist;
mod resident;
mod search;
mod sftp;
mod shelf;
mod events;
mod mediainfo;
mod document;
mod tags;
// (macOS keeps tags on the files themselves: only its path keys are used there.)
#[cfg_attr(all(target_os = "macos", not(test)), allow(dead_code))]
mod tagstore;
mod terminal;
mod watcher;
mod winmgmt;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // A second launch (e.g. a folder opened from Explorer) goes to the running Folio.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            default_app::deliver(app, args.into_iter().skip(1).collect());
        }))
        // As a plugin, because those are set up before the windows are made.
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("folio-config")
                .setup(|app, _| {
                    persist::init(app);
                    shelf::init(app);
                    Ok(())
                })
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--background"]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Remembers window size and position between launches.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                // Visibility is decided at start-up (hidden when launched at login).
                .with_state_flags(tauri_plugin_window_state::StateFlags::all() - tauri_plugin_window_state::StateFlags::VISIBLE)
                .with_denylist(&["quick"])
                .build(),
        )
        .manage(watcher::Watchers::default())
        .manage(search::SearchIndex::default())
        .manage(default_app::PendingOpens::default())
        .manage(resident::Hotkey::default())
        .manage(grep::GrepState::default())
        .manage(jobs::Jobs::default())
        .manage(terminal::Terminals::default())
        .manage(clipboard::ClipHistory::default())
        .manage(winmgmt::WinHotkeys::default())
        .manage(migemo::Migemo::default())
        .manage(sftp::Sftp::default())
        .register_asynchronous_uri_scheme_protocol("icon", {
            let cache = icons::IconCache::default();
            move |ctx, request, responder| icons::handle(ctx.app_handle(), cache.clone(), request, responder)
        })
        .setup(|app| {
            resident::build_tray(app.handle())?;
            tauri::Manager::state::<migemo::Migemo>(app).load(app.handle());
            tauri::Manager::state::<clipboard::ClipHistory>(app).start(app.handle().clone());
            // Launched at login: stay in the menu bar / tray until asked for.
            if std::env::args().any(|a| a == "--background") {
                #[cfg(target_os = "macos")]
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            } else {
                resident::show_main_window(app.handle());
            }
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
            appearance::window_material,
            hashing::file_hashes,
            sftp::sftp_login,
            sftp::sftp_rename,
            sftp::sftp_create,
            sftp::sftp_remove,
            sftp::sftp_job,
            sftp::sftp_fetch,
            sftp::sftp_stamp,
            sftp::sftp_open,
            sftp::sftp_preview,
            media::image_batch,
            media::pdf_merge,
            winmgmt::winmgmt_set_hotkeys,
            winmgmt::winmgmt_apply,
            winmgmt::winmgmt_trusted,
            clipboard::clip_history,
            clipboard::clip_set_enabled,
            clipboard::clip_remove,
            clipboard::clip_write_text,
            clipboard::clip_write_files,
            clipboard::clip_read_files,
            clipboard::clip_has_files,
            clipboard::clip_clear_files,
            launcher::launcher_apps,
            launcher::launcher_bookmarks,
            launcher::launcher_system_actions,
            launcher::launcher_system_action,
            launcher::launcher_run,
            launcher::open_url,
            dragout::drag_out,
            dropon::drop_exts,
            dropon::drop_on,
            shellmenu::show_shell_menu,
            archive::zip_extract,
            archive::zip_extract_here,
            archive::zip_open,
            fileattrs::attrs_get,
            fileattrs::attrs_put,
            fileattrs::attrs_change,
            inuse::who_uses,
            inuse::close_user,
            archive::zip_create,
            git::git_status,
            terminal::term_open,
            terminal::term_write,
            terminal::term_resize,
            terminal::term_close,
            cloud::cloud_fetch,
            cloud::cloud_online,
            fs_ops::list_dir,
            fs_ops::home_dir,
            fs_ops::places,
            fs_ops::open_path,
            fs_ops::reveal_path,
            fs_ops::trash_paths,
            fs_ops::rename_path,
            fs_ops::create_dir,
            fs_ops::create_file,
            fs_ops::open_terminal,
            fs_ops::run_in_shell_window,
            fs_ops::quick_look,
            fs_ops::read_preview,
            fs_ops::is_pdf,
            fs_ops::mount_source,
            fs_ops::dirs_of,
            network::discover_servers,
            network::connect_server,
            eject::eject_volume,
            persist::load_json,
            persist::save_json,
            persist::config_dir,
            disktools::trash_restore_items,
            disktools::trash_purge_items,
            photos::photo_dates,
            photos::move_to_paths,
            persist::write_text_file,
            persist::read_text_file,
            search::search_configure,
            search::search_status,
            search::search_query,
            default_app::take_pending_opens,
            resident::show_main,
            resident::hide_main,
            resident::hide_quick,
            resident::open_in_main,
            resident::set_quick_hotkey,
            fs_ops::untrash,
            fs_ops::dir_size,
            fs_ops::disk_space,
            migemo::migemo_status,
            migemo::migemo_query,
            migemo::migemo_install,
            migemo::migemo_install_file,
            migemo::migemo_uninstall,
            tags::set_tag,
            document::read_document,
            git::git_changes,
            gitlog::git_log,
            gitlog::git_commit_info,
            gitlog::git_commit_sides,
            gitlog::git_export,
            gitlog::git_refs,
            gitlog::git_gone,
            gitlog::git_do,
            gitlog::git_patch,
            gitrepo::git_extras,
            gitrepo::git_subtrees,
            gitrepo::git_merged,
            gitrepo::git_more,
            gitrepo::git_overview,
            gitrepo::git_find,
            gitedit::git_lines,
            gitedit::git_settle,
            gitedit::git_messages,
            gitedit::git_blame,
            gitedit::git_between,
            gitedit::git_between_sides,
            gitedit::git_rewrite,
            gitedit::git_folder,
            gitedit::git_init,
            gitedit::git_clone,
            gitlog::git_patch_info,
            git::git_sides,
            git::git_stage,
            git::git_restore,
            git::git_commit,
            git::git_sync,
            mediainfo::media_info,
            mediainfo::media_facts,
            mediainfo::read_text,
            events::origin,
            events::note_created,
            events::own_changes,
            shelf::shelf_list,
            shelf::shelf_add,
            shelf::shelf_remove,
            shelf::shelf_rename,
            shelf::shelf_delete,
            jobs::job_transfer,
            jobs::job_restore,
            jobs::virtual_files::job_paste_virtual,
            jobs::compare::job_compare,
            jobs::compare::job_sync,
            jobs::job_control,
            jobs::job_resolve,
            jobs::rename_batch,
            grep::grep_start,
            grep::grep_cancel,
            grep::open_in_editor,
            default_app::is_default_filer,
            default_app::set_default_filer,
            watcher::watch_dir,
            watcher::unwatch_dir,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Folio")
        .run(|_app, _event| {
            // Clicking the Dock icon while the window is hidden brings it back.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { has_visible_windows: false, .. } = _event {
                resident::show_main_window(_app);
            }
            // macOS: folders / files sent by Finder, "Show in Finder" in other apps, `open -a Folio`.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                let paths = urls.into_iter().filter_map(|u| u.to_file_path().ok()).map(|p| p.to_string_lossy().into_owned()).collect();
                default_app::deliver(_app, paths);
            }
        });
}
