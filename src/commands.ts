import * as A from "./actions";
import { api } from "./api";
import { isMac } from "./platform";
import { useStore } from "./store";
import type { Layout } from "./types";
import { checkForUpdate } from "./updater";
import { undoLast } from "./undo";
import * as O from "./organize";
import { terminalHere, toggleTerminal } from "./terminal";
import * as D from "./disktools";
import { previewRules } from "./rules";
import * as P from "./power";
import * as G from "./tabgroups";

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

export const COMMANDS: Command[] = [
  // 移動
  { id: "down", category: "カーソル", title: "下へ", keys: ["j", "down"], run: () => A.moveCursor(1) },
  { id: "up", category: "カーソル", title: "上へ", keys: ["k", "up"], run: () => A.moveCursor(-1) },
  { id: "extend-down", category: "カーソル", title: "選択を下へ広げる", keys: ["shift+j", "shift+down"], run: () => A.moveCursor(1, true) },
  { id: "extend-up", category: "カーソル", title: "選択を上へ広げる", keys: ["shift+k", "shift+up"], run: () => A.moveCursor(-1, true) },
  { id: "top", category: "カーソル", title: "先頭へ", keys: ["g g", "home"], run: () => A.setCursor(0) },
  { id: "bottom", category: "カーソル", title: "末尾へ", keys: ["shift+g", "end"], run: () => A.setCursor(Number.MAX_SAFE_INTEGER) },
  { id: "pagedown", category: "カーソル", title: "1ページ下へ", keys: ["pagedown", ...(isMac ? ["ctrl+d"] : [])], run: () => A.moveCursor(15) },
  { id: "pageup", category: "カーソル", title: "1ページ上へ", keys: ["pageup", ...(isMac ? ["ctrl+u"] : [])], run: () => A.moveCursor(-15) },

  { id: "open", category: "移動", title: "開く", keys: ["l", "right", "enter", "mod+down"], run: () => void A.openEntry() },
  { id: "parent", category: "移動", title: "親フォルダへ", keys: ["h", "left", "backspace", "mod+up"], run: A.goParent },
  { id: "expand", category: "表示", title: "フォルダをその場で開く / 閉じる", keys: ["z a"], run: () => A.toggleExpandHere() },
  { id: "collapse-all", category: "表示", title: "その場で開いたフォルダをすべて閉じる", keys: ["z m"], run: () => A.collapseAll() },
  { id: "back", category: "移動", title: "戻る", keys: ["shift+h", "mod+[", "alt+left"], run: () => A.historyGo(-1) },
  { id: "forward", category: "移動", title: "進む", keys: ["shift+l", "mod+]", "alt+right"], run: () => A.historyGo(1) },
  { id: "go-home", category: "移動", title: "ホームへ", keys: ["g h", "~"], run: () => void S().navigate(S().activePane, S().home) },
  { id: "go-desktop", category: "移動", title: "デスクトップへ", keys: ["g shift+d"], run: () => A.goPlace("desktop") },
  { id: "go-documents", category: "移動", title: "書類へ", keys: ["g c"], run: () => A.goPlace("documents") },
  { id: "go-downloads", category: "移動", title: "ダウンロードへ", keys: ["g d"], run: () => A.goPlace("downloads") },
  { id: "jump", category: "移動", title: "よく行くフォルダへジャンプ…", keys: ["g j", "mod+e"], run: () => S().set({ paletteOpen: true, paletteMode: "jump" }) },
  { id: "goto", category: "移動", title: "パスを入力して移動…", keys: ["mod+l"], run: () => S().patchTab(A.current().tab.id, { editingPath: true }) },
  { id: "search", category: "移動", title: "PC 全体からファイル / フォルダを検索", keys: ["mod+f", "mod+shift+f"], run: () => S().set({ searchOpen: true }) },
  { id: "filter", category: "移動", title: "絞り込み", keys: ["/"], run: () => S().set({ filterFocus: A.current().tab.id }) },
  { id: "escape", category: "移動", title: "絞り込み / マークを解除", keys: ["escape"], run: A.escape },
  { id: "connect", category: "移動", title: "サーバへ接続…", keys: ["mod+shift+k"], run: () => A.connectDialog() },

  { id: "mark", category: "選択", title: "マーク（選択）して次へ", keys: ["space"], run: () => A.toggleMark() },
  { id: "markall", category: "選択", title: "すべてマーク", keys: ["mod+a"], run: A.markAll },
  { id: "invert", category: "選択", title: "マークを反転", keys: ["v"], run: A.invertMarks },
  { id: "unmark", category: "選択", title: "マークを解除", keys: ["u"], run: A.clearMarks },
  { id: "mark-pattern", category: "選択", title: "パターンに合う項目をマーク…（*.jpg など）", keys: ["+"], run: () => P.markByPattern(true) },
  { id: "unmark-pattern", category: "選択", title: "パターンに合う項目のマークを外す…", keys: ["-"], run: () => P.markByPattern(false) },
  { id: "mark-same-ext", category: "選択", title: "同じ種類（拡張子）のファイルをマーク", keys: [], run: P.markSameExt },
  { id: "mark-today", category: "選択", title: "今日変更した項目をマーク", keys: [], run: P.markToday },
  { id: "mark-files", category: "選択", title: "ファイルだけをマーク（フォルダを除く）", keys: [], run: P.markFiles },

  { id: "copy", category: "ファイル操作", title: "コピー", keys: ["y y", "mod+c"], run: () => A.copy("copy") },
  { id: "cut", category: "ファイル操作", title: "切り取り", keys: ["d d", "mod+x"], run: () => A.copy("cut") },
  { id: "paste", category: "ファイル操作", title: "貼り付け", keys: ["p p", "mod+v"], run: () => void A.paste() },
  { id: "f5", category: "ファイル操作", title: "反対側のペインへコピー", keys: ["f5"], run: () => void A.transferToOther(false) },
  { id: "f6", category: "ファイル操作", title: "反対側のペインへ移動", keys: ["f6"], run: () => void A.transferToOther(true) },
  { id: "compare", category: "ペイン", title: "反対側のペインと比較", keys: ["c c"], run: () => O.compare() },
  { id: "compare-sync", category: "ペイン", title: "新しいもの・こちらにだけあるものを反対側へ同期", keys: ["c y"], run: () => void O.syncToOther() },
  { id: "compare-mark", category: "ペイン", title: "比較で違うものをマーク", keys: ["c m"], run: () => O.markDifferences() },
  { id: "compare-clear", category: "ペイン", title: "比較の表示を消す", keys: ["c x"], run: () => O.clearCompare() },
  { id: "view-grid", category: "表示", title: "一覧 / サムネイル表示を切り替え", keys: ["v"], run: () => A.toggleGrid() },
  { id: "view-columns", category: "表示", title: "一覧 / カラム表示を切り替え", keys: ["g v"], run: () => A.toggleColumns() },
  { id: "view-list", category: "表示", title: "表示: 一覧", keys: [], run: () => A.setTabView(A.current().tab.id, "list") },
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
  { id: "copy-to", category: "ファイル操作", title: "フォルダを選んでコピー…", keys: ["shift+f5", "c t"], run: () => A.transferTo(false) },
  { id: "move-to", category: "ファイル操作", title: "フォルダを選んで移動…", keys: ["shift+f6", "m t"], run: () => A.transferTo(true) },
  { id: "image-batch", category: "ファイル", title: "画像を変換・縮小…", keys: ["c i"], run: () => A.imageBatch() },
  { id: "pdf-merge", category: "ファイル", title: "PDF を結合（マークした順）…", keys: ["p m"], run: () => A.pdfMerge() },
  { id: "zip-create", category: "ファイル", title: "zip に圧縮", keys: ["z c"], run: () => void A.zipCreate() },
  { id: "zip-extract", category: "ファイル", title: "圧縮ファイル（zip・tar・7z）をここに展開", keys: ["z x"], run: () => void A.zipExtractHere() },
  { id: "terminal", category: "表示", title: "ターミナルを表示 / 隠す", keys: ["ctrl+`"], run: () => toggleTerminal() },
  { id: "terminal-cd", category: "表示", title: "ターミナルをこのフォルダへ移動", keys: ["shift+t"], run: () => terminalHere() },
  { id: "undo", category: "ファイル操作", title: "元に戻す", keys: ["mod+z", "u"], run: () => void undoLast() },
  { id: "batch-rename", category: "ファイル操作", title: "一括リネーム…", keys: ["mod+shift+r", "shift+r"], run: () => A.openBatchRename() },
  { id: "hash", category: "ファイル操作", title: "ハッシュ値（SHA-256 / MD5）を計算・照合", keys: ["c h"], run: P.showHashes },
  { id: "dir-size", category: "ファイル操作", title: "フォルダのサイズを計算", keys: ["c s"], run: () => void A.computeDirSizes() },
  { id: "usage", category: "容量・整理", title: "容量の内訳（大きい順に棒で表示）", keys: ["c u"], run: () => void D.showUsage() },
  { id: "dupes", category: "容量・整理", title: "重複ファイルを探す（このフォルダ以下）", keys: ["c d"], run: D.findDuplicates },
  { id: "dupes-mark", category: "容量・整理", title: "重複の複製をマーク（各グループの最も古いものを残す）", keys: [], run: D.markDuplicateCopies },
  { id: "photo-organize", category: "容量・整理", title: "写真を撮影日で整理…", keys: ["c p"], run: A.photoOrganize },
  { id: "rules-run", category: "容量・整理", title: "整理ルールを実行…", keys: ["c r"], run: () => void previewRules() },
  { id: "rules-settings", category: "容量・整理", title: "整理ルールの設定", keys: [], run: () => useStore.getState().set({ settingsOpen: "rules" }) },
  { id: "go-trash", category: "容量・整理", title: "ゴミ箱の中を見る", keys: ["g r"], run: D.openTrash },
  { id: "trash-restore", category: "容量・整理", title: "ゴミ箱から元の場所に戻す", keys: ["p b"], run: () => void D.restoreFromTrash() },
  { id: "duplicate", category: "ファイル操作", title: "複製", keys: ["mod+d"], run: () => void A.duplicate() },
  { id: "trash", category: "ファイル操作", title: "ゴミ箱に入れる", keys: ["d shift+d", "mod+backspace", "delete"], run: () => void A.trash() },
  { id: "rename", category: "ファイル操作", title: "名前を変更", keys: ["r", "f2"], run: A.startRename },
  { id: "mkdir", category: "ファイル操作", title: "新規フォルダ", keys: ["mod+shift+n"], run: () => void A.newFolder() },
  { id: "mkfile", category: "ファイル操作", title: "新規ファイル", keys: ["mod+alt+n"], run: () => void A.newFile() },
  { id: "copypath", category: "ファイル操作", title: "パスをコピー", keys: ["y p"], run: () => void A.copyPath() },
  { id: "copyname", category: "ファイル操作", title: "名前をコピー", keys: ["y n"], run: () => void A.copyName() },
  { id: "quicklook", category: "ファイル操作", title: isMac ? "クイックルック" : "プレビュー", keys: ["mod+y"], run: A.quickLook },
  // macOS: ⌘Y is the system Quick Look, so Folio's own preview is here (and in the context menu).
  ...(isMac ? [{ id: "preview-modal", category: "ファイル操作", title: "プレビュー（Folio）", keys: [], run: A.togglePreviewModal }] : []),
  { id: "reveal", category: "ファイル操作", title: isMac ? "Finder で表示" : "エクスプローラで表示", keys: [], run: () => void A.reveal() },
  { id: "terminal", category: "ファイル操作", title: "ターミナルで開く", keys: ["mod+alt+t"], run: () => void A.openTerminal() },
  { id: "favorite", category: "ファイル操作", title: "お気に入りに追加", keys: ["b"], run: () => A.addFavorite() },

  { id: "newtab", category: "タブ", title: "新しいタブ", keys: ["mod+t"], run: () => S().newTab() },
  { id: "closetab", category: "タブ", title: "タブを閉じる", keys: ["mod+w"], run: () => S().closeTab(S().activePane, S().panes[S().activePane].active) },
  { id: "reopen", category: "タブ", title: "閉じたタブを開き直す", keys: ["mod+shift+t"], run: () => S().reopenTab() },
  { id: "nexttab", category: "タブ", title: "次のタブ", keys: [`${CTRL}+tab`, "g t", "mod+shift+]"], run: () => A.nextTab(1) },
  { id: "prevtab", category: "タブ", title: "前のタブ", keys: [`${CTRL}+shift+tab`, "g shift+t", "mod+shift+["], run: () => A.nextTab(-1) },
  { id: "opentab", category: "タブ", title: "フォルダを新しいタブで開く", keys: ["t"], run: A.openInNewTab },
  { id: "pin", category: "タブ", title: "タブをピン留め / 解除", keys: ["g p"], run: A.togglePin },
  { id: "tab-group-new", category: "タブ", title: "タブを新しいグループに入れる…", keys: ["g n"], run: () => G.newGroupFromActive() },
  { id: "tab-group-fold", category: "タブ", title: "タブのグループをたたむ / 開く", keys: [], run: () => G.toggleActiveGroup() },
  { id: "tab-group-leave", category: "タブ", title: "タブをグループから外す", keys: [], run: () => G.ungroupActive() },
  { id: "closeothers", category: "タブ", title: "ほかのタブを閉じる", keys: [], run: () => S().closeOtherTabs(S().activePane, S().panes[S().activePane].active) },

  { id: "nextpane", category: "ペイン", title: "次のペインへ", keys: ["tab"], run: () => A.nextPane(1) },
  { id: "prevpane", category: "ペイン", title: "前のペインへ", keys: ["shift+tab"], run: () => A.nextPane(-1) },
  ...[1, 2, 3, 4].map((n) => ({ id: `pane${n}`, category: "ペイン", title: `ペイン ${n} へ`, keys: [`mod+${n}`], run: () => S().setActivePane(n - 1) })),
  { id: "other", category: "ペイン", title: "反対側のペインで開く", keys: ["o"], run: A.openInOtherPane },
  { id: "sync", category: "ペイン", title: "反対側のペインで同じフォルダを開く", keys: ["="], run: A.syncOther },
  { id: "swap", category: "ペイン", title: "ペインを入れ替え", keys: ["mod+alt+s"], run: A.swapPanes },
  { id: "layout-cycle", category: "ペイン", title: "レイアウトを切り替え", keys: ["mod+\\"], run: A.cycleLayout },
  { id: "layout-single", category: "ペイン", title: "レイアウト: 1画面", keys: [], run: layout("single") },
  { id: "layout-cols", category: "ペイン", title: "レイアウト: 左右2分割", keys: [], run: layout("cols") },
  { id: "layout-rows", category: "ペイン", title: "レイアウト: 上下2分割", keys: [], run: layout("rows") },
  { id: "layout-quad", category: "ペイン", title: "レイアウト: 4分割", keys: [], run: layout("quad") },

  { id: "hidden", category: "表示", title: "隠しファイルの表示を切り替え", keys: ["."], run: A.toggleHidden },
  { id: "preview", category: "表示", title: "プレビューパネルを切り替え", keys: ["i"], run: A.togglePreview },
  { id: "sidebar", category: "表示", title: "サイドバーを切り替え", keys: ["mod+b"], run: A.toggleSidebar },
  { id: "sort-name", category: "表示", title: "並べ替え: 名前", keys: ["s n"], run: () => A.setSort("name") },
  { id: "sort-mod", category: "表示", title: "並べ替え: 更新日", keys: ["s m"], run: () => A.setSort("modified") },
  { id: "sort-size", category: "表示", title: "並べ替え: サイズ", keys: ["s s"], run: () => A.setSort("size") },
  { id: "sort-ext", category: "表示", title: "並べ替え: 種類", keys: ["s e"], run: () => A.setSort("ext") },
  { id: "refresh", category: "表示", title: "再読み込み", keys: ["mod+r"], run: () => void S().refresh(A.current().tab.id) },

  { id: "palette", category: "その他", title: "コマンドパレット", keys: ["mod+k", ":", "mod+shift+p"], run: () => S().set({ paletteOpen: true, paletteMode: "all" }) },
  { id: "settings", category: "その他", title: "設定", keys: ["mod+,"], run: () => S().set({ settingsOpen: "general" }) },
  { id: "shortcuts", category: "その他", title: "キーボードショートカット", keys: ["?"], run: () => S().set({ keysOpen: !S().keysOpen }) },
  { id: "check-update", category: "その他", title: "アップデートを確認", keys: [], run: () => void checkForUpdate(true) },
  { id: "github", category: "その他", title: "Folio のウェブサイト", keys: [], run: () => void api.openPath("https://github.com/c2h1k8/folio") },
];

export const COMMAND_BY_ID = new Map(COMMANDS.map((c) => [c.id, c]));

export function runCommand(id: string) {
  COMMAND_BY_ID.get(id)?.run();
}

/** Effective bindings for a command: the user's override, or the defaults. */
export function bindingsOf(id: string): string[] {
  return S().settings.keymap[id] ?? COMMAND_BY_ID.get(id)?.keys ?? [];
}

/* ---------- key notation ---------- */

const NAMED: Record<string, string> = {
  " ": "space", ArrowDown: "down", ArrowUp: "up", ArrowLeft: "left", ArrowRight: "right",
  Enter: "enter", Escape: "escape", Tab: "tab", Backspace: "backspace", Delete: "delete",
  Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
};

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
  else if (e.key.length === 1) {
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
  backspace: isMac ? "⌫" : "Backspace", delete: "Delete", home: "Home", end: "End", pageup: "PgUp", pagedown: "PgDn",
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

