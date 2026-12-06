import { invoke } from "@tauri-apps/api/core";
import type { Listing, Place } from "./types";

export interface Preview {
  kind: "text" | "binary" | "dir";
  text?: string;
  count?: number;
  truncated: boolean;
}

export interface SearchHit {
  path: string;
  name: string;
  parent: string;
  isDir: boolean;
  size: number;
  modified: number;
}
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

export interface GrepHit {
  path: string;
  line: number;
  column: number;
  parts: [string, boolean][];
  encoding: string;
}
export interface GrepDone {
  id: number;
  files: number;
  matchedFiles: number;
  hits: number;
  millis: number;
  truncated: boolean;
  cancelled: boolean;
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
}

export const api = {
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
  searchQuery: (query: string, kind: string, scope: string | null, limit: number, regex = false, caseSensitive = false) =>
    invoke<SearchResult>("search_query", { query, kind, scope, limit, regex, caseSensitive }),
  listDir: (path: string) => invoke<Listing>("list_dir", { path }),
  homeDir: () => invoke<string>("home_dir"),
  places: () => invoke<Place[]>("places"),
  openPath: (path: string) => invoke<void>("open_path", { path }),
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
  trashPaths: (paths: string[]) => invoke<void>("trash_paths", { paths }),
  renamePath: (path: string, newName: string) => invoke<string>("rename_path", { path, newName }),
  createDir: (parent: string, name: string) => invoke<string>("create_dir", { parent, name }),
  createFile: (parent: string, name: string) => invoke<string>("create_file", { parent, name }),
  copyPaths: (sources: string[], dest: string) => invoke<string[]>("copy_paths", { sources, dest }),
  movePaths: (sources: string[], dest: string) => invoke<string[]>("move_paths", { sources, dest }),
  openTerminal: (path: string) => invoke<void>("open_terminal", { path }),
  quickLook: (path: string) => invoke<void>("quick_look", { path }),
  readPreview: (path: string) => invoke<Preview>("read_preview", { path }),
  dirsOf: (paths: string[]) => invoke<string[]>("dirs_of", { paths }),
  takePendingOpens: () => invoke<string[]>("take_pending_opens"),
  isDefaultFiler: () => invoke<boolean>("is_default_filer"),
  setDefaultFiler: (enable: boolean) => invoke<void>("set_default_filer", { enable }),
  mountSource: (path: string) => invoke<string | null>("mount_source", { path }),
  discoverServers: () => invoke<{ name: string; host: string; url: string }[]>("discover_servers"),
  connectServer: (url: string) => invoke<string | null>("connect_server", { url }),
  loadJson: (name: string) => invoke<string | null>("load_json", { name }),
  saveJson: (name: string, data: string) => invoke<void>("save_json", { name, data }),
  configDir: () => invoke<string>("config_dir"),
  watchDir: (id: string, path: string) => invoke<boolean>("watch_dir", { id, path }),
  unwatchDir: (id: string) => invoke<void>("unwatch_dir", { id }),
};

export const errText = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
