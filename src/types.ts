import type { ColorRule } from "./colors";
import type { RenameRule } from "./rename";
export interface Entry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  hidden: boolean;
  size: number;
  modified: number;
  /** 0 when the file system doesn't record it. */
  created: number;
  ext: string;
  /** Search results / tag views: the folder the item is in. */
  dir?: string;
  tags?: TagDef[];
  /** Duplicate view: the group of identical files (1, 2, …). */
  group?: number;
  /** Search results: 1 when found only through the folders it is in (listed after the names that match). */
  rank?: number;
  /** Trash view: where the item came from, when known. */
  original?: string;
  /** Only online (OneDrive, Google Drive…): reading the file would download it. */
  online?: boolean;
}

/** An automatic organizing rule: files in `folder` that match are moved, trashed or tagged. */
export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  folder: string;
  /** Extensions, comma or space separated ("jpg png"); empty matches any file. */
  exts: string;
  /** Text in the name, or a pattern with * and ?; empty matches any name. */
  pattern: string;
  /** Only files not changed for this many days (0 = any age). */
  olderDays: number;
  action: "move" | "trash" | "tag";
  /** Move: a folder, absolute or inside `folder`; {yyyy} {mm} {ext} use the file's date and type. */
  target: string;
  /** Tag: the tag's name. */
  tag: string;
  /** Run on its own every `rulesInterval` minutes without asking (a "trash" rule asks once when this is turned on). */
  auto: boolean;
}

export interface RulePlanItem {
  rule: string;
  path: string;
  name: string;
  action: Rule["action"];
  dest?: string;
  /** The destination as shown: relative to the rule's folder when inside it. */
  destLabel?: string;
  tag?: string;
}

export interface TagDef {
  name: string;
  /** Finder colour number: 0 none, 1 grey, 2 green, 3 purple, 4 blue, 5 yellow, 6 red, 7 orange. */
  color: number;
}

export interface SavedSearch {
  name: string;
  query: string;
  kind: "all" | "dir" | "file";
  /** The query is one regex (typed with "re:", or saved with the old regex switch on). */
  regex: boolean;
  /** Terms written like a regex are taken as written. */
  literal?: boolean;
  /** Every word in the file name (the パス switch off): folder names don't count. */
  nameOnly?: boolean;
}

export interface Workspace {
  name: string;
  session: unknown;
}

/** "inside": a folder on both sides with differences in it; "error": one that couldn't be read. */
export type CompareState = "only" | "newer" | "older" | "same" | "differ" | "inside" | "error";
/** What differs inside a folder that is on both sides. */
export interface CompareInside {
  only: number;
  other: number;
  newer: number;
  older: number;
  differ: number;
  errors: number;
  /** A few of them: path below the folder, and how it differs. */
  examples: [string, string][];
}

export interface Crumb {
  name: string;
  path: string;
}

export interface Listing {
  path: string;
  parent: string | null;
  crumbs: Crumb[];
  entries: Entry[];
}

export interface Place {
  name: string;
  path: string;
  kind: string;
  /** A volume that can be ejected or disconnected (never the startup disk or an internal drive). */
  ejectable: boolean;
}

export type SortKey = "name" | ColumnKey;

/** Optional columns of the file list (the name is always shown). */
export type ColumnKey = "modified" | "created" | "taken" | "dims" | "duration" | "size" | "ext";

export type ViewMode = "list" | "grid" | "columns";

/** A named, coloured set of tabs in one pane (folds to a chip in the tab bar). */
export interface TabGroup {
  id: string;
  name: string;
  /** Index into GROUP_COLORS. */
  color: number;
  collapsed: boolean;
}

/** How a folder is shown, remembered per folder. */
export interface FolderView {
  sort: { key: SortKey; asc: boolean };
  view: ViewMode;
}

export interface Tab {
  id: string;
  path: string;
  listing: Listing | null;
  loading: boolean;
  error: string | null;
  history: string[];
  histIndex: number;
  cursor: number;
  /** Anchor for shift-click range selection. */
  anchor: number;
  marked: string[];
  filter: string;
  sort: { key: SortKey; asc: boolean };
  renaming: string | null;
  editingPath: boolean;
  /** True when the OS refused a watcher (e.g. some network shares): refresh by polling. */
  polled: boolean;
  /** "Space used" view: a bar per item for its share of the folder (c u). */
  usage?: boolean;
  /** Folder sizes computed on request (path → bytes). */
  dirSizes?: Record<string, number>;
  /** Result of comparing with the other pane (name → state). */
  compare?: Record<string, CompareState>;
  /** Path of a folder → what differs inside it. */
  compareInside?: Record<string, CompareInside>;
  view?: ViewMode;
  /** Folders opened in place in the list (▸): path → its entries (null while loading). */
  expanded?: Record<string, Entry[] | null>;
  git?: import("./api").GitInfo | null;
  /** Names offered for the other files after a few renames by hand (path → new name). */
  suggest?: Record<string, string>;
  /** Files offered to go where a few alike were just moved. */
  /** What changed here since the folder was last looked at. */
  news?: News;
  suggestMove?: { dest: string; paths: string[] };
  pinned: boolean;
  /** Id of the tab group it belongs to (in its pane). */
  group?: string;
  /** Sort and view the tab had before it entered a folder with remembered settings; they come
   * back when it leaves for a folder without them. */
  inherit?: FolderView;
  /** The folder could not be read (e.g. the NAS went offline). The last listing stays visible. */
  offline: boolean;
  /** Name under the cursor to restore once the listing loads (session restore). */
  restoreName?: string;
  /** Location → path of the item that was under the cursor when the tab left it, so back /
   * forward land on the same item (e.g. the same hit in a search result). */
  leftAt?: Record<string, string>;
}

export interface Pane {
  id: string;
  tabs: Tab[];
  active: number;
  groups: TabGroup[];
}

export type Layout = "single" | "cols" | "rows" | "quad";

export interface Toast {
  id: number;
  text: string;
  kind: "info" | "error" | "success";
  sticky?: boolean;
  action?: { label: string; run: () => void };
}

export interface Favorite {
  name: string;
  path: string;
  /** Folder in the favorites, as names joined with "/" ("仕事/顧客"); none = top level. */
  group?: string;
}

export interface Server {
  name: string;
  url: string;
}

export interface Settings {
  startup: "restore" | "home";
  showHidden: boolean;
  foldersFirst: boolean;
  confirmTrash: boolean;
  /** When an item with the same name exists at the destination. */
  conflictPolicy: "ask" | "keepBoth" | "replace" | "skip" | "newer";
  pinnedOpensNewTab: boolean;
  autoUpdate: boolean;
  /** Windows: plain right-click shows Explorer's menu (Shift + right-click shows Folio's). */
  shellMenuFirst: boolean;
  theme: "dark" | "light" | "system";
  /** Colour themes (palettes.ts) while dark and while light; "" = the standard one. */
  darkPalette: string;
  lightPalette: string;
  /** 今日 / 昨日… in lists sorted by a date. */
  dateHeads: boolean;
  accent: string;
  fontSize: number;
  density: "compact" | "normal" | "comfy";
  dateFormat: "absolute" | "relative";
  /** Columns shown in the file list. Narrow panes drop the less important ones first. */
  columns: Record<ColumnKey, boolean>;
  showSidebar: boolean;
  /** Sidebar groups folded away (ids such as "fav", "tags"). */
  sidebarCollapsed: string[];
  /** Sidebar groups not shown at all. */
  sidebarHidden: string[];
  /** Order of the sidebar groups (ids); empty = the default order. */
  sidebarOrder: string[];
  showPreview: boolean;
  /** The title bar, sidebar and gaps show the OS material (macOS vibrancy, Windows 11 Mica). */
  translucent: boolean;
  /** The cursor slides from row to row instead of jumping. */
  smoothCursor: boolean;
  /** A thin bar under each size, relative to the biggest item in the folder. */
  sizeBars: boolean;
  /** Key hints at the right of the status bar. */
  statusHints: boolean;
  /** Remember sort and view per folder. */
  rememberFolderViews: boolean;
  /** After two renames alike, offer the same for the rest (Tab takes it). */
  predictRename: boolean;
  showNews: boolean;
  /** Names coloured by kind, age, size… (the first that fits). */
  colorRules: ColorRule[];
  renamePresets: { name: string; rule: RenameRule }[];
  userCommands: UserCommand[];
  /** Folder (normalized path) → its sort and view. */
  folderViews: Record<string, FolderView>;
  /** Dragging files over a folder for a moment opens it. */
  springLoad: boolean;
  /** Command ids run from the palette, newest first. */
  recentCommands: string[];
  /** Command id → key bindings that replace the defaults. */
  keymap: Record<string, string[]>;
  favorites: Favorite[];
  /** Folders of the favorites in display order (also keeps empty ones). */
  favoriteGroups: string[];
  tagDefs: TagDef[];
  savedSearches: SavedSearch[];
  workspaces: Workspace[];
  /** Features that can be switched off (Settings → 機能). */
  migemo: boolean;
  /** Remember the folders you visit, for "jump to a frequent folder" (g j). */
  frecency: boolean;
  showTags: boolean;
  thumbnails: boolean;
  zipBrowse: boolean;
  gitStatus: boolean;
  terminal: boolean;
  /**
   * Where "ターミナルで実行" (launcher ">", script commands) runs: Folio's own terminal, or a new
   * window of the Command Prompt / PowerShell (Windows) or the OS terminal app (macOS / Linux).
   */
  shellTarget: "internal" | "cmd" | "powershell" | "system";
  /** Copy in Folio also puts the files on the OS clipboard (paste in Finder / Explorer). */
  osClipboard: boolean;
  /** Window snapping with global shortcuts (Rectangle / FancyZones style). */
  winSnap: boolean;
  winSnapKeys: Record<string, string>;
  dragOut: boolean;
  /** Launcher (quick window). */
  launcher: LauncherSettings;
  servers: Server[];
  /** Organizing rules (settings → 整理ルール). */
  rules: Rule[];
  /** Minutes between runs of the rules marked "auto". */
  rulesInterval: number;
  /** "system": the icons the OS shows (the app that opens the file); "simple": Folio's own. */
  iconStyle: "system" | "simple";
  gesturesEnabled: boolean;
  /** Mouse gesture ("DR") → command id. */
  gestures: Record<string, string>;
  /** Keep running in the menu bar / tray when the window is closed. */
  resident: boolean;
  /** Global shortcut for quick search, in binding notation ("alt+space"); "" = none. */
  quickHotkey: string;
  /** Command to open Grep results at a line: "{path}", "{line}". "" = the file's default app. */
  editorCommand: string;
  grepInclude: string;
  searchEnabled: boolean;
  /** Folders to index; empty = home folder (+ Applications on macOS). */
  searchRoots: string[];
  searchExcludes: string[];
  searchHidden: boolean;
  /** Mount point / share → server URL, learnt when folders are opened; used to reconnect. */
  remotes: Record<string, string>;
}

export interface Dialog {
  title: string;
  message?: string;
  input?: { value: string; placeholder?: string; hint?: string };
  checkbox?: { label: string; checked: boolean };
  /** Text to read (what a command printed): the dialog then only has a button to close it. */
  output?: string;
  confirmLabel: string;
  danger?: boolean;
  /** The field hides what is typed. */
  password?: boolean;
  onConfirm: (value: string, checked: boolean) => void;
  onCancel?: () => void;
}

export interface MenuItemDef {
  label: string;
  /** The command it does: its shortcut (as set by the user) is shown. */
  cmd?: string;
  danger?: boolean;
  disabled?: boolean;
  /** A colour dot before the label (tags). */
  color?: string;
  run: () => void;
}

/** Names of items that came, changed or went since `since`. */
export interface News {
  since: number;
  added: string[];
  changed: string[];
  removed: string[];
}

/** A command line of the user's own, run on the selected files (see placeholders.ts). */
export interface UserCommand {
  id: string;
  name: string;
  command: string;
  /** Extensions it is for ("jpg png"); empty: any. */
  exts: string;
  run: "background" | "output" | "terminal";
}

export interface WebSearch {
  keyword: string;
  name: string;
  /** {q} is replaced with the search words. */
  url: string;
}
export interface Snippet {
  keyword: string;
  name: string;
  text: string;
}
export interface ScriptCommand {
  name: string;
  keyword: string;
  command: string;
  /** Run in Folio's terminal instead of in the background. */
  terminal: boolean;
  /** Show the output in the launcher. */
  showOutput: boolean;
}
export interface LauncherSettings {
  /** The quick window opens as the launcher (off: file search only). */
  enabled: boolean;
  apps: boolean;
  files: boolean;
  bookmarks: boolean;
  system: boolean;
  calculator: boolean;
  clipboard: boolean;
  webSearches: WebSearch[];
  snippets: Snippet[];
  scripts: ScriptCommand[];
}
