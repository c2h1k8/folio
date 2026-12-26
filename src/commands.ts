import { cloneRepo, openGit, openPatch } from "./components/GitView";
import * as A from "./actions";
import { api } from "./api";
import { isMac, isWindows } from "./platform";
import { useStore } from "./store";
import type { Layout, UserCommand } from "./types";
import * as Shelf from "./shelf";
import { compareFiles } from "./compareFiles";
import { markNews } from "./news";
import { runUserCommand } from "./usercmd";
import { checkForUpdate } from "./updater";
import { redoLast, undoLast } from "./undo";
import * as O from "./organize";
import { resizeTerminal, switchTerminal, terminalHere, toggleTerminal } from "./terminal";
import * as D from "./disktools";
import { previewRules } from "./rules";
import * as P from "./power";
import * as G from "./tabgroups";
import { openCursorMenu, openShellMenu } from "./components/FileList";
import { playPreview, scrollPreview, showHints } from "./focus";

const S = () => useStore.getState();

export interface Command {
  id: string;
  title: string;
  category: string;
  /** Default key bindings. A binding is one or more chords separated by spaces: "mod+shift+t", "g g". */
  keys: string[];
  run: () => void;
}

/** Ctrl on macOS for things that are Ctrl on every platform (Ctrl+Tab). */
const CTRL = isMac ? "ctrl" : "mod";

const layout = (l: Layout) => () => S().setLayout(l);

/**
 * How the plain keys are chosen: the first key is the initial of what it does, and each one holds
 * one kind of thing — c copy, x cut / move, p paste, d delete, m mark, v view, t tab, w window,
 * g go, s sort, y shelf, z zip, u utilities, = compare. The usual Ctrl / ⌘ shortcuts work alongside.
 * The first key of a command is the one shown in menus and hints.
 */
const COMMANDS: Command[] = [
  // 移動
  { id: "down", category: "カーソル", title: "下へ", keys: ["j", "down"], run: () => A.moveCursor(1) },
  { id: "up", category: "カーソル", title: "上へ", keys: ["k", "up"], run: () => A.moveCursor(-1) },
  { id: "extend-down", category: "カーソル", title: "選択を下へ広げる", keys: ["shift+j", "shift+down"], run: () => A.moveCursor(1, true) },
  { id: "extend-up", category: "カーソル", title: "選択を上へ広げる", keys: ["shift+k", "shift+up"], run: () => A.moveCursor(-1, true) },
  { id: "top", category: "カーソル", title: "先頭へ", keys: ["g g", "home"], run: () => A.setCursor(0) },
  { id: "bottom", category: "カーソル", title: "末尾へ", keys: ["shift+g", "end"], run: () => A.setCursor(Number.MAX_SAFE_INTEGER) },
  { id: "halfdown", category: "カーソル", title: "半ページ下へ", keys: [`${CTRL}+d`], run: () => A.movePage(0.5) },
  { id: "halfup", category: "カーソル", title: "半ページ上へ", keys: [`${CTRL}+u`], run: () => A.movePage(-0.5) },
  { id: "pagedown", category: "カーソル", title: "1ページ下へ", keys: ["pagedown"], run: () => A.movePage(1) },
  { id: "pageup", category: "カーソル", title: "1ページ上へ", keys: ["pageup"], run: () => A.movePage(-1) },

  { id: "open", category: "移動", title: "開く", keys: ["l", "right", "enter", "mod+down"], run: () => void A.openEntry() },
  { id: "parent", category: "移動", title: "親フォルダへ", keys: ["h", "left", "backspace", "mod+up", "alt+up"], run: A.goParent },
  { id: "expand", category: "表示", title: "フォルダをその場で開く / 閉じる", keys: ["f"], run: () => A.toggleExpandHere() },
  { id: "collapse-all", category: "表示", title: "その場で開いたフォルダをすべて閉じる", keys: ["shift+f"], run: () => A.collapseAll() },
  { id: "back", category: "移動", title: "戻る", keys: ["shift+h", "mod+[", "alt+left"], run: () => A.historyGo(-1) },
  { id: "forward", category: "移動", title: "進む", keys: ["shift+l", "mod+]", "alt+right"], run: () => A.historyGo(1) },
  { id: "go-home", category: "移動", title: "ホームへ", keys: ["g h", "~"], run: () => void S().navigate(S().activePane, S().home) },
  { id: "go-desktop", category: "移動", title: "デスクトップへ", keys: ["g shift+d"], run: () => A.goPlace("desktop") },
  { id: "go-documents", category: "移動", title: "書類へ", keys: ["g c"], run: () => A.goPlace("documents") },
  { id: "go-downloads", category: "移動", title: "ダウンロードへ", keys: ["g d"], run: () => A.goPlace("downloads") },
  { id: "jump", category: "移動", title: "よく行くフォルダへジャンプ…", keys: ["g j", "mod+e"], run: () => S().set({ paletteOpen: true, paletteMode: "jump" }) },
  { id: "goto", category: "移動", title: "パスを入力して移動…", keys: ["mod+l", "alt+d"], run: () => S().patchTab(A.current().tab.id, { editingPath: true }) },
  { id: "search", category: "移動", title: "PC 全体からファイル / フォルダを検索", keys: ["mod+f", "mod+shift+f"], run: () => S().set({ searchOpen: true }) },
  { id: "filter", category: "移動", title: "絞り込み", keys: ["/"], run: () => S().set({ filterFocus: A.current().tab.id }) },
  { id: "escape", category: "移動", title: "絞り込み / マークを解除", keys: ["escape"], run: A.escape },
  { id: "connect", category: "移動", title: "サーバへ接続…", keys: ["mod+shift+k"], run: () => A.connectDialog() },
  { id: "tree-focus", category: "移動", title: "サイドバーのフォルダのツリーへ / 一覧へ戻る", keys: ["e"], run: A.focusTree },
  { id: "context-menu", category: "その他", title: isWindows ? "Folio メニューを開く" : "右クリックメニューを開く", keys: ["shift+f10", "menu"], run: () => openCursorMenu() },
  // Explorer's menu, with the entries other apps add (the "show more options" of Windows 11).
  ...(isWindows ? [{ id: "shell-menu", category: "その他", title: "標準メニューを開く", keys: ["shift+m", "shift+menu"], run: () => openShellMenu() }] : []),

  { id: "mark", category: "選択", title: "マーク（選択）して次へ", keys: ["space"], run: () => A.toggleMark() },
  { id: "markall", category: "選択", title: "すべてマーク", keys: ["mod+a"], run: A.markAll },
  { id: "invert", category: "選択", title: "マークを反転", keys: ["m i"], run: A.invertMarks },
  { id: "unmark", category: "選択", title: "マークを解除", keys: ["m u"], run: A.clearMarks },
  { id: "mark-pattern", category: "選択", title: "パターンに合う項目をマーク…（*.jpg など）", keys: ["+"], run: () => P.markByPattern(true) },
  { id: "unmark-pattern", category: "選択", title: "パターンに合う項目のマークを外す…", keys: ["-"], run: () => P.markByPattern(false) },
  { id: "mark-same-ext", category: "選択", title: "同じ種類（拡張子）のファイルをマーク", keys: ["m e"], run: P.markSameExt },
  { id: "mark-today", category: "選択", title: "今日変更した項目をマーク", keys: ["m d"], run: P.markToday },
  { id: "mark-files", category: "選択", title: "ファイルだけをマーク（フォルダを除く）", keys: ["m f"], run: P.markFiles },

  { id: "copy", category: "ファイル操作", title: "コピー", keys: ["c c", "mod+c"], run: () => A.copy("copy") },
  { id: "cut", category: "ファイル操作", title: "切り取り", keys: ["x x", "mod+x"], run: () => A.copy("cut") },
  { id: "paste", category: "ファイル操作", title: "貼り付け", keys: ["p", "mod+v"], run: () => void A.paste() },
  // (The ids are from when these were on F5 / F6; saved key settings refer to them.)
  { id: "f5", category: "ファイル操作", title: "反対側のペインへコピー", keys: ["c o"], run: () => void A.transferToOther(false) },
  { id: "f6", category: "ファイル操作", title: "反対側のペインへ移動", keys: ["x o"], run: () => void A.transferToOther(true) },
  { id: "move-rest", category: "ファイル操作", title: "残りも同じフォルダへ移動（提案が出ているとき）", keys: ["x r"], run: () => void A.acceptMove() },
  { id: "shelf-add", category: "置き場", title: "置き場に入れる（ファイルは動きません）", keys: ["y y"], run: Shelf.collect },
  { id: "shelf-add-to", category: "置き場", title: "置き場を選んで入れる…", keys: ["y t"], run: () => Shelf.collectTo() },
  { id: "shelf-open", category: "置き場", title: "置き場を開く", keys: ["y o"], run: () => Shelf.openShelf() },
  { id: "shelf-copy", category: "置き場", title: "置き場の中身をすべてここにコピー", keys: ["y p"], run: () => void Shelf.putHere(false) },
  { id: "shelf-move", category: "置き場", title: "置き場の中身をすべてここへ移動", keys: ["y m"], run: () => void Shelf.putHere(true) },
  { id: "shelf-remove", category: "置き場", title: "選んだ項目を置き場から外す", keys: ["y x"], run: Shelf.removeSelected },
  { id: "shelf-empty", category: "置き場", title: "置き場を空にする（ファイルは消えません）", keys: ["y e"], run: () => Shelf.emptyShelf() },
  { id: "user-commands", category: "その他", title: "自分のコマンドの設定", keys: [], run: () => S().set({ settingsOpen: "commands" }) },
  { id: "file-diff", category: "ペイン", title: "2 つのファイルの中身を比べる（マークした 2 つ、または左右のペイン）", keys: ["= d"], run: () => void compareFiles() },
  { id: "git", category: "その他", title: "Git（変更・履歴・ブランチ・スタッシュ）", keys: ["g s"], run: () => void openGit() },
  { id: "git-patch", category: "その他", title: "選んでいるパッチを Git のリポジトリに適用", keys: ["g a"], run: () => void openPatch() },
  { id: "git-file", category: "その他", title: "選んでいるファイルの Git の履歴", keys: ["g l"], run: () => void openGit("file") },
  { id: "git-blame", category: "その他", title: "選んでいるファイルの行ごとの作者（Git）", keys: ["g b"], run: () => void openGit("blame") },
  { id: "git-repos", category: "その他", title: "Git のリポジトリの一覧（未コミット・未 Push をまとめて見る）", keys: ["g r"], run: () => S().set({ gitRepos: true }) },
  { id: "git-clone", category: "その他", title: "Git のリポジトリをここに複製（クローン）…", keys: ["g shift+c"], run: () => void cloneRepo() },
  { id: "compare", category: "ペイン", title: "反対側のペインと比較（サブフォルダの中まで）", keys: ["= ="], run: () => void O.compare(keyHints([["compare-sync", "反対側へ同期"], ["compare-mark", "それらをマーク"]])) },
  { id: "compare-sync", category: "ペイン", title: "新しいもの・こちらにだけあるものを反対側へ同期", keys: ["= s"], run: () => void O.syncToOther() },
  { id: "compare-mark", category: "ペイン", title: "比較で違うものをマーク", keys: ["= m"], run: () => O.markDifferences() },
  { id: "compare-clear", category: "ペイン", title: "比較の表示を消す", keys: ["= x"], run: () => O.clearCompare() },
  { id: "view-grid", category: "表示", title: "一覧 / サムネイル表示を切り替え", keys: ["v g"], run: () => A.toggleGrid() },
  { id: "view-columns", category: "表示", title: "一覧 / カラム表示を切り替え", keys: ["v c"], run: () => A.toggleColumns() },
  { id: "view-flat", category: "表示", title: "サブフォルダの中のファイルも 1 つの一覧で表示 / 戻す", keys: ["v f"], run: () => A.toggleFlat() },
  { id: "date-heads", category: "表示", title: "日付の見出し（今日・昨日・今週…）を表示 / 隠す", keys: ["v d"], run: () => S().updateSettings((s) => ({ dateHeads: !s.dateHeads })) },
  { id: "head-next", category: "カーソル", title: "次の日付の見出しへ", keys: ["]"], run: () => A.nextHead(1) },
  { id: "head-prev", category: "カーソル", title: "前の日付の見出しへ", keys: ["["], run: () => A.nextHead(-1) },
  { id: "view-list", category: "表示", title: "表示: 一覧", keys: ["v l"], run: () => A.setTabView(A.current().tab.id, "list") },
  { id: "folder-view-forget", category: "表示", title: "このフォルダの並び順・表示の記憶を消す", keys: [], run: A.forgetFolderView },
  { id: "workspace-save", category: "ワークスペース", title: "ワークスペースとして保存…", keys: ["w s"], run: () => O.saveWorkspace() },
  { id: "workspace-open", category: "ワークスペース", title: "ワークスペースを開く…", keys: ["w o"], run: () => S().set({ paletteOpen: true, paletteMode: "all" }) },
  ...[0, 1, 2, 3, 4, 5, 6].map((n) => ({
    id: `tag-${n + 1}`,
    category: "タグ",
    title: `タグ ${n + 1} を付ける / 外す`,
    keys: [`alt+${n + 1}`],
    run: O.toggleTagN(n),
  })),
  { id: "copy-to", category: "ファイル操作", title: "フォルダを選んでコピー…", keys: ["c t"], run: () => A.transferTo(false) },
  { id: "move-to", category: "ファイル操作", title: "フォルダを選んで移動…", keys: ["x t"], run: () => A.transferTo(true) },
  { id: "image-batch", category: "ファイル", title: "画像を変換・縮小…", keys: ["u i"], run: () => A.imageBatch() },
  { id: "pdf-merge", category: "ファイル", title: "PDF を結合（マークした順）…", keys: ["u m"], run: () => A.pdfMerge() },
  { id: "zip-create", category: "ファイル", title: "zip に圧縮", keys: ["z z"], run: () => void A.zipCreate() },
  { id: "zip-lock", category: "ファイル", title: "パスワード付き zip に圧縮…", keys: ["z p"], run: () => A.zipCreateLocked() },
  { id: "zip-extract", category: "ファイル", title: "圧縮ファイル（zip・tar・7z）をここに展開", keys: ["z x"], run: () => void A.zipExtractHere() },
  { id: "terminal-panel", category: "表示", title: "ターミナルを表示 / 隠す", keys: ["mod+j", `${CTRL}+\``], run: () => toggleTerminal() },
  { id: "terminal-switch", category: "表示", title: "ターミナルと一覧を行き来する", keys: ["mod+shift+j"], run: () => switchTerminal() },
  { id: "terminal-taller", category: "表示", title: "ターミナルを高くする", keys: ["mod+shift+up"], run: () => resizeTerminal(60) },
  { id: "terminal-shorter", category: "表示", title: "ターミナルを低くする", keys: ["mod+shift+down"], run: () => resizeTerminal(-60) },
  { id: "preview-down", category: "表示", title: "プレビューを下へスクロール", keys: ["alt+j", "alt+pagedown"], run: () => scrollPreview(0.5) },
  { id: "preview-up", category: "表示", title: "プレビューを上へスクロール", keys: ["alt+k", "alt+pageup"], run: () => scrollPreview(-0.5) },
  { id: "preview-play", category: "表示", title: "プレビューの動画・音声を再生 / 停止", keys: ["v p"], run: () => playPreview() },
  { id: "terminal-cd", category: "表示", title: "ターミナルをこのフォルダへ移動", keys: ["shift+t"], run: () => terminalHere() },
  { id: "undo", category: "ファイル操作", title: "元に戻す", keys: ["mod+z"], run: () => void undoLast() },
  { id: "redo", category: "ファイル操作", title: "やり直す", keys: ["mod+shift+z"], run: () => void redoLast() },
  { id: "batch-rename", category: "ファイル操作", title: "一括リネーム…", keys: ["shift+r", "mod+shift+r"], run: () => A.openBatchRename() },
  { id: "history", category: "ファイル操作", title: "操作の履歴（前に行った操作も元に戻せます）", keys: ["u l"], run: () => S().set({ historyOpen: true }) },
  { id: "origin", category: "ファイル", title: "ファイルの来歴（どこから来たか）", keys: ["u o"], run: A.showOrigin },
  { id: "mark-news", category: "選択", title: "前に見たときから新しい・変わった項目をマーク", keys: ["m n"], run: () => markNews(S().tab()) },
  { id: "hash", category: "ファイル操作", title: "ハッシュ値（SHA-256 / MD5）を計算・照合", keys: ["u h"], run: P.showHashes },
  { id: "attrs", category: "ファイル操作", title: "日時・属性を変更…", keys: ["u a"], run: A.showAttrs },
  { id: "in-use", category: "ファイル操作", title: "使っているアプリを調べる", keys: ["u w"], run: A.showInUse },
  { id: "dir-size", category: "ファイル操作", title: "フォルダのサイズを計算", keys: ["u s"], run: () => void A.computeDirSizes() },
  { id: "usage", category: "容量・整理", title: "容量の内訳（大きい順に棒で表示）", keys: ["u u"], run: () => void D.showUsage() },
  { id: "dupes", category: "容量・整理", title: "重複ファイルを探す（このフォルダ以下）", keys: ["u d"], run: D.findDuplicates },
  { id: "dupes-mark", category: "容量・整理", title: "重複の複製をマーク（各グループの最も古いものを残す）", keys: [], run: D.markDuplicateCopies },
  { id: "photo-organize", category: "容量・整理", title: "写真を撮影日で整理…", keys: ["u p"], run: A.photoOrganize },
  { id: "rules-run", category: "容量・整理", title: "整理ルールを実行…", keys: ["u r"], run: () => void previewRules() },
  { id: "rules-settings", category: "容量・整理", title: "整理ルールの設定", keys: [], run: () => useStore.getState().set({ settingsOpen: "rules" }) },
  { id: "go-trash", category: "容量・整理", title: "ゴミ箱の中を見る", keys: ["g t"], run: D.openTrash },
  { id: "trash-restore", category: "容量・整理", title: "ゴミ箱から元の場所に戻す", keys: ["d r"], run: () => void D.restoreFromTrash() },
  { id: "duplicate", category: "ファイル操作", title: "複製", keys: ["c d", ...(isMac ? ["mod+d"] : [])], run: () => void A.duplicate() },
  { id: "trash", category: "ファイル操作", title: "ゴミ箱に入れる", keys: ["d d", "delete", "mod+backspace"], run: () => void A.trash() },
  { id: "rename", category: "ファイル操作", title: "名前を変更", keys: ["r", "f2"], run: A.startRename },
  { id: "mkdir", category: "ファイル操作", title: "新規フォルダ", keys: ["a", "mod+shift+n"], run: () => void A.newFolder() },
  { id: "mkfile", category: "ファイル操作", title: "新規ファイル", keys: ["shift+a", "mod+alt+n"], run: () => void A.newFile() },
  { id: "copypath", category: "ファイル操作", title: "パスをコピー", keys: ["c p", "mod+shift+c"], run: () => void A.copyPath() },
  { id: "copyname", category: "ファイル操作", title: "名前をコピー", keys: ["c n"], run: () => void A.copyName() },
  { id: "quicklook", category: "ファイル操作", title: isMac ? "クイックルック" : "プレビュー", keys: ["mod+y"], run: A.quickLook },
  // macOS: ⌘Y is the system Quick Look, so Folio's own preview is here (and in the context menu).
  ...(isMac ? [{ id: "preview-modal", category: "ファイル操作", title: "プレビュー（Folio）", keys: [], run: A.togglePreviewModal }] : []),
  { id: "reveal", category: "ファイル操作", title: isMac ? "Finder で表示" : "エクスプローラで表示", keys: ["g e"], run: () => void A.reveal() },
  { id: "terminal", category: "ファイル操作", title: "ターミナルで開く", keys: ["mod+alt+t"], run: () => void A.openTerminal() },
  { id: "favorite", category: "ファイル操作", title: "お気に入りに追加", keys: ["b"], run: () => A.addFavorite() },

  { id: "newtab", category: "タブ", title: "新しいタブ", keys: ["mod+t"], run: () => S().newTab() },
  { id: "closetab", category: "タブ", title: "タブを閉じる", keys: ["mod+w"], run: () => S().closeTab(S().activePane, S().panes[S().activePane].active) },
  { id: "reopen", category: "タブ", title: "閉じたタブを開き直す", keys: ["mod+shift+t"], run: () => S().reopenTab() },
  { id: "nexttab", category: "タブ", title: "次のタブ", keys: ["t l", `${CTRL}+tab`, "mod+shift+]"], run: () => A.nextTab(1) },
  { id: "prevtab", category: "タブ", title: "前のタブ", keys: ["t h", `${CTRL}+shift+tab`, "mod+shift+["], run: () => A.nextTab(-1) },
  { id: "tab-move-right", category: "タブ", title: "タブを右へ移動", keys: ["mod+shift+pagedown"], run: () => A.shiftTab(1) },
  { id: "tab-move-left", category: "タブ", title: "タブを左へ移動", keys: ["mod+shift+pageup"], run: () => A.shiftTab(-1) },
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
    id: `tab${n}`,
    category: "タブ",
    title: n === 9 ? "最後のタブへ" : `${n} 番目のタブへ`,
    keys: [`g ${n}`],
    run: () => G.goToTab(n === 9 ? -1 : n - 1),
  })),
  { id: "opentab", category: "タブ", title: "フォルダを新しいタブで開く", keys: ["t t"], run: A.openInNewTab },
  { id: "pin", category: "タブ", title: "タブをピン留め / 解除", keys: ["t p"], run: A.togglePin },
  { id: "tab-group-new", category: "タブ", title: "タブを新しいグループに入れる", keys: ["t g"], run: () => G.newGroupFromActive() },
  { id: "tab-group-fold", category: "タブ", title: "タブのグループをたたむ / 開く", keys: [], run: () => G.toggleActiveGroup() },
  { id: "tab-group-edit", category: "タブ", title: "タブのグループの名前と色…", keys: ["t n"], run: () => G.editActiveGroup() },
  { id: "tab-to-other", category: "タブ", title: "タブを反対側のペインへ移す", keys: ["t o"], run: () => A.tabToOther() },
  { id: "tab-group-leave", category: "タブ", title: "タブをグループから外す", keys: [], run: () => G.ungroupActive() },
  { id: "closeothers", category: "タブ", title: "ほかのタブを閉じる", keys: [], run: () => S().closeOtherTabs(S().activePane, S().panes[S().activePane].active) },

  { id: "nextpane", category: "ペイン", title: "次のペインへ", keys: ["tab"], run: () => A.nextPane(1) },
  { id: "prevpane", category: "ペイン", title: "前のペインへ", keys: ["shift+tab"], run: () => A.nextPane(-1) },
  ...[1, 2, 3, 4].map((n) => ({ id: `pane${n}`, category: "ペイン", title: `ペイン ${n} へ`, keys: [`mod+${n}`], run: () => S().setActivePane(n - 1) })),
  { id: "other", category: "ペイン", title: "反対側のペインで開く", keys: ["o"], run: A.openInOtherPane },
  { id: "sync", category: "ペイン", title: "反対側のペインで同じフォルダを開く", keys: ["w ="], run: A.syncOther },
  { id: "swap", category: "ペイン", title: "ペインを入れ替え", keys: ["w x", "mod+alt+s"], run: A.swapPanes },
  { id: "layout-cycle", category: "ペイン", title: "レイアウトを切り替え", keys: ["mod+\\"], run: A.cycleLayout },
  { id: "layout-single", category: "ペイン", title: "レイアウト: 1画面", keys: ["w 1"], run: layout("single") },
  { id: "layout-cols", category: "ペイン", title: "レイアウト: 左右2分割", keys: ["w v"], run: layout("cols") },
  { id: "layout-rows", category: "ペイン", title: "レイアウト: 上下2分割", keys: ["w h"], run: layout("rows") },
  { id: "layout-quad", category: "ペイン", title: "レイアウト: 4分割", keys: ["w 4"], run: layout("quad") },

  { id: "hidden", category: "表示", title: "隠しファイルの表示を切り替え", keys: ["."], run: A.toggleHidden },
  { id: "preview", category: "表示", title: "プレビューパネルを切り替え", keys: ["i"], run: A.togglePreview },
  { id: "sidebar", category: "表示", title: "サイドバーを切り替え", keys: ["mod+b"], run: A.toggleSidebar },
  { id: "sort-name", category: "表示", title: "並べ替え: 名前", keys: ["s n"], run: () => A.setSort("name") },
  { id: "sort-mod", category: "表示", title: "並べ替え: 更新日", keys: ["s m"], run: () => A.setSort("modified") },
  { id: "sort-size", category: "表示", title: "並べ替え: サイズ", keys: ["s s"], run: () => A.setSort("size") },
  { id: "sort-taken", category: "表示", title: "並べ替え: 撮影日", keys: ["s t"], run: () => A.setSort("taken") },
  { id: "sort-dims", category: "表示", title: "並べ替え: 画像・動画の大きさ", keys: ["s d"], run: () => A.setSort("dims") },
  { id: "sort-duration", category: "表示", title: "並べ替え: 再生時間", keys: ["s l"], run: () => A.setSort("duration") },
  { id: "sort-ext", category: "表示", title: "並べ替え: 種類", keys: ["s e"], run: () => A.setSort("ext") },
  { id: "refresh", category: "表示", title: "再読み込み", keys: ["f5", "mod+r"], run: () => void S().refresh(A.current().tab.id) },

  { id: "hints", category: "その他", title: "画面のボタンなどをキーで押す（文字のヒント）", keys: [";", "mod+;"], run: () => showHints() },
  { id: "palette", category: "その他", title: "コマンドパレット", keys: ["mod+k", ":", "mod+shift+p"], run: () => S().set({ paletteOpen: true, paletteMode: "all" }) },
  { id: "settings", category: "その他", title: "設定", keys: ["mod+,"], run: () => S().set({ settingsOpen: "general" }) },
  { id: "shortcuts", category: "その他", title: "キーボードショートカット", keys: ["?"], run: () => S().set({ keysOpen: !S().keysOpen }) },
  { id: "check-update", category: "その他", title: "アップデートを確認", keys: [], run: () => void checkForUpdate(true) },
  { id: "github", category: "その他", title: "Folio のウェブサイト", keys: [], run: () => void api.openPath("https://github.com/c2h1k8/folio") },
];

let own: UserCommand[] | null = null;
let all: Command[] = COMMANDS;
let byId = new Map<string, Command>();

export const userCommandId = (c: UserCommand) => `user:${c.id}`;

/** The built-in commands and the user's own (settings → 自分のコマンド). */
export function allCommands(): Command[] {
  const list = S().settings.userCommands;
  if (list !== own) {
    own = list;
    const added = list.filter((c) => c.name.trim() && c.command.trim());
    all = [...COMMANDS, ...added.map((c) => ({ id: userCommandId(c), category: "自分のコマンド", title: c.name, keys: [], run: () => runUserCommand(c) }))];
    byId = new Map(all.map((c) => [c.id, c]));
  }
  return all;
}

export function commandById(id: string): Command | undefined {
  allCommands();
  return byId.get(id);
}

export function runCommand(id: string) {
  commandById(id)?.run();
}

let effective = new Map<string, string[]>();
let effectiveFor: Record<string, string[]> | null = null;
let effectiveOf: Command[] | null = null;

/** Two bindings that can't both work: the same keys, or one is the start of the other. */
const clash = (a: string, b: string) => a === b || a.startsWith(b + " ") || b.startsWith(a + " ");

/**
 * Effective bindings for a command: the user's own, or the defaults. A key the user gave to
 * something wins over a default on another command that it would get in the way of.
 */
export function bindingsOf(id: string): string[] {
  const keymap = S().settings.keymap;
  const commands = allCommands();
  if (keymap !== effectiveFor || commands !== effectiveOf) {
    effectiveFor = keymap;
    effectiveOf = commands;
    const own = commands.flatMap((c) => keymap[c.id] ?? []);
    effective = new Map(commands.map((c) => [c.id, keymap[c.id] ?? c.keys.filter((k) => !own.some((o) => clash(o, k)))]));
  }
  return effective.get(id) ?? [];
}

/* ---------- key notation ---------- */

const NAMED: Record<string, string> = {
  " ": "space", ArrowDown: "down", ArrowUp: "up", ArrowLeft: "left", ArrowRight: "right",
  Enter: "enter", Escape: "escape", Tab: "tab", Backspace: "backspace", Delete: "delete",
  Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown", ContextMenu: "menu",
};

/** "= s で反対側へ同期、= m で…": the keys of commands, for messages. */
const keyHints = (list: [id: string, what: string][]) =>
  list
    .flatMap(([id, what]) => {
      const key = bindingsOf(id)[0];
      return key ? [`${formatBinding(key)} で${what}`] : [];
    })
    .join("、");

/** Turns a key event into a chord such as "mod+shift+t". Returns null for lone modifier keys. */
export function chordOf(e: KeyboardEvent): string | null {
  if (["Shift", "Control", "Alt", "Meta", "CapsLock", "Process", "Dead", "Unidentified"].includes(e.key)) return null;
  let key: string;
  let useShift = e.shiftKey;
  const digit = e.code.match(/^Digit(\d)$/);
  if (NAMED[e.key]) key = NAMED[e.key];
  else if (/^F\d{1,2}$/.test(e.key)) key = e.key.toLowerCase();
  else if (digit && (e.metaKey || e.ctrlKey || e.altKey)) key = digit[1];
  else if (/^[a-zA-Z]$/.test(e.key)) key = e.key.toLowerCase();
  else if (e.altKey && /^Key[A-Z]$/.test(e.code)) key = e.code.slice(3).toLowerCase(); // Option produces symbols on macOS
  else if ((e.metaKey || e.ctrlKey) && e.shiftKey && /^[[\]{}]$/.test(e.key)) {
    // Ctrl+Shift+] arrives as "}": written with the key that is pressed.
    key = e.key === "{" ? "[" : e.key === "}" ? "]" : e.key;
  } else if (e.key.length === 1) {
    key = e.key;
    useShift = false; // the character already says it ("?" not "shift+/")
  } else return null;
  const mods: string[] = [];
  if (isMac ? e.metaKey : e.ctrlKey) mods.push("mod");
  if (isMac && e.ctrlKey) mods.push("ctrl");
  if (!isMac && e.metaKey) mods.push("meta");
  if (e.altKey) mods.push("alt");
  if (useShift) mods.push("shift");
  return [...mods, key].join("+");
}

const MAC_SYMBOLS: Record<string, string> = { mod: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧", meta: "⌘" };
const WIN_NAMES: Record<string, string> = { mod: "Ctrl", ctrl: "Ctrl", alt: "Alt", shift: "Shift", meta: "Win" };
const KEY_LABEL: Record<string, string> = {
  space: "Space", down: "↓", up: "↑", left: "←", right: "→", enter: "Enter", escape: "Esc", tab: "Tab",
  backspace: isMac ? "⌫" : "Backspace", delete: "Delete", home: "Home", end: "End", pageup: "PgUp", pagedown: "PgDn", menu: isMac ? "Menu" : "メニューキー",
};

/** "mod+shift+t" → "⌘⇧T" on macOS, "Ctrl+Shift+T" on Windows. */
export function formatBinding(binding: string): string {
  return binding
    .split(" ")
    .filter(Boolean) // "" (no shortcut set) has no chord to show
    .map((chord) => {
      const parts = chord.split("+").filter(Boolean);
      // "+" alone (mark by pattern) or as the key after modifiers ("mod++").
      const key = chord === "+" || chord.endsWith("++") ? "+" : parts.pop()!;
      const label = KEY_LABEL[key] ?? (key.length === 1 ? key.toUpperCase() : key.toUpperCase());
      const isShiftLetter = parts.length === 1 && parts[0] === "shift" && /^[a-z]$/.test(key);
      if (isShiftLetter) return key.toUpperCase(); // "shift+g" reads better as "G"
      if (!parts.length) return key.length === 1 ? key : label;
      return isMac ? parts.map((m) => MAC_SYMBOLS[m]).join("") + label : [...parts.map((m) => WIN_NAMES[m]), label].join("+");
    })
    .join(" ");
}

