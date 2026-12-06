/** Space used by folders, duplicate files and the trash (folio://dupes, folio://trash). */
import * as A from "./actions";
import { api, errText } from "./api";
import { useStore } from "./store";
import { visibleEntries } from "./view";

const S = () => useStore.getState();

export const TRASH_URL = "folio://trash";
export const dupesUrl = (root: string, minSize = 1024) => `folio://dupes?${new URLSearchParams({ root, min: String(minSize) })}`;
export const isDupes = (path: string) => path.startsWith("folio://dupes");
export const isTrash = (path: string) => path === TRASH_URL;

/** Folder sizes here, biggest first, with a bar for each item's share. */
export async function showUsage() {
  const { s, tab } = A.current();
  if (tab.path.startsWith("folio://")) return s.toast({ kind: "info", text: "フォルダを開いてから使ってください" });
  s.patchTab(tab.id, { usage: true, sort: { key: "size", asc: false }, marked: [] });
  if (visibleEntries(tab, s.settings).some((e) => e.isDir)) await A.computeDirSizes();
}

/** Identical files below the current folder, in a new tab. */
export function findDuplicates() {
  const root = A.realFolder();
  if (!root) return;
  const s = S();
  s.newTab(s.activePane, dupesUrl(root));
  const t = S().tab();
  s.patchTab(t.id, { sort: { key: "size", asc: false } });
  s.toast({ kind: "info", text: "同じ中身のファイルを探しています。大きなフォルダでは時間がかかります" });
}

/** Duplicate view: marks every file except the oldest of each group (ready for the trash). */
export function markDuplicateCopies() {
  const { s, tab } = A.current();
  if (!isDupes(tab.path)) return s.toast({ kind: "info", text: "重複ファイルの一覧で使えます" });
  const seen = new Set<number>();
  const marked: string[] = [];
  // Groups arrive oldest first from the backend; keep that order regardless of the sort.
  for (const e of tab.listing?.entries ?? []) {
    if (!e.group) continue;
    if (seen.has(e.group)) marked.push(e.path);
    else seen.add(e.group);
  }
  s.patchTab(tab.id, { marked });
  const bytes = (tab.listing?.entries ?? []).filter((e) => marked.includes(e.path)).reduce((n, e) => n + e.size, 0);
  s.toast({ kind: "info", text: `${marked.length} 個の複製をマークしました（各グループの最も古いものを残します）。ゴミ箱に入れると ${fmt(bytes)} 空きます` });
}

const fmt = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`);

export function openTrash() {
  const s = S();
  void s.navigate(s.activePane, TRASH_URL);
}

/** Trash view: puts the selected items back where they came from. */
export async function restoreFromTrash() {
  const { s, tab } = A.current();
  if (!isTrash(tab.path)) return s.toast({ kind: "info", text: "ゴミ箱の一覧で使えます" });
  const paths = A.selection();
  if (!paths.length) return;
  try {
    const back = await api.trashRestore(paths);
    s.toast({ kind: "success", text: `${back.length} 項目を元の場所に戻しました` });
    await S().refresh(tab.id);
    back.forEach((p) => A.refreshPath(p.replace(/[\\/][^\\/]*$/, "")));
  } catch (e) {
    s.toast({ kind: "error", text: errText(e) });
  }
}
