//! Japanese macOS menu bar. Picking an item sends its command id to the UI ("menu" event),
//! which runs the same command as the keyboard shortcut.

use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Runtime};

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let item = |id: &str, label: &str, accel: Option<&str>| MenuItem::with_id(app, id, label, true, accel);
    let sep = || PredefinedMenuItem::separator(app);

    let app_menu = Submenu::with_items(
        app,
        "Folio",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("Folio について"), Some(AboutMetadata::default()))?,
            &item("check-update", "アップデートを確認…", None)?,
            &sep()?,
            &item("settings", "設定…", Some("CmdOrCtrl+,"))?,
            &sep()?,
            &PredefinedMenuItem::services(app, Some("サービス"))?,
            &sep()?,
            &PredefinedMenuItem::hide(app, Some("Folio を隠す"))?,
            &PredefinedMenuItem::hide_others(app, Some("ほかを隠す"))?,
            &PredefinedMenuItem::show_all(app, Some("すべてを表示"))?,
            &sep()?,
            &PredefinedMenuItem::quit(app, Some("Folio を終了"))?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        "ファイル",
        true,
        &[
            &item("newtab", "新規タブ", None)?,
            &item("mkdir", "新規フォルダ", None)?,
            &item("mkfile", "新規ファイル", None)?,
            &sep()?,
            &item("open", "開く", None)?,
            &item("quicklook", "クイックルック", None)?,
            &item("reveal", "Finder で表示", None)?,
            &item("terminal", "ターミナルで開く", None)?,
            &sep()?,
            &item("duplicate", "複製", None)?,
            &item("rename", "名前を変更", None)?,
            &item("favorite", "お気に入りに追加", None)?,
            &item("trash", "ゴミ箱に入れる", None)?,
            &sep()?,
            &item("closetab", "タブを閉じる", None)?,
        ],
    )?;
    // The standard edit items keep copy & paste working in text fields (rename, path, search).
    let edit = Submenu::with_items(
        app,
        "編集",
        true,
        &[
            &PredefinedMenuItem::undo(app, Some("取り消す"))?,
            &PredefinedMenuItem::redo(app, Some("やり直す"))?,
            &sep()?,
            &PredefinedMenuItem::cut(app, Some("切り取り"))?,
            &PredefinedMenuItem::copy(app, Some("コピー"))?,
            &PredefinedMenuItem::paste(app, Some("ペースト"))?,
            &PredefinedMenuItem::select_all(app, Some("すべてを選択"))?,
            &sep()?,
            &item("copypath", "パスをコピー", None)?,
            &item("filter", "絞り込み", None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "表示",
        true,
        &[
            &item("layout-single", "1画面", None)?,
            &item("layout-cols", "左右2分割", None)?,
            &item("layout-rows", "上下2分割", None)?,
            &item("layout-quad", "4分割", None)?,
            &sep()?,
            &item("preview", "プレビューパネル", None)?,
            &item("sidebar", "サイドバー", None)?,
            &item("hidden", "隠しファイルを表示", None)?,
            &sep()?,
            &item("palette", "コマンドパレット", None)?,
            &item("refresh", "再読み込み", None)?,
            &sep()?,
            &PredefinedMenuItem::fullscreen(app, Some("フルスクリーンにする"))?,
        ],
    )?;
    let go = Submenu::with_items(
        app,
        "移動",
        true,
        &[
            &item("back", "戻る", None)?,
            &item("forward", "進む", None)?,
            &item("parent", "親フォルダ", None)?,
            &sep()?,
            &item("go-home", "ホーム", None)?,
            &item("go-desktop", "デスクトップ", None)?,
            &item("go-documents", "書類", None)?,
            &item("go-downloads", "ダウンロード", None)?,
            &sep()?,
            &item("search", "ファイルを検索…", None)?,
            &item("goto", "フォルダへ移動…", None)?,
            &item("connect", "サーバへ接続…", None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "ウインドウ",
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some("しまう"))?,
            &PredefinedMenuItem::maximize(app, Some("拡大/縮小"))?,
            &sep()?,
            &item("newtab", "新規タブ", None)?,
            &item("reopen", "閉じたタブを開き直す", None)?,
        ],
    )?;
    let help = Submenu::with_items(
        app,
        "ヘルプ",
        true,
        &[&item("shortcuts", "キーボードショートカット", None)?, &item("github", "Folio のウェブサイト", None)?],
    )?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &go, &window, &help])
}

pub fn forward<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let _ = app.emit("menu", id.to_string());
}
