import { invoke } from "@tauri-apps/api/core";
import type { Listing, Place } from "./types";

export interface Preview {
  kind: "text" | "binary" | "dir";
  text?: string;
  count?: number;
  truncated: boolean;
}

export const api = {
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
