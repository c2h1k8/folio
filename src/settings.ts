import { accentText, applyPalette, paletteOf } from "./palettes";
import { api } from "./api";
import type { Settings } from "./types";

/** Mouse gestures: U / D / L / R strokes → command id. */
export const DEFAULT_GESTURES: Record<string, string> = {
  L: "back",
  R: "forward",
  U: "parent",
  D: "newtab",
  DR: "closetab",
  DL: "reopen",
  UD: "refresh",
  UL: "prevtab",
  UR: "nexttab",
};

/** Window snapping actions, in the order shown in Settings. */
export const SNAP_ACTIONS: [string, string][] = [
  ["left", "左半分（もう一度で 2/3 → 1/3）"],
  ["right", "右半分（もう一度で 2/3 → 1/3）"],
  ["top", "上半分"],
  ["bottom", "下半分"],
  ["maximize", "最大化"],
  ["almostMaximize", "ほぼ最大化"],
  ["center", "中央へ"],
  ["topLeft", "左上 1/4"],
  ["topRight", "右上 1/4"],
  ["bottomLeft", "左下 1/4"],
  ["bottomRight", "右下 1/4"],
  ["firstThird", "左 1/3"],
  ["centerThird", "中央 1/3"],
  ["lastThird", "右 1/3"],
  ["firstTwoThirds", "左 2/3"],
  ["lastTwoThirds", "右 2/3"],
  ["nextDisplay", "次のディスプレイへ"],
  ["restore", "元の大きさに戻す"],
];

/** Like Rectangle's defaults: Ctrl+Option (Ctrl+Alt on Windows) + key. */
export const DEFAULT_SNAP_KEYS: Record<string, string> = {
  left: "ctrl+alt+left",
  right: "ctrl+alt+right",
  top: "ctrl+alt+up",
  bottom: "ctrl+alt+down",
  maximize: "ctrl+alt+enter",
  center: "ctrl+alt+c",
  topLeft: "ctrl+alt+u",
  topRight: "ctrl+alt+i",
  bottomLeft: "ctrl+alt+j",
  bottomRight: "ctrl+alt+k",
  firstThird: "ctrl+alt+d",
  centerThird: "ctrl+alt+f",
  lastThird: "ctrl+alt+g",
  firstTwoThirds: "ctrl+alt+e",
  lastTwoThirds: "ctrl+alt+t",
  nextDisplay: "ctrl+alt+shift+right",
  restore: "ctrl+alt+backspace",
};

export const DEFAULT_SETTINGS: Settings = {
  startup: "restore",
  showHidden: false,
  foldersFirst: true,
  confirmTrash: false,
  conflictPolicy: "ask",
  pinnedOpensNewTab: true,
  autoUpdate: true,
  shellMenuFirst: false,
  theme: "dark",
  darkPalette: "",
  lightPalette: "",
  dateHeads: true,
  accent: "#8ea2ff",
  fontSize: 13,
  density: "normal",
  dateFormat: "absolute",
  columns: { modified: true, created: false, taken: false, dims: false, duration: false, size: true, ext: true },
  showSidebar: true,
  sidebarCollapsed: [],
  sidebarHidden: [],
  sidebarOrder: [],
  showPreview: false,
  translucent: true,
  smoothCursor: true,
  sizeBars: true,
  statusHints: true,
  rememberFolderViews: true,
  predictRename: true,
  showNews: true,
  colorRules: [],
  renamePresets: [],
  userCommands: [],
  folderViews: {},
  springLoad: true,
  recentCommands: [],
  keymap: {},
  favorites: [],
  favoriteGroups: [],
  servers: [],
  rules: [],
  rulesInterval: 60,
  remotes: {},
  iconStyle: "system",
  gesturesEnabled: true,
  tagDefs: [
    { name: "レッド", color: 6 },
    { name: "オレンジ", color: 7 },
    { name: "イエロー", color: 5 },
    { name: "グリーン", color: 2 },
    { name: "ブルー", color: 4 },
    { name: "パープル", color: 3 },
    { name: "グレイ", color: 1 },
  ],
  savedSearches: [],
  workspaces: [],
  migemo: true,
  frecency: true,
  showTags: true,
  thumbnails: true,
  zipBrowse: true,
  gitStatus: true,
  terminal: true,
  shellTarget: "internal",
  osClipboard: true,
  winSnap: false,
  winSnapKeys: DEFAULT_SNAP_KEYS,
  dragOut: true,
  launcher: {
    enabled: true,
    apps: true,
    files: true,
    bookmarks: true,
    system: true,
    calculator: true,
    clipboard: true,
    webSearches: [
      { keyword: "g", name: "Google", url: "https://www.google.com/search?q={q}" },
      { keyword: "y", name: "YouTube", url: "https://www.youtube.com/results?search_query={q}" },
      { keyword: "w", name: "Wikipedia", url: "https://ja.wikipedia.org/w/index.php?search={q}" },
      { keyword: "map", name: "Google マップ", url: "https://www.google.com/maps/search/{q}" },
      { keyword: "gh", name: "GitHub", url: "https://github.com/search?q={q}" },
      { keyword: "tr", name: "Google 翻訳", url: "https://translate.google.com/?sl=auto&tl=ja&text={q}" },
    ],
    snippets: [
      { keyword: "today", name: "今日の日付", text: "{date:yyyy/MM/dd}" },
      { keyword: "now", name: "今の日時", text: "{date:yyyy/MM/dd HH:mm}" },
    ],
    scripts: [],
  },
  gestures: DEFAULT_GESTURES,
  resident: true,
  quickHotkey: navigator.userAgent.includes("Mac") ? "alt+space" : "mod+shift+space",
  editorCommand: "",
  grepInclude: "",
  searchEnabled: true,
  searchRoots: [],
  searchExcludes: ["node_modules", ".git", "Caches", ".Trash", "$RECYCLE.BIN", "System Volume Information", "AppData"],
  searchHidden: false,
};

/** Sidebar groups, in order (ids used by sidebarCollapsed / sidebarHidden). */
export const SIDEBAR_GROUPS: [string, string][] = [
  ["fav", "お気に入り"],
  ["places", "よく使う項目"],
  ["shelves", "置き場"],
  ["searches", "保存した検索"],
  ["tags", "タグ"],
  ["workspaces", "ワークスペース"],
  ["cloud", "クラウド"],
  ["volumes", "場所"],
  ["tree", "フォルダ"],
  ["network", "ネットワーク"],
];

/** The sidebar groups in the user's order; groups added in later versions go where they are by default. */
export function sidebarOrderOf(s: { sidebarOrder: string[] }): string[] {
  const known = SIDEBAR_GROUPS.map(([id]) => id);
  const order = s.sidebarOrder.filter((id) => known.includes(id));
  known.forEach((id, i) => {
    if (order.includes(id)) return;
    // After the group it follows by default (or first).
    const prev = known.slice(0, i).reverse().find((p) => order.includes(p));
    order.splice(prev ? order.indexOf(prev) + 1 : 0, 0, id);
  });
  return order;
}

export const ACCENTS = ["#8ea2ff", "#b48cff", "#5fd4a8", "#4cc9f0", "#f5b454", "#ff7a90", "#e8e8e8"];

export const ROW_HEIGHT: Record<Settings["density"], number> = { compact: 24, normal: 28, comfy: 34 };

/** Applies appearance settings to the document (CSS variables and theme attribute). */
export function applyAppearance(s: Settings) {
  const root = document.documentElement;
  const dark = s.theme === "system" ? matchMedia("(prefers-color-scheme: dark)").matches : s.theme === "dark";
  root.dataset.theme = dark ? "dark" : "light";
  applyPalette(root, dark, dark ? s.darkPalette : s.lightPalette);
  root.style.setProperty("--accent", s.accent);
  root.style.setProperty("--accent-text", accentText(s.accent, paletteOf(dark, dark ? s.darkPalette : s.lightPalette)));
  root.style.setProperty("--accent-soft", hexA(s.accent, 0.15));
  root.style.setProperty("--accent-glow", hexA(s.accent, 0.45));
  root.style.fontSize = `${s.fontSize}px`;
}

/**
 * The OS material behind the main window (macOS vibrancy, Windows 11 Mica). The page only turns
 * see-through (html.translucent) once the window really has it.
 */
export function applyMaterial(s: Settings) {
  const dark = s.theme === "system" ? matchMedia("(prefers-color-scheme: dark)").matches : s.theme === "dark";
  void api
    .windowMaterial(dark, s.translucent)
    .then((on) => document.documentElement.classList.toggle("translucent", on))
    .catch(() => document.documentElement.classList.remove("translucent"));
}

function hexA(hex: string, a: number) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

export const EDITOR_PRESETS: { label: string; cmd: string }[] = navigator.userAgent.includes("Mac")
  ? [
      { label: "既定のアプリ", cmd: "" },
      { label: "VS Code", cmd: "code -g {path}:{line}" },
      { label: "CotEditor", cmd: "/Applications/CotEditor.app/Contents/SharedSupport/bin/cot -l {line} {path}" },
      { label: "Sublime Text", cmd: "/Applications/Sublime Text.app/Contents/SharedSupport/bin/subl {path}:{line}" },
    ]
  : [
      { label: "既定のアプリ", cmd: "" },
      { label: "サクラエディタ", cmd: '"C:\\Program Files (x86)\\sakura\\sakura.exe" -Y={line} {path}' },
      { label: "VS Code", cmd: "code -g {path}:{line}" },
      { label: "秀丸エディタ", cmd: '"C:\\Program Files\\Hidemaru\\Hidemaru.exe" /j{line} {path}' },
    ];

/** Finder's tag colours by number. */
export const TAG_COLORS = ["transparent", "#9a9aa0", "#5ac15e", "#b67ae0", "#4f9bf7", "#f2c94c", "#f2555a", "#f5a03c"];

/** Saved settings over the defaults (nested groups too, so new options get their default). */
export function mergeSettings(saved: Partial<Settings> | null | undefined): Settings {
  const s = { ...DEFAULT_SETTINGS, ...(saved ?? {}) } as Settings;
  // (While in development a rule held the number of a tag colour.)
  s.colorRules = s.colorRules.map((r) => (typeof r.color === "number" ? { ...r, color: TAG_COLORS[r.color] } : r));
  s.launcher = { ...DEFAULT_SETTINGS.launcher, ...(saved?.launcher ?? {}) };
  s.winSnapKeys = { ...DEFAULT_SNAP_KEYS, ...(saved?.winSnapKeys ?? {}) };
  s.columns = { ...DEFAULT_SETTINGS.columns, ...(saved?.columns ?? {}) };
  return s;
}
