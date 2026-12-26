import { invoke } from "@tauri-apps/api/core";
import type { CompareInside, Listing, Place } from "./types";

export interface Preview {
  kind: "text" | "binary" | "dir";
  text?: string;
  count?: number;
  truncated: boolean;
  /** Folders: the first items (hidden ones left out). */
  items?: { name: string; isDir: boolean }[];
}

export interface SearchHit {
  path: string;
  name: string;
  parent: string;
  isDir: boolean;
  size: number;
  modified: number;
}
/** Order of name-search results; "relevance" = best matches first. */
export type SearchSort = "relevance" | "name" | "path" | "modified" | "size";

export interface SearchResult {
  hits: SearchHit[];
  total: number;
  indexed: number;
  building: boolean;
  millis: number;
}
export interface SearchStatus {
  indexed: number;
  building: boolean;
  roots: string[];
}

export interface Trashed {
  original: string;
  trashed: string;
}
/** Something Folio did to a file; for "create", `from` says how. */
export interface FileEvent {
  at: number;
  kind: "move" | "copy" | "create";
  from: string;
  to: string;
}
export interface Origin {
  steps: FileEvent[];
  copies: string[];
  url: string | null;
  page: string | null;
}
export type Choice = "ask" | "replace" | "skip" | "keepBoth" | "newer";
export interface JobProgress {
  id: number;
  totalBytes: number;
  doneBytes: number;
  totalFiles: number;
  doneFiles: number;
  current: string;
  bytesPerSec: number;
  paused: boolean;
  scanning: boolean;
}
export interface JobConflict {
  id: number;
  from: string;
  to: string;
  isDir: boolean;
  fromSize: number;
  fromModified: number;
  toSize: number;
  toModified: number;
}
/** Files on the OS clipboard. */
export interface ClipFiles {
  paths: string[];
  /** Files without a path here (copied in a Remote Desktop session, Outlook attachments…). */
  isVirtual: boolean;
  cut: boolean;
  /** Changes whenever something is put on the clipboard. */
  seq: number;
}
export interface JobDone {
  id: number;
  moved: [string, string][];
  created: string[];
  skipped: number;
  replaced: number;
  cancelled: boolean;
  error: string | null;
  /** Result of `jobCompare`. */
  compared?: { items: ComparedItem[] };
}
/** An item of two compared folders, as seen from `a`. */
export interface ComparedItem extends CompareInside {
  a: string | null;
  b: string | null;
  /** null: the same, or a folder on both sides. */
  state: "only" | "other" | "newer" | "older" | "differ" | null;
}

export interface GrepHit {
  path: string;
  line: number;
  column: number;
  parts: [string, boolean][];
  encoding: string;
  /** In a document: the cell, slide or page. */
  place?: string;
}
export interface GrepDone {
  id: number;
  files: number;
  matchedFiles: number;
  hits: number;
  millis: number;
  truncated: boolean;
  cancelled: boolean;
  /** Files left out because they are only online. */
  online: number;
  onlineBytes: number;
}
export interface GrepOpts {
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  root: string;
  include: string;
  subdirs: boolean;
  hidden: boolean;
  excludes: string[];
  /** Also search online-only files, downloading them. */
  online: boolean;
  /** Also the text in Office and PDF files. */
  documents: boolean;
}

/** The text in an Office, OpenDocument or PDF file (document.rs). */
export interface DocumentText {
  kind: "text" | "slides" | "sheets" | "pages";
  parts: { name: string; lines: string[]; cells?: string[][]; at: [number, number] }[];
}

export type GitMark = "M" | "A" | "D" | "R" | "C" | "T" | "?" | "U" | "";
export interface GitChange {
  /** From the top of the repository, with "/". */
  path: string;
  old: string | null;
  /** What is staged, and what isn't. */
  index: GitMark;
  work: GitMark;
}
export interface GitCommit {
  id: string;
  parents: string[];
  author: string;
  email: string;
  at: number;
  refs: { kind: "branch" | "remote" | "tag" | "head"; name: string; current: boolean }[];
  subject: string;
  /** History of one file: that file in this commit. */
  file: GitChange | null;
}
export interface GitLogOpts {
  rev: string;
  file: string;
  query: string;
  by: "message" | "author" | "file" | "text";
  skip: number;
  limit: number;
}
/** The files' marks are in `index`. */
export interface GitCommitInfo {
  message: string;
  files: GitChange[];
}
export interface GitBranch { name: string; id: string; current: boolean; upstream: string; track: string; at: number }
export interface GitNamed { name: string; id: string; /** The tag itself, when it has a message of its own. */ object: string; at: number }
/** Where branches are fetched from and sent to. */
export interface GitServer { name: string; url: string }
/** Who wrote each line (gitedit.rs). `id` is "" for what isn't committed yet. */
export interface GitWriter { id: string; author: string; at: number; subject: string; path: string; before: [string, string] | null }
export interface GitBlame { commits: GitWriter[]; lines: [number, string][] }
/** What there is around a repository (gitrepo.rs). */
export interface GitFlow { main: string; develop: string; feature: string; release: string; hotfix: string; tag: string }
export interface GitExtras {
  submodules: { path: string; url: string; state: "new" | "moved" | "clash" | ""; id: string }[];
  worktrees: { path: string; branch: string; here: boolean; main: boolean }[];
  flow: GitFlow | null;
  lfs: boolean;
  lfsPatterns: string[];
  name: string;
  email: string;
  own: boolean;
  template: string;
  diffTool: string;
  mergeTool: string;
}
export type GitMore =
  | { do: "submoduleAdd"; url: string; path: string }
  | { do: "submoduleUpdate"; path: string; latest: boolean }
  | { do: "submoduleRemove" | "worktreeRemove"; path: string; force: boolean }
  | { do: "subtree"; how: "add" | "pull" | "push"; path: string; url: string; branch: string }
  | { do: "worktreeAdd"; path: string; branch: string; create: boolean }
  | { do: "lfsTrack" | "lfsUntrack"; pattern: string }
  | { do: "lfsPull" }
  | { do: "flowInit"; flow: GitFlow }
  | { do: "flowStart" | "flowFinish"; kind: string; name: string }
  | { do: "user"; name: string; email: string }
  | { do: "tool"; file: string; staged: boolean; merge: boolean };
export interface GitGlance { root: string; branch: string; ahead: number; behind: number; changes: number; clashes: number; at: number; subject: string; url: string; error: string }
/** Dates (ms) and attributes; what isn't given isn't known, or stays. */
export interface Attrs { path: string; modified?: number; created?: number; readonly?: boolean; hidden?: boolean; system?: boolean; archive?: boolean }
export type AttrChange = Omit<Attrs, "path"> & { shift?: number; inside?: boolean };
export interface AttrsChanged { before: Attrs[]; failed: string[] }
/** A program that has a file open. */
export interface FileUser { pid: number; name: string; kind: "app" | "system" | "self" }
export interface GitStash { index: number; id: string; at: number; message: string }
export interface GitRefs {
  branches: GitBranch[];
  remotes: GitNamed[];
  tags: GitNamed[];
  stashes: GitStash[];
  servers: GitServer[];
  state: "" | "merge" | "cherry-pick" | "revert" | "rebase" | "am" | "unstash" | "patch";
}
/** What gitlog.rs can do. */
export type GitAction =
  | { do: "switch" | "track" | "merge" | "deleteTag" | "pushTag"; name: string }
  | { do: "detach"; id: string }
  | { do: "create"; name: string; at: string; switch: boolean }
  | { do: "rename"; from: string; to: string }
  | { do: "delete"; name: string; force: boolean }
  | { do: "tidy"; branches: [string, string][] }
  | { do: "tag"; name: string; at: string }
  | { do: "fetch" }
  | { do: "cherryPick"; ids: string[]; merge: boolean; keep: "commit" | "staged" | "files" }
  | { do: "revert"; id: string; merge: boolean }
  | { do: "applyPatch"; file: string; commit: boolean; reverse: boolean }
  | { do: "reset"; id: string; mode: "soft" | "mixed" | "hard" | "keep" }
  | { do: "stashPush"; message: string; files: string[]; untracked: boolean }
  | { do: "stashApply"; index: number; id: string; drop: boolean }
  | { do: "stashDrop"; index: number; id: string }
  | { do: "stashStore"; id: string; message: string }
  | { do: "switchWith"; name: string; track: boolean; message: string }
  | { do: "rebase"; onto: string }
  | { do: "pull"; how: "rebase" | "merge" }
  | { do: "forcePush"; seen: string }
  | { do: "pushBranch"; name: string; to: string }
  | { do: "pushTags" }
  | { do: "deleteRemote" | "deleteRemoteTag" | "remoteRemove"; name: string }
  | { do: "upstream"; branch: string; to: string }
  | { do: "remoteAdd" | "remoteUrl"; name: string; url: string }
  | { do: "remoteRename"; from: string; to: string }
  | { do: "ignore"; files: string[]; what: "file" | "ext" | "folder" }
  | { do: "untrack"; files: string[] }
  | { do: "remerge"; file: string }
  | { do: "take"; file: string; ours: boolean }
  | { do: "continue" | "abort" | "skip"; state: string };

export interface GitChanges {
  root: string;
  /** The folder asked for, from the top ("" or "docs/"). */
  prefix: string;
  branch: string;
  ahead: number;
  behind: number;
  upstream: boolean;
  files: GitChange[];
}

export interface GitInfo {
  branch: string;
  ahead: number;
  behind: number;
  items: Record<string, "M" | "A" | "?" | "D" | "U">;
}

export interface ClipItem {
  text: string;
  time: number;
}
export interface LauncherApp {
  name: string;
  alt: string | null;
  path: string;
}
export interface Bookmark {
  name: string;
  url: string;
  source: string;
}
export interface SysAction {
  id: string;
  name: string;
  keywords: string;
  confirm: boolean;
}

export interface FileHash {
  path: string;
  size: number;
  sha256: string;
  md5: string;
}

export const api = {
  windowMaterial: (dark: boolean, on: boolean) => invoke<boolean>("window_material", { dark, on }),
  fileHashes: (paths: string[]) => invoke<FileHash[]>("file_hashes", { paths }),
  clipHistory: () => invoke<ClipItem[]>("clip_history"),
  clipSetEnabled: (on: boolean) => invoke<void>("clip_set_enabled", { on }),
  clipRemove: (text: string | null) => invoke<void>("clip_remove", { text }),
  clipWriteText: (text: string) => invoke<void>("clip_write_text", { text }),
  clipWriteFiles: (paths: string[], cut: boolean) => invoke<number>("clip_write_files", { paths, cut }),
  clipReadFiles: () => invoke<ClipFiles>("clip_read_files"),
  clipHasFiles: () => invoke<boolean>("clip_has_files"),
  clipClearFiles: (seq: number) => invoke<void>("clip_clear_files", { seq }),
  launcherApps: () => invoke<LauncherApp[]>("launcher_apps"),
  launcherBookmarks: () => invoke<Bookmark[]>("launcher_bookmarks"),
  launcherSystemActions: () => invoke<SysAction[]>("launcher_system_actions"),
  launcherSystemAction: (id: string) => invoke<void>("launcher_system_action", { id }),
  launcherRun: (command: string, cwd: string | null, capture: boolean) => invoke<string>("launcher_run", { command, cwd, capture }),
  openUrl: (url: string) => invoke<void>("open_url", { url }),
  winmgmtSetHotkeys: (map: Record<string, string>) => invoke<{ action: string; accel: string; error: string }[]>("winmgmt_set_hotkeys", { map }),
  winmgmtApply: (action: string) => invoke<void>("winmgmt_apply", { action }),
  winmgmtTrusted: (prompt: boolean) => invoke<boolean>("winmgmt_trusted", { prompt }),
  imageBatch: (paths: string[], opts: { format: string; maxWidth: number; maxHeight: number; quality: number; subfolder: boolean; suffix: string }) =>
    invoke<{ source: string; output: string | null; error: string | null }[]>("image_batch", { paths, opts }),
  pdfMerge: (paths: string[], dest: string) => invoke<string>("pdf_merge", { paths, dest }),
  showShellMenu: (paths: string[], extended: boolean, at: [number, number] | null) => invoke<void>("show_shell_menu", { paths, extended, at }),
  dragOut: (paths: string[]) => invoke<void>("drag_out", { paths }),
  dropExts: () => invoke<string[]>("drop_exts"),
  dropOn: (target: string, paths: string[], ctrl: boolean, shift: boolean) => invoke<void>("drop_on", { target, paths, ctrl, shift }),
  zipExtract: (sources: string[], dest: string, password?: string) => invoke<string[]>("zip_extract", { sources, dest, password }),
  attrsGet: (paths: string[]) => invoke<Attrs[]>("attrs_get", { paths }),
  attrsPut: (items: Attrs[]) => invoke<AttrsChanged>("attrs_put", { items }),
  attrsChange: (paths: string[], change: AttrChange) => invoke<AttrsChanged>("attrs_change", { paths, change }),
  whoUses: (paths: string[]) => invoke<FileUser[]>("who_uses", { paths }),
  closeUser: (paths: string[], pid: number, force: boolean) => invoke<void>("close_user", { paths, pid, force }),
  zipExtractHere: (path: string, password?: string) => invoke<string>("zip_extract_here", { path, password }),
  zipOpen: (path: string, password?: string) => invoke<void>("zip_open", { path, password }),
  /** `strong`: AES-256; otherwise the way Explorer can open. */
  zipCreate: (paths: string[], dest: string, password?: string, strong = true) => invoke<string>("zip_create", { paths, dest, password, strong }),
  gitStatus: (path: string) => invoke<GitInfo | null>("git_status", { path }),
  termOpen: (id: string, cwd: string, cols: number, rows: number) => invoke<void>("term_open", { id, cwd, cols, rows }),
  termWrite: (id: string, data: string) => invoke<void>("term_write", { id, data }),
  termResize: (id: string, cols: number, rows: number) => invoke<void>("term_resize", { id, cols, rows }),
  termClose: (id: string) => invoke<void>("term_close", { id }),
  migemoStatus: () => invoke<{ installed: boolean; ready: boolean }>("migemo_status"),
  migemoQuery: (word: string) => invoke<string | null>("migemo_query", { word }),
  migemoInstall: () => invoke<void>("migemo_install"),
  migemoInstallFile: (path: string) => invoke<void>("migemo_install_file", { path }),
  migemoUninstall: () => invoke<void>("migemo_uninstall"),
  mediaInfo: (paths: string[]) => invoke<{ taken: string | null; width: number; height: number; duration: number }[]>("media_info", { paths }),
  mediaFacts: (path: string) =>
    invoke<{ info: { taken: string | null; width: number; height: number; duration: number }; rows: [string, string][]; place: [number, number] | null; cover: string | null }>("media_facts", { path }),
  readDocument: (path: string) => invoke<DocumentText>("read_document", { path }),
  gitChanges: (path: string) => invoke<GitChanges>("git_changes", { path }),
  gitSides: (root: string, file: GitChange, staged: boolean) => invoke<[string | null, string | null]>("git_sides", { root, file, staged }),
  gitStage: (root: string, files: string[], on: boolean) => invoke<void>("git_stage", { root, files, on }),
  gitRestore: (root: string, files: string[]) => invoke<void>("git_restore", { root, files }),
  gitCommit: (root: string, message: string, amend: boolean, options: string[]) => invoke<void>("git_commit", { root, message, amend, options }),
  gitExtras: (root: string) => invoke<GitExtras>("git_extras", { root }),
  gitSubtrees: (root: string) => invoke<string[]>("git_subtrees", { root }),
  gitMerged: (root: string) => invoke<string[]>("git_merged", { root }),
  gitMore: (root: string, action: GitMore) => invoke<void>("git_more", { root, action }),
  gitOverview: (roots: string[], fetch: boolean) => invoke<GitGlance[]>("git_overview", { roots, fetch }),
  gitFind: (path: string) => invoke<string[]>("git_find", { path }),
  gitLog: (root: string, opts: GitLogOpts) => invoke<GitCommit[]>("git_log", { root, opts }),
  gitCommitInfo: (root: string, id: string, stash: boolean) => invoke<GitCommitInfo>("git_commit_info", { root, id, stash }),
  gitCommitSides: (root: string, id: string, file: GitChange, now: boolean) => invoke<[string | null, string | null]>("git_commit_sides", { root, id, file, now }),
  gitExport: (root: string, id: string, path: string, dest: string, exact: boolean) => invoke<string>("git_export", { root, id, path, dest, exact }),
  gitGone: (root: string) => invoke<{ name: string; id: string; subject: string; left: number }[]>("git_gone", { root }),
  gitRefs: (root: string) => invoke<GitRefs>("git_refs", { root }),
  gitPatch: (root: string, id: string, stash: boolean, files: string[], dest: string) => invoke<string>("git_patch", { root, id, stash, files, dest }),
  gitPatchInfo: (root: string, file: string) => invoke<{ commit: boolean; subject: string; files: string[]; clean: boolean }>("git_patch_info", { root, file }),
  gitLines: (root: string, file: GitChange, how: "stage" | "unstage" | "discard", a: string, b: string, pieces: { side: "a" | "b"; from: number; to: number }[]) => invoke<Trashed[]>("git_lines", { root, file, how, a, b, pieces }),
  gitSettle: (root: string, path: string, n: number, of: number, how: "ours" | "theirs" | "both" | "swapped") => invoke<void>("git_settle", { root, path, n, of, how }),
  gitMessages: (root: string, range: string) => invoke<[string, string][]>("git_messages", { root, range }),
  gitBlame: (root: string, at: string, path: string) => invoke<GitBlame>("git_blame", { root, at, path }),
  gitBetween: (root: string, from: string, to: string) => invoke<GitChange[]>("git_between", { root, from, to }),
  gitBetweenSides: (root: string, from: string, to: string, file: GitChange) => invoke<[string | null, string | null]>("git_between_sides", { root, from, to, file }),
  gitRewrite: (root: string, base: string, items: { id: string; how: string; message: string | null }[]) => invoke<void>("git_rewrite", { root, base, items }),
  gitFolder: (root: string, id: string, dest: string) => invoke<string>("git_folder", { root, id, dest }),
  gitInit: (path: string) => invoke<void>("git_init", { path }),
  gitClone: (parent: string, url: string, name: string) => invoke<number>("git_clone", { parent, url, name }),
  gitDo: (root: string, action: GitAction) => invoke<void>("git_do", { root, action }),
  gitSync: (root: string, push: boolean, upstream: boolean) => invoke<void>("git_sync", { root, push, upstream }),
  readText: (path: string) => invoke<string | null>("read_text", { path }),
  origin: (path: string) => invoke<Origin>("origin", { path }),
  noteCreated: (paths: string[], how: string) => invoke<void>("note_created", { paths, how }),
  ownChanges: (dir: string, since: number) => invoke<string[]>("own_changes", { dir, since }),
  shelfList: () => invoke<{ name: string; paths: string[] }[]>("shelf_list"),
  shelfAdd: (name: string, paths: string[]) => invoke<string[]>("shelf_add", { name, paths }),
  shelfRemove: (name: string, paths: string[]) => invoke<string[]>("shelf_remove", { name, paths }),
  shelfRename: (name: string, to: string) => invoke<void>("shelf_rename", { name, to }),
  shelfDelete: (name: string) => invoke<void>("shelf_delete", { name }),
  setTag: (paths: string[], tag: { name: string; color: number }, on: boolean) => invoke<void>("set_tag", { paths, tag, on }),
  grepStart: (id: number, opts: GrepOpts) => invoke<void>("grep_start", { id, opts }),
  grepCancel: () => invoke<void>("grep_cancel"),
  openInEditor: (template: string, path: string, line: number) => invoke<void>("open_in_editor", { template, path, line }),
  showMain: () => invoke<void>("show_main"),
  hideMain: () => invoke<void>("hide_main"),
  hideQuick: () => invoke<void>("hide_quick"),
  openInMain: (paths: string[]) => invoke<void>("open_in_main", { paths }),
  setQuickHotkey: (accel: string) => invoke<void>("set_quick_hotkey", { accel }),
  searchConfigure: (roots: string[], excludes: string[], hidden: boolean) => invoke<SearchStatus>("search_configure", { roots, excludes, hidden }),
  searchStatus: () => invoke<SearchStatus>("search_status"),
  searchQuery: (query: string, kind: string, scope: string | null, limit: number, regex = false, caseSensitive = false, useMigemo = false, literal = false, nameOnly = false, sort: SearchSort = "relevance", desc = false) =>
    invoke<SearchResult>("search_query", { query, kind, scope, limit, regex, caseSensitive, useMigemo, literal, nameOnly, sort, desc }),
  listDir: (path: string) => invoke<Listing>("list_dir", { path }),
  homeDir: () => invoke<string>("home_dir"),
  /** Downloads an online-only file; resolves when it is on this computer. */
  cloudFetch: (path: string) => invoke<void>("cloud_fetch", { path }),
  /** Which of these files are only online, and their size together. */
  cloudOnline: (paths: string[]) => invoke<{ paths: string[]; bytes: number }>("cloud_online", { paths }),
  places: () => invoke<Place[]>("places"),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
  trashPaths: (paths: string[]) => invoke<Trashed[]>("trash_paths", { paths }),
  untrash: (items: Trashed[]) => invoke<void>("untrash", { items }),
  jobTransfer: (sources: string[], dest: string, isMove: boolean, policy: Choice) => invoke<number>("job_transfer", { sources, dest, isMove, policy }),
  jobPasteVirtual: (dest: string, policy: Choice) => invoke<number>("job_paste_virtual", { dest, policy }),
  jobCompare: (a: string, b: string) => invoke<number>("job_compare", { a, b }),
  jobSync: (a: string, b: string) => invoke<number>("job_sync", { a, b }),
  jobRestore: (pairs: { from: string; to: string }[]) => invoke<number>("job_restore", { pairs }),
  jobControl: (id: number, action: "pause" | "resume" | "cancel") => invoke<void>("job_control", { id, action }),
  jobResolve: (id: number, choice: Choice, applyAll: boolean) => invoke<void>("job_resolve", { id, choice, applyAll }),
  renameBatch: (items: { from: string; to: string }[]) => invoke<[string, string][]>("rename_batch", { items }),
  dirSize: (path: string) => invoke<{ bytes: number; files: number }>("dir_size", { path }),
  diskSpace: (path: string) => invoke<{ free: number; total: number } | null>("disk_space", { path }),
  renamePath: (path: string, newName: string) => invoke<string>("rename_path", { path, newName }),
  createDir: (parent: string, name: string) => invoke<string>("create_dir", { parent, name }),
  createFile: (parent: string, name: string) => invoke<string>("create_file", { parent, name }),
  openTerminal: (path: string) => invoke<void>("open_terminal", { path }),
  runInShellWindow: (command: string, cwd: string | null, kind: string, keepOpen: boolean) =>
    invoke<void>("run_in_shell_window", { command, cwd, kind, keepOpen }),
  quickLook: (path: string) => invoke<void>("quick_look", { path }),
  readPreview: (path: string) => invoke<Preview>("read_preview", { path }),
  isPdf: (path: string) => invoke<boolean>("is_pdf", { path }),
  sftpLogin: (url: string, password: string) => invoke<void>("sftp_login", { url, password }),
  sftpRename: (path: string, newName: string) => invoke<string>("sftp_rename", { path, newName }),
  sftpCreate: (parent: string, name: string, dir: boolean) => invoke<string>("sftp_create", { parent, name, dir }),
  sftpRemove: (paths: string[]) => invoke<number>("sftp_remove", { paths }),
  sftpJob: (sources: string[], dest: string, isMove: boolean) => invoke<number>("sftp_job", { sources, dest, isMove }),
  sftpFetch: (path: string, max: number) => invoke<string>("sftp_fetch", { path, max }),
  sftpStamp: (url: string) => invoke<string>("sftp_stamp", { url }),
  sftpOpen: (path: string) => invoke<void>("sftp_open", { path }),
  sftpPreview: (path: string) => invoke<Preview>("sftp_preview", { path }),
  dirsOf: (paths: string[]) => invoke<string[]>("dirs_of", { paths }),
  takePendingOpens: () => invoke<string[]>("take_pending_opens"),
  isDefaultFiler: () => invoke<boolean>("is_default_filer"),
  setDefaultFiler: (enable: boolean) => invoke<void>("set_default_filer", { enable }),
  mountSource: (path: string) => invoke<string | null>("mount_source", { path }),
  discoverServers: () => invoke<{ name: string; host: string; url: string }[]>("discover_servers"),
  connectServer: (url: string) => invoke<string | null>("connect_server", { url }),
  ejectVolume: (path: string) => invoke<void>("eject_volume", { path }),
  loadJson: (name: string) => invoke<string | null>("load_json", { name }),
  saveJson: (name: string, data: string) => invoke<void>("save_json", { name, data }),
  writeTextFile: (path: string, data: string) => invoke<void>("write_text_file", { path, data }),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),
  photoDates: (paths: string[]) => invoke<(string | null)[]>("photo_dates", { paths }),
  moveToPaths: (items: { from: string; to: string }[], number = false) => invoke<{ from: string; to: string }[]>("move_to_paths", { items, number }),
  trashRestore: (paths: string[]) => invoke<string[]>("trash_restore_items", { paths }),
  trashPurge: (paths: string[]) => invoke<number>("trash_purge_items", { paths }),
  configDir: () => invoke<string>("config_dir"),
  watchDir: (id: string, path: string) => invoke<boolean>("watch_dir", { id, path }),
  unwatchDir: (id: string) => invoke<void>("unwatch_dir", { id }),
};

export const errText = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
