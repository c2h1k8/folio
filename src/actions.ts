import { dropSuggestion, learnMove, learnRename, noteLeaving, noteOrder, suggested, suggestedMove } from "./suggest";
import { addToShelf, removeSelected, shelfName } from "./shelf";
import { listen } from "@tauri-apps/api/event";
import { api, errText, type Choice, type JobDone } from "./api";
import { runJob } from "./jobs";
import { runInTerminal } from "./terminal";
import { recordCreated, recordUndo, undoButton } from "./undo";
import { isSftp, sftpTransfer } from "./sftp";
import { isMac, pathKey, isWindows } from "./platform";
import { mountRoot, onTabReloaded, remoteUrl, paneCount, samePath, useStore, viewKey, withSizes } from "./store";
import type { Entry, Layout, SortKey, Tab, ViewMode } from "./types";
import { depthOf, visibleEntries } from "./view";
import { headsOf } from "./dateHeads";
import { type Head, moveInGrid } from "./dateLabels";
import { ROW_HEIGHT, sidebarOrderOf } from "./settings";

const S = () => useStore.getState();

export function current(paneIdx?: number) {
  const s = S();
  const tab = s.tab(paneIdx);
  const vis = visibleEntries(tab, s.settings);
  return { s, tab, vis, entry: vis[tab.cursor] as Entry | undefined };
}

export const nameOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/* ---------- folders opened in place in the list (▸) ---------- */

const isInside = (p: string, dir: string) => p.length > dir.length && p.startsWith(dir) && /[\\/]/.test(p[dir.length] ?? "");

/** Changes which folders are open, keeping the cursor on the same item. */
function setExpanded(tabId: string, expanded: Record<string, Entry[] | null>) {
  const s = S();
  const t = s.findTab(tabId);
  if (!t) return;
  const at = visibleEntries(t, s.settings)[t.cursor]?.path;
  s.patchTab(tabId, (cur) => {
    const next = { ...cur, expanded };
    const vis = visibleEntries(next, s.settings);
    let i = at ? vis.findIndex((e) => e.path === at) : -1;
    // The cursor was inside a folder that closed: put it on that folder.
    if (i < 0 && at) i = vis.findIndex((e) => e.isDir && isInside(at, e.path) && !expanded[e.path]);
    return i >= 0 ? { expanded, cursor: i, anchor: i } : { expanded, cursor: Math.min(cur.cursor, Math.max(vis.length - 1, 0)) };
  });
}

/** Opens or closes a folder in place (`open` forces one way). */
export async function toggleExpand(tabId: string, path: string, open?: boolean) {
  const t = S().findTab(tabId);
  if (!t || t.path.startsWith("folio://")) return;
  const cur = t.expanded ?? {};
  const isOpen = path in cur;
  if (open ?? !isOpen) {
    if (isOpen) return;
    setExpanded(tabId, { ...cur, [path]: null });
    try {
      const listing = await api.listDir(path);
      const now = S().findTab(tabId)?.expanded ?? {};
      if (path in now) setExpanded(tabId, { ...now, [path]: listing.entries });
    } catch (e) {
      const now = { ...(S().findTab(tabId)?.expanded ?? {}) };
      delete now[path];
      setExpanded(tabId, now);
      S().toast({ kind: "error", text: errText(e) });
    }
  } else if (isOpen) {
    setExpanded(tabId, Object.fromEntries(Object.entries(cur).filter(([p]) => p !== path && !isInside(p, path))));
  }
}

/** Open / close the folder under the cursor (on an item inside one, close that folder). */
export function toggleExpandHere() {
  const { tab, entry } = current();
  if (!entry || (tab.view && tab.view !== "list")) return;
  if (entry.isDir) return void toggleExpand(tab.id, entry.path);
  if (depthOf(entry) > 0) void toggleExpand(tab.id, entry.path.replace(/[\\/][^\\/]+$/, ""), false);
}

/** z m: close every folder opened in place. */
export function collapseAll() {
  const { tab } = current();
  if (tab.expanded && Object.keys(tab.expanded).length) setExpanded(tab.id, {});
}

/** After the tab reloads: read the open folders again (dropping ones that are gone). */
export async function reloadExpanded(tabId: string) {
  const open = Object.keys(S().findTab(tabId)?.expanded ?? {});
  if (!open.length) return;
  const read = await Promise.all(open.map((p) => api.listDir(p).then((l) => [p, l.entries] as const, () => null)));
  const now = S().findTab(tabId)?.expanded;
  if (!now) return;
  const next: Record<string, Entry[] | null> = {};
  for (const r of read) if (r && r[0] in now) next[r[0]] = r[1];
  setExpanded(tabId, next);
}
onTabReloaded((tabId) => void reloadExpanded(tabId));

/* ---------- cursor & marks ---------- */

export function setCursor(i: number, extend = false) {
  const { tab, vis } = current();
  if (!vis.length) return;
  const cursor = Math.max(0, Math.min(i, vis.length - 1));
  if (extend) {
    const [a, b] = [Math.min(tab.anchor, cursor), Math.max(tab.anchor, cursor)];
    S().patchTab(tab.id, { cursor, marked: vis.slice(a, b + 1).map((e) => e.path) });
  } else {
    S().patchTab(tab.id, { cursor, anchor: cursor });
  }
}

/** The rows of each tab shown as a thumbnail grid (set by the grid view as it lays out). */
export const gridLayout = new Map<string, { start: number; end: number }[]>();

/** Up / down move a row; in the thumbnail grid a row is several items. */
export const moveCursor = (delta: number, extend = false) => {
  const { tab } = current();
  const rows = tab.view === "grid" && gridLayout.get(tab.id);
  setCursor(rows ? moveInGrid(rows, tab.cursor, delta) : tab.cursor + delta, extend);
};

/** Height of a row of thumbnails. */
export const GRID_ROW = 154;

/** Moves by screens of the list (0.5 = half a screen), whatever the window and row height. */
export function movePage(pages: number) {
  const { s, tab } = current();
  const el = document.querySelector<HTMLElement>(".pane.active .flist-scroll, .pane.active .col-main");
  const grid = !!el?.classList.contains("grid-view");
  const rows = Math.floor((el?.clientHeight ?? 0) / (grid ? GRID_ROW : ROW_HEIGHT[s.settings.density])) || 15;
  // A whole page keeps one row of the last one in sight.
  const n = Math.max(1, Math.abs(pages) >= 1 ? rows - 1 : Math.floor(rows / 2));
  const by = Math.sign(pages) * n;
  setCursor(grid ? moveInGrid(gridLayout.get(tab.id) ?? [], tab.cursor, by) : tab.cursor + by);
}

/** ] / [: to the next / previous heading (今日, 昨日…). */
export function nextHead(by: 1 | -1) {
  const { s, tab, vis } = current();
  const heads = headsOf(vis, tab, s.settings);
  if (!heads.length) return S().toast({ kind: "info", text: "更新日・作成日・撮影日で並べると、日付の見出しの間を移動できます" });
  const to = by > 0 ? heads.find((h) => h.at > tab.cursor) : [...heads].reverse().find((h) => h.at < tab.cursor);
  if (to) setCursor(to.at);
}

/** Marks what is under a heading (all of it marked already: takes the marks off). */
export function markHead(tabId: string, h: Head) {
  const tab = S().findTab(tabId);
  if (!tab) return;
  const paths = visibleEntries(tab, S().settings).slice(h.at, h.end).map((e) => e.path);
  const had = new Set(tab.marked);
  const drop = paths.every((p) => had.has(p)) ? new Set(paths) : null;
  S().patchTab(tabId, { cursor: h.at, anchor: h.at, marked: drop ? tab.marked.filter((p) => !drop.has(p)) : [...new Set([...tab.marked, ...paths])] });
}

export function toggleMark(advance = true) {
  const { tab, entry } = current();
  if (!entry) return;
  const marked = tab.marked.includes(entry.path) ? tab.marked.filter((p) => p !== entry.path) : [...tab.marked, entry.path];
  S().patchTab(tab.id, { marked });
  if (advance) setCursor(tab.cursor + 1);
}

export function markAll() {
  const { tab, vis } = current();
  S().patchTab(tab.id, { marked: vis.map((e) => e.path) });
}

export function invertMarks() {
  const { tab, vis } = current();
  const set = new Set(tab.marked);
  S().patchTab(tab.id, { marked: vis.filter((e) => !set.has(e.path)).map((e) => e.path) });
}

export function clearMarks() {
  S().patchTab(current().tab.id, { marked: [] });
}

export function escape() {
  const { s, tab } = current();
  if (tab.filter) s.patchTab(tab.id, { filter: "", cursor: 0 });
  else clearMarks();
}

/** Marked items, or the item under the cursor when nothing is marked. */
export function selection(paneIdx?: number): string[] {
  const { tab, entry } = current(paneIdx);
  if (tab.marked.length) return tab.marked;
  return entry ? [entry.path] : [];
}

/* ---------- navigation ---------- */

export async function openEntry(entry = current().entry) {
  if (!entry) return;
  if (entry.isDir && !entry.path.endsWith(".app")) return S().navigate(S().activePane, entry.path);
  // zip: look inside like a folder (Settings → 機能).
  if (isZipFile(entry) && S().settings.zipBrowse && !/\.zip[\\/]/i.test(entry.path)) return S().navigate(S().activePane, entry.path);
  try {
    if (/\.zip[\\/]/i.test(entry.path)) return void (await withPassword(entry.path, (p) => api.zipOpen(entry.path, p)));
    // On a server: fetched into a temporary folder, then opened there.
    if (isSftp(entry.path)) return void (await busy("ダウンロード", () => api.sftpOpen(entry.path)));
    await api.openPath(entry.path);
  } catch (e) {
    S().toast({ kind: "error", text: errText(e) });
  }
}

export function goParent() {
  const { s, tab } = current();
  // Search results, tags, duplicates: go to the folder of the item under the cursor.
  const flat = flatRoot(tab.path);
  if (flat && !current().entry) return void s.navigate(s.activePane, flat, { here: true });
  if (tab.path.startsWith("folio://")) return openLocation();
  const parent = tab.listing?.parent;
  if (!parent) return;
  void s.navigate(s.activePane, parent, { focus: tab.listing!.crumbs.at(-1)?.name });
}

/** The tab in front goes to the pane that "the other pane" means for copying. */
export function tabToOther() {
  const s = S();
  const to = otherPane();
  if (to === null) return void s.toast({ kind: "info", text: "ペインが 1 つだけです（w v で左右に分けられます）" });
  s.moveTab(s.activePane, s.panes[s.activePane].active, to, s.panes[to].tabs.length);
}

/** The folder `p` is in: `C:\a\b.txt` → `C:\a`, `C:\a` → `C:\`, `/a` → `/`. */
export function dirOf(p: string): string {
  const t = p.replace(/(?<=[^\\/:])[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("/"), t.lastIndexOf("\\"));
  if (i < 0) return t;
  const d = t.slice(0, i);
  if (d === "") return "/";
  return /^[A-Za-z]:$/.test(d) ? `${d}\\` : d;
}

/** Opens the folder the item is in, in this tab (from search results, tags and duplicates),
 * with the item selected. Back returns to the list, on the same item. */
export function openLocation(entry = current().entry) {
  const s = S();
  if (!entry || s.tab().path === "folio://trash") return;
  void s.navigate(s.activePane, dirOf(entry.path), { focus: entry.name, here: true });
}

export function historyGo(delta: number) {
  const { s, tab } = current();
  const i = tab.histIndex + delta;
  if (i < 0 || i >= tab.history.length) return;
  // Open in another tab of this pane: show it there, and leave this tab's history as it is.
  if (s.showOpenTab(s.activePane, tab.history[i])) return;
  s.patchTab(tab.id, { histIndex: i });
  void s.navigate(s.activePane, tab.history[i], { history: false });
}

export async function goToPath(input: string) {
  const s = S();
  let p = input.trim();
  if (!p) return;
  if (/^(smb|afp|nfs|cifs|webdavs?|davs?|sftp):\/\//i.test(p)) return connectTo(p);
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = s.home + p.slice(1);
  if (p.startsWith("file://")) p = decodeURIComponent(p.slice(7));
  await s.navigate(s.activePane, p);
}

export function goPlace(kind: string) {
  const s = S();
  const place = s.places.find((p) => p.kind === kind);
  if (place) void s.navigate(s.activePane, place.path);
}

/* ---------- panes, tabs, layout ---------- */

export function nextPane(delta = 1) {
  const s = S();
  const n = paneCount(s.layout);
  s.setActivePane((s.activePane + delta + n) % n);
}

/** The pane opposite the active one (copy / move to it, compare…): the other of two, or with four, the one beside it in the same row. */
export function otherPane(): number | null {
  const s = S();
  return paneCount(s.layout) < 2 ? null : s.activePane ^ 1;
}

export function nextTab(delta: number) {
  const s = S();
  const pane = s.panes[s.activePane];
  s.activateTab(s.activePane, (pane.active + delta + pane.tabs.length) % pane.tabs.length);
}

/** Moves the active tab one place along the tab bar. */
export function shiftTab(delta: 1 | -1) {
  const s = S();
  const { active, tabs } = s.panes[s.activePane];
  if (active + delta < 0 || active + delta >= tabs.length) return;
  // The place is counted before the tab is taken out: one further when moving right.
  s.moveTab(s.activePane, active, s.activePane, delta > 0 ? active + 2 : active - 1);
}

const LAYOUTS: Layout[] = ["single", "cols", "rows", "quad"];
export function cycleLayout() {
  const s = S();
  s.setLayout(LAYOUTS[(LAYOUTS.indexOf(s.layout) + 1) % LAYOUTS.length]);
}

export function setSort(key: SortKey) {
  const { tab } = current();
  setTabSort(tab.id, nextSort(tab.sort, key));
}

/** Newest and biggest first; anything else from the start. The same one again turns it round. */
export const nextSort = (now: Tab["sort"], key: SortKey): Tab["sort"] => ({ key, asc: now.key === key ? !now.asc : !DESC_FIRST.has(key) });
const DESC_FIRST = new Set<SortKey>(["modified", "created", "taken", "size", "dims"]);

/* ---------- sort and view, remembered per folder ---------- */

/** Folders whose way of showing can be remembered (not searches, tags, zip contents…). */
const rememberable = (t: Tab) => !t.path.startsWith("folio://") && !/\.zip([\\/]|$)/i.test(t.path);

/** Stores the tab's sort and view as its folder's own (Settings → 一般). */
function rememberView(tabId: string) {
  const s = S();
  const t = s.findTab(tabId);
  if (!t || !s.settings.rememberFolderViews || !rememberable(t)) return;
  const key = viewKey(t.path);
  s.updateSettings((st) => {
    // The most recent 500 folders.
    const rest = Object.entries(st.folderViews).filter(([k]) => k !== key).slice(-499);
    return { folderViews: Object.fromEntries([...rest, [key, { sort: t.sort, view: t.view ?? "list" }]]) };
  });
  // From here the tab keeps what it had for folders without settings of their own.
  if (!t.inherit) s.patchTab(tabId, { inherit: { sort: t.sort, view: t.view ?? "list" } });
}

export function setTabSort(tabId: string, sort: Tab["sort"]) {
  const s = S();
  const t = s.findTab(tabId);
  if (!t) return;
  // Keep the cursor on the same item.
  const at = visibleEntries(t, s.settings)[t.cursor]?.path;
  s.patchTab(tabId, (cur) => {
    const idx = visibleEntries({ ...cur, sort }, s.settings).findIndex((e) => e.path === at);
    return { sort, ...(idx >= 0 ? { cursor: idx, anchor: idx } : {}) };
  });
  rememberView(tabId);
}

export function setTabView(tabId: string, view: ViewMode) {
  const s = S();
  if (view === "grid" && !s.settings.thumbnails) return s.toast({ kind: "info", text: "サムネイル表示は 設定 → 機能 でオフになっています" });
  s.patchTab(tabId, { view: view === "list" ? undefined : view });
  rememberView(tabId);
}

/** This folder goes back to the tab's own sort and view. */
export function forgetFolderView() {
  const { s, tab } = current();
  const key = viewKey(tab.path);
  if (!s.settings.folderViews[key]) return s.toast({ kind: "info", text: "このフォルダには記憶した表示がありません" });
  s.updateSettings((st) => ({ folderViews: Object.fromEntries(Object.entries(st.folderViews).filter(([k]) => k !== key)) }));
  if (tab.inherit) s.patchTab(tab.id, { sort: tab.inherit.sort, view: tab.inherit.view === "list" ? undefined : tab.inherit.view, inherit: undefined });
  s.toast({ kind: "success", text: "このフォルダの表示の記憶を消しました" });
}

export function toggleHidden() {
  const s = S();
  const showHidden = !s.settings.showHidden;
  // Keep each cursor on the same item when the visible list changes.
  const keep = s.panes.map((p) => {
    const t = p.tabs[p.active];
    return visibleEntries(t, s.settings)[t.cursor]?.path;
  });
  s.updateSettings({ showHidden });
  s.panes.forEach((p, i) => {
    const t = p.tabs[p.active];
    const flat = flatRoot(t.path);
    if (flat) {
      // Hidden folders weren't even looked into: read it again, in the same place of the history.
      const url = flatUrl(flat, showHidden);
      s.patchTab(t.id, { history: t.history.map((h, k) => (k === t.histIndex ? url : h)) });
      return void s.navigate(i, url, { history: false, here: true, focus: visibleEntries(t, s.settings)[t.cursor]?.name });
    }
    const idx = visibleEntries(t, { ...s.settings, showHidden }).findIndex((e) => e.path === keep[i]);
    s.patchTab(t.id, { cursor: Math.max(idx, 0), anchor: Math.max(idx, 0) });
  });
  s.toast({ kind: "info", text: showHidden ? "隠しファイルを表示" : "隠しファイルを非表示" });
}

export function togglePin() {
  const s = S();
  s.togglePin(s.activePane, s.panes[s.activePane].active);
}

/** Open the active pane's folder in the other pane too. */
export function syncOther() {
  const target = otherPane();
  if (target !== null) void S().navigate(target, current().tab.path);
}

export function swapPanes() {
  const s = S();
  const target = otherPane();
  if (target === null) return;
  const a = s.activePane;
  s.set({
    panes: s.panes.map((p, i) => (i === a ? s.panes[target] : i === target ? s.panes[a] : p)),
    activePane: target,
  });
}

/* ---------- file operations ---------- */

export function refreshPath(path: string) {
  const s = S();
  for (const p of s.panes) for (const t of p.tabs) if (samePath(t.path, path)) void s.refresh(t.id);
}

const parentOf = (p: string) =>
  isSftp(p) ? p.replace(/\/[^/]+\/?$/, "").replace(/^(sftp:\/\/[^/]+)$/i, "$1/") : p.replace(/[\\/][^\\/]+[\\/]?$/, "") || p.slice(0, 1);

/** Files last put on the OS clipboard by Folio, to tell them from files copied elsewhere. */
let lastOsFiles: string[] = [];
/** The OS clipboard's sequence number right after Folio's last copy (-1: it couldn't be put there). */
let lastSeq: Promise<number> = Promise.resolve(-1);

export function copy(mode: "copy" | "cut" = "copy") {
  const paths = selection();
  if (!paths.length) return;
  S().set({ clipboard: { mode, paths } });
  // Also on the OS clipboard, so Finder / Explorer, mail or chat can paste the files.
  const real = paths.filter((p) => !p.startsWith("folio://") && !/\.zip[\\/]/i.test(p) && !isSftp(p));
  lastOsFiles = S().settings.osClipboard ? real : [];
  lastSeq = api.clipWriteFiles(lastOsFiles, mode === "cut").catch(() => -1);
  S().toast({ kind: "info", text: `${paths.length} 項目を${mode === "copy" ? "コピー" : "切り取り"}` });
}

/** Whether there is something to paste: copied in Folio or, if linked, on the OS clipboard. */
export const canPaste = (s = S()) => !!s.clipboard || (s.osFiles && s.settings.osClipboard);

/** Keeps `osFiles` up to date with the OS clipboard. */
export function watchClipboard() {
  void api.clipHasFiles().then((osFiles) => S().set({ osFiles }), () => {});
  return listen<boolean>("clip-files", (e) => S().set({ osFiles: e.payload }));
}

const summary = (d: JobDone, verb: string) =>
  [`${d.created.length} 項目を${verb}しました`, d.skipped && `${d.skipped} 項目はスキップ`, d.replaced && `置き換えた ${d.replaced} 項目はゴミ箱へ`].filter(Boolean).join("・");

/** Copy / move as a background job (progress, pause, cancel, same-name questions) with undo. */
async function transfer(paths: string[], dest: string, move: boolean, policy?: Choice) {
  const s = S();
  const verb = move ? "移動" : "コピー";
  if (inZip(dest)) return void s.toast({ kind: "info", text: "zip の中には入れられません" });
  // A server on either side: copied over SFTP (no job queue; the result is reported at the end).
  if (isSftp(dest) || paths.some(isSftp)) {
    try {
      const d = await sftpTransfer(paths, dest, move);
      // A copy can be taken back (what it made is removed); a move to / from a server can't.
      const created = d.created;
      const op = !move && created.length ? recordUndo("コピー", [{ t: isSftp(dest) ? "sftpCreate" : "create", paths: created }]) : undefined;
      if (d.cancelled) s.toast({ kind: "info", text: `${verb}を中止しました（済んだ分はそのままです）` });
      else if (d.error) s.toast({ kind: "error", text: `${verb}に失敗: ${d.error}` });
      else s.toast({ kind: "success", text: `${created.length} 項目を${verb}しました`, action: op && undoButton(op) });
      return created;
    } catch (e) {
      s.toast({ kind: "error", text: `${verb}に失敗: ${errText(e)}` });
    } finally {
      refreshPath(dest);
      if (move) new Set(paths.map(parentOf)).forEach(refreshPath);
    }
    return;
  }
  // Out of a zip: extracted.
  if (paths.some((p) => /\.zip[\\/]/i.test(p))) {
    if (move) return void s.toast({ kind: "info", text: "zip の中の項目は移動できません（コピーで取り出せます）" });
    try {
      const created = await withPassword(paths[0], (p) => busy("取り出し", () => api.zipExtract(paths, dest, p)));
      if (!created) return;
      recordCreated("取り出し", created);
      s.toast({ kind: "success", text: `${created.length} 項目を取り出しました` });
      return created;
    } catch (e) {
      s.toast({ kind: "error", text: `取り出せません: ${errText(e)}` });
    } finally {
      refreshPath(dest);
    }
    return;
  }
  const left = move ? noteLeaving(paths) : [];
  try {
    const d = await runJob(`${paths.length} 項目を${verb}`, () => api.jobTransfer(paths, dest, move, policy ?? s.settings.conflictPolicy));
    let op: ReturnType<typeof recordUndo> | undefined;
    if (d.moved.length) {
      if (move) {
        const pairs = d.moved.map(([from, to]) => ({ from, to }));
        op = recordUndo("移動", [{ t: "move", pairs, job: true }], () => left.forEach((l) => dropSuggestion(l.tabId)));
      } else {
        op = recordCreated("コピー", d.created);
      }
    }
    if (d.cancelled) s.toast({ kind: "info", text: `${verb}を中止しました（済んだ分はそのままです）` });
    else if (d.error) {
      // (What is done already isn't done again.)
      const done = new Set(d.moved.map(([from]) => from));
      const rest = paths.filter((p) => !done.has(p));
      await failed(`${verb}に失敗: ${d.error}`, rest, () => void transfer(rest, dest, move, policy));
    } else {
      s.toast({ kind: "success", text: summary(d, verb), action: op && undoButton(op) });
      if (move && !d.skipped) learnMove(left, dest);
    }
    return d.created;
  } catch (e) {
    s.toast({ kind: "error", text: `${verb}に失敗: ${errText(e)}` });
  } finally {
    refreshPath(dest);
    if (move) new Set(paths.map(parentOf)).forEach(refreshPath);
  }
}

/** x r: the rest go where the last few went. */
export async function acceptMove(tabId = S().tab().id) {
  const t = S().findTab(tabId);
  const m = t && suggestedMove(t);
  if (!m) return void S().toast({ kind: "info", text: "移動の提案はありません（似たファイルを同じフォルダへ 2 回移動すると出ます）" });
  dropSuggestion(tabId);
  await transfer(m.paths, m.dest, true);
}

export async function paste() {
  const { s, tab } = current();
  const nothing = () => s.toast({ kind: "info", text: "クリップボードにファイルがありません" });
  const shelf = shelfName(tab.path);
  if (shelf) {
    // Onto a shelf: noted there, not copied.
    const os = s.settings.osClipboard ? await api.clipReadFiles().catch(() => null) : null;
    const paths = os?.paths.length ? os.paths : (s.clipboard?.paths ?? []);
    return paths.length ? addToShelf(shelf, paths) : void nothing();
  }
  if (s.settings.osClipboard) {
    const seq = await lastSeq;
    const os = await api.clipReadFiles().catch(() => null);
    if (os) {
      // Folio's own copy is used while it is the last thing copied anywhere (a clipboard manager
      // may put the same files back). Otherwise what was copied elsewhere since counts.
      const own = s.clipboard && (seq === -1 || os.seq === seq || (lastOsFiles.length > 0 && os.paths.join("\n") === lastOsFiles.join("\n")));
      if (!own) {
        lastOsFiles = [];
        s.set({ clipboard: null });
        if (!os.paths.length && !os.isVirtual) return void nothing();
        if (!realFolder()) return;
        if (os.isVirtual) return void (await pasteVirtual(tab.path));
        if (os.cut) await api.clipClearFiles(os.seq).catch(() => {});
        return void (await transfer(os.paths, tab.path, os.cut));
      }
      // Cut files are pasted once, here or in Explorer.
      if (s.clipboard?.mode === "cut" && lastOsFiles.length) {
        if (!realFolder()) return;
        await api.clipClearFiles(os.seq).catch(() => {});
      }
    }
  }
  if (!s.clipboard) return void nothing();
  const { mode, paths } = s.clipboard;
  if (!realFolder()) return;
  if (mode === "cut") s.set({ clipboard: null });
  await transfer(paths, tab.path, mode === "cut");
}

/** Files that have no path here (copied in a Remote Desktop session, Outlook attachments…). */
async function pasteVirtual(dest: string) {
  const s = S();
  if (isSftp(dest)) return s.toast({ kind: "info", text: "この項目はサーバーへ直接貼り付けられません。このPCのフォルダに貼り付けてからコピーしてください" });
  try {
    const d = await runJob("クリップボードから貼り付け", () => api.jobPasteVirtual(dest, s.settings.conflictPolicy));
    const op = d.created.length ? recordCreated("貼り付け", d.created) : undefined;
    const action = op && undoButton(op);
    if (d.cancelled) s.toast({ kind: "info", text: "貼り付けを中止しました（済んだ分はそのままです）", action });
    else if (d.error) s.toast({ kind: "error", text: `貼り付けに失敗: ${d.error}`, action });
    else s.toast({ kind: "success", text: summary(d, "貼り付け"), action });
  } catch (e) {
    s.toast({ kind: "error", text: `貼り付けに失敗: ${errText(e)}` });
  } finally {
    refreshPath(dest);
  }
}

/** Files dropped on a program, a shortcut, a zip…: it opens or takes them, as in Explorer / Finder. */
export async function dropOn(target: string, paths: string[], ctrl = false, shift = false) {
  try {
    await api.dropOn(target, paths, ctrl, shift);
  } catch (e) {
    S().toast({ kind: "error", text: `「${nameOf(target)}」に渡せません: ${errText(e)}` });
  }
}

export async function dropInto(paths: string[], dest: string, move: boolean) {
  const shelf = shelfName(dest);
  if (shelf) return addToShelf(shelf, paths);
  if (dest.startsWith("folio://")) return S().toast({ kind: "info", text: "検索結果やタグの一覧には入れられません" });
  if (paths.length) await transfer(paths, dest, move);
}

export async function transferToOther(move: boolean) {
  const target = otherPane();
  if (target === null) return S().toast({ kind: "info", text: "分割表示にすると反対側のペインへ送れます" });
  const paths = selection();
  if (!paths.length) return;
  await transfer(paths, S().tab(target).path, move);
  clearMarks();
}

/** Finder's ⌘D: copies next to the original ("name 2"). */
export async function duplicate() {
  const { tab } = current();
  const paths = selection();
  if (paths.length) await transfer(paths, tab.path, false, "keepBoth");
}

/** `files`: also from a shelf, where the key only takes items off it. */
export async function trash(skipConfirm = false, files = false) {
  const { s, tab } = current();
  const paths = selection();
  if (!paths.length || zipReadOnly(paths)) return;
  if (tab.path === "folio://trash") return purgeFromTrash(paths);
  if (shelfName(tab.path) && !files) return removeSelected();
  if (paths.some(isSftp)) return removeFromServer(paths);
  if (s.settings.confirmTrash && !skipConfirm) {
    s.set({
      dialog: {
        title: "ゴミ箱に入れますか？",
        message: paths.length === 1 ? nameOf(paths[0]) : `${paths.length} 項目`,
        confirmLabel: "ゴミ箱に入れる",
        danger: true,
        onConfirm: () => void trash(true, files),
      },
    });
    return;
  }
  await trashThese(paths, tab.id);
}

async function trashThese(paths: string[], tabId: string) {
  const s = S();
  try {
    const op = recordUndo("ゴミ箱に入れる", [{ t: "trash", paths, trashed: await api.trashPaths(paths) }]);
    s.toast({ kind: "success", text: `${paths.length} 項目をゴミ箱に移動しました`, action: undoButton(op) });
    s.patchTab(tabId, { marked: [] });
  } catch (e) {
    await failed(`ゴミ箱に移動できません: ${errText(e)}`, paths, () => void trashThese(paths, tabId));
  }
  new Set([S().findTab(tabId)?.path ?? "", ...paths.map(parentOf)]).forEach((p) => p && refreshPath(p));
}

/** A server has no trash: deletes for good, after asking. */
function removeFromServer(paths: string[]) {
  const { s, tab } = current();
  s.set({
    dialog: {
      title: "サーバから削除しますか？",
      message: `${paths.length === 1 ? nameOf(paths[0]) : `${paths.length} 項目`}をサーバから完全に削除します。サーバにはゴミ箱がないため、元に戻せません。`,
      confirmLabel: "完全に削除",
      danger: true,
      onConfirm: async () => {
        try {
          const n = await busy("削除", () => api.sftpRemove(paths));
          s.toast({ kind: "success", text: `${n} 項目を削除しました` });
          s.patchTab(tab.id, { marked: [] });
        } catch (e) {
          s.toast({ kind: "error", text: `削除できません: ${errText(e)}` });
        }
        await S().refresh(tab.id);
      },
    },
  });
}

/** Trash view: deletes for good. Can't be undone, so it always asks first. */
function purgeFromTrash(paths: string[]) {
  const { s, tab } = current();
  s.set({
    dialog: {
      title: "完全に削除しますか？",
      message: `${paths.length === 1 ? nameOf(paths[0]) : `${paths.length} 項目`}を完全に削除します。この操作は元に戻せません。`,
      confirmLabel: "完全に削除",
      danger: true,
      onConfirm: async () => {
        try {
          const n = await api.trashPurge(paths);
          s.toast({ kind: "success", text: `${n} 項目を完全に削除しました` });
          s.patchTab(tab.id, { marked: [] });
        } catch (e) {
          s.toast({ kind: "error", text: `削除できません: ${errText(e)}` });
        }
        await S().refresh(tab.id);
      },
    },
  });
}

export function startRename() {
  if (zipReadOnly(selection())) return;
  const { s, tab, entry } = current();
  if (entry) s.patchTab(tab.id, { renaming: entry.path });
}

async function focusName(tabId: string, name: string, renaming?: string, path?: string) {
  await S().refresh(tabId);
  const t = S().findTab(tabId);
  if (!t) return;
  const idx = Math.max(0, visibleEntries(t, S().settings).findIndex((e) => (path ? e.path === path : e.name === name)));
  S().patchTab(tabId, { cursor: idx, anchor: idx, ...(renaming ? { renaming } : {}) });
}

export async function commitRename(tabId: string, path: string, newName: string, report = true) {
  const s = S();
  s.patchTab(tabId, { renaming: null });
  if (!newName || newName === nameOf(path)) return;
  try {
    const remote = isSftp(path);
    if (!remote) noteOrder(tabId, path);
    const to = remote ? await api.sftpRename(path, newName) : await api.renamePath(path, newName);
    // (Taken back, it was a mistake: no example to go by.)
    const op = recordUndo("名前の変更", [{ t: remote ? "sftpRename" : "rename", pairs: [{ from: path, to }] }], () => dropSuggestion(tabId));
    if (report) s.toast({ kind: "success", text: `名前を「${newName}」に変更しました`, action: undoButton(op) });
    await focusName(tabId, newName, undefined, to);
    if (!remote) learnRename(tabId, path, to, newName);
  } catch (e) {
    await failed(errText(e), [path], () => void commitRename(tabId, path, newName, report));
  }
}

/** Tab: rename the rest the way the last few were. */
export async function acceptSuggestion(tabId: string) {
  const t = S().findTab(tabId);
  const items = t ? suggested(t).map(({ from, to }) => ({ from, to })) : [];
  dropSuggestion(tabId);
  if (items.length) await applyBatchRename(items);
}

/**
 * ↑ / ↓ while renaming: keep this name and go on renaming the item above / below. The neighbour
 * is picked before renaming, since the new name can move this item in the sorted list.
 */
export async function renameAndStep(tabId: string, path: string, newName: string, step: 1 | -1) {
  const t = S().findTab(tabId);
  if (!t) return;
  const list = visibleEntries(t, S().settings);
  const next = list[list.findIndex((e) => e.path === path) + step];
  await commitRename(tabId, path, newName, false);
  if (!next) return;
  const after = S().findTab(tabId);
  if (!after) return;
  const idx = visibleEntries(after, S().settings).findIndex((e) => e.path === next.path);
  if (idx >= 0) S().patchTab(tabId, { cursor: idx, anchor: idx, renaming: next.path });
}

function freeName(base: string, ext = "") {
  const names = new Set(current().tab.listing?.entries.map((e) => e.name));
  let name = base + ext;
  for (let n = 2; names.has(name); n++) name = `${base} ${n}${ext}`;
  return name;
}

export async function newFolder() {
  const { s, tab } = current();
  if (!realFolder()) return;
  const name = freeName("新規フォルダ");
  try {
    const remote = isSftp(tab.path);
    const path = remote ? await api.sftpCreate(tab.path, name, true) : await api.createDir(tab.path, name);
    if (remote) recordUndo("新規フォルダ", [{ t: "sftpCreate", paths: [path] }]);
    else recordCreated("新規フォルダ", [path]);
    // Like Finder: the new folder is created and its name is ready to type over.
    await focusName(tab.id, name, path);
  } catch (e) {
    s.toast({ kind: "error", text: errText(e) });
  }
}

export async function newFile() {
  const { s, tab } = current();
  if (!realFolder()) return;
  const name = freeName("新規ファイル", ".txt");
  try {
    const remote = isSftp(tab.path);
    const path = remote ? await api.sftpCreate(tab.path, name, false) : await api.createFile(tab.path, name);
    if (remote) recordUndo("新規ファイル", [{ t: "sftpCreate", paths: [path] }]);
    else recordCreated("新規ファイル", [path]);
    await focusName(tab.id, name, path);
  } catch (e) {
    s.toast({ kind: "error", text: errText(e) });
  }
}

async function toClipboard(text: string, what: string) {
  await navigator.clipboard.writeText(text);
  S().toast({ kind: "info", text: `${what}をコピーしました` });
}
/** From the preview: about the item shown, whatever is marked. */
export const copyPathOf = (path: string) => toClipboard(path, "パス");
export const revealItem = (path: string) => tryRun(() => api.revealPath(path));
export const copyPath = () => selection().length && toClipboard(selection().join("\n"), "パス");
export const copyName = () => selection().length && toClipboard(selection().map(nameOf).join("\n"), "名前");

async function tryRun(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch (e) {
    S().toast({ kind: "error", text: errText(e) });
  }
}

export const reveal = () => tryRun(() => api.revealPath(current().entry?.path ?? current().tab.path));
export const openTerminal = () => {
  const { entry, tab } = current();
  return tryRun(() => api.openTerminal(entry?.isDir ? entry.path : tab.path));
};

/** macOS: the system Quick Look (server files, which it can't open, get Folio's preview). Elsewhere: Folio's preview. */
export function quickLook() {
  const { entry } = current();
  if (!entry) return;
  if (isMac && !isSftp(entry.path)) void tryRun(() => api.quickLook(entry.path));
  else togglePreviewModal();
}

/** The large preview: opens on the item under the cursor, or closes. */
export function togglePreviewModal() {
  const s = S();
  if (!s.previewModal && !current().entry) return;
  s.set({ previewModal: !s.previewModal });
}

export function togglePreview() {
  const s = S();
  s.updateSettings({ showPreview: !s.settings.showPreview });
}

export function toggleSidebar() {
  const s = S();
  s.updateSettings({ showSidebar: !s.settings.showSidebar });
}

const focusList = () => document.querySelector<HTMLElement>(".pane.active .flist-scroll")?.focus();

/** To the folder tree in the sidebar (shown and unfolded if needed), or back to the list from it. */
export function focusTree() {
  const at = document.activeElement as HTMLElement | null;
  if (at?.classList.contains("tree-item")) {
    at.blur();
    return focusList();
  }
  const s = S();
  if (s.settings.sidebarHidden.includes("tree")) return void s.toast({ kind: "info", text: "フォルダのツリーは、設定でサイドバーに表示しないようになっています" });
  if (!s.settings.showSidebar) toggleSidebar();
  if (s.settings.sidebarCollapsed.includes("tree")) toggleSidebarFold("tree");
  // A sidebar that was hidden reads its folders first: wait a little for the one on screen.
  const go = (tries: number) => {
    const row = document.querySelector<HTMLElement>(".tree-item.on") ?? (tries <= 0 ? document.querySelector<HTMLElement>(".tree-item") : null);
    if (row) {
      row.focus();
      row.scrollIntoView({ block: "nearest" });
    } else if (tries > 0) setTimeout(() => go(tries - 1), 50);
  };
  requestAnimationFrame(() => go(8));
}

export function openInOtherPane() {
  const { entry, tab } = current();
  const target = otherPane();
  if (target === null) return;
  void S().navigate(target, entry?.isDir ? entry.path : tab.path);
}

export function openInNewTab() {
  const { s, entry } = current();
  if (entry?.isDir) s.newTab(s.activePane, entry.path);
}

/* ---------- favorites ---------- */

export function addFavorite(path?: string, group?: string) {
  const { s, tab, entry } = current();
  const target = path ?? (entry?.isDir ? entry.path : tab.path);
  if (s.settings.favorites.some((f) => samePath(f.path, target))) {
    s.toast({ kind: "info", text: "すでにお気に入りにあります" });
    return;
  }
  s.updateSettings((st) => ({ favorites: [...st.favorites, { name: nameOf(target), path: target, ...(group ? { group } : {}) }] }));
  s.toast({ kind: "success", text: `お気に入りに追加: ${nameOf(target)}` });
}

export function removeFavorite(path: string) {
  S().updateSettings((st) => ({ favorites: st.favorites.filter((f) => f.path !== path) }));
}

export function renameFavorite(path: string) {
  const fav = S().settings.favorites.find((f) => f.path === path);
  if (!fav) return;
  S().set({
    dialog: {
      title: "お気に入りの名前",
      input: { value: fav.name },
      confirmLabel: "変更",
      onConfirm: (name) =>
        name.trim() && S().updateSettings((st) => ({ favorites: st.favorites.map((f) => (f.path === path ? { ...f, name: name.trim() } : f)) })),
    },
  });
}

export function moveFavorite(from: number, to: number) {
  S().updateSettings((st) => {
    const favorites = [...st.favorites];
    const [it] = favorites.splice(from, 1);
    favorites.splice(to > from ? to - 1 : to, 0, it);
    return { favorites };
  });
}

/* ---------- favorite folders and the sidebar ---------- */

export function toggleSidebarFold(id: string) {
  S().updateSettings((st) => ({
    sidebarCollapsed: st.sidebarCollapsed.includes(id) ? st.sidebarCollapsed.filter((x) => x !== id) : [...st.sidebarCollapsed, id],
  }));
}

/** Moves a sidebar group up (-1) or down (+1). */
export function moveSidebarGroup(id: string, step: -1 | 1) {
  S().updateSettings((st) => {
    const order = sidebarOrderOf(st);
    const i = order.indexOf(id);
    const j = i + step;
    if (i < 0 || j < 0 || j >= order.length) return {};
    [order[i], order[j]] = [order[j], order[i]];
    return { sidebarOrder: order };
  });
}

export function hideSidebarGroup(id: string, hidden: boolean) {
  S().updateSettings((st) => ({ sidebarHidden: hidden ? [...new Set([...st.sidebarHidden, id])] : st.sidebarHidden.filter((x) => x !== id) }));
}

const cleanGroupName = (n: string) => n.replace(/[\\/]/g, "／").trim();
const inGroup = (g: string | undefined, path: string) => !!g && (g === path || g.startsWith(path + "/"));

/** A new folder in the favorites (inside `parent`, "" = top level). */
export function newFavoriteGroup(parent: string) {
  S().set({
    dialog: {
      title: parent ? `「${parent.split("/").pop()}」にフォルダを作成` : "お気に入りにフォルダを作成",
      input: { value: "", placeholder: "フォルダ名" },
      confirmLabel: "作成",
      onConfirm: (name) => {
        const n = cleanGroupName(name);
        if (!n) return;
        const path = parent ? `${parent}/${n}` : n;
        S().updateSettings((st) => ({ favoriteGroups: st.favoriteGroups.includes(path) ? st.favoriteGroups : [...st.favoriteGroups, path] }));
      },
    },
  });
}

export function renameFavoriteGroup(path: string) {
  const cut = path.lastIndexOf("/");
  const parent = cut < 0 ? "" : path.slice(0, cut);
  S().set({
    dialog: {
      title: "フォルダの名前",
      input: { value: path.slice(cut + 1) },
      confirmLabel: "変更",
      onConfirm: (name) => {
        const n = cleanGroupName(name);
        if (!n) return;
        const to = parent ? `${parent}/${n}` : n;
        const re = (g: string) => (inGroup(g, path) ? to + g.slice(path.length) : g);
        S().updateSettings((st) => ({
          favoriteGroups: [...new Set(st.favoriteGroups.map(re))],
          favorites: st.favorites.map((f) => (inGroup(f.group, path) ? { ...f, group: re(f.group!) } : f)),
          sidebarCollapsed: st.sidebarCollapsed.map((c) => (c.startsWith("fg:") ? `fg:${re(c.slice(3))}` : c)),
        }));
      },
    },
  });
}

/** Removes a folder; what was in it moves up one level. */
export function removeFavoriteGroup(path: string) {
  const cut = path.lastIndexOf("/");
  const parent = cut < 0 ? "" : path.slice(0, cut);
  const up = (g: string) => (parent ? parent + g.slice(path.length) : g.slice(path.length + 1));
  S().updateSettings((st) => ({
    favoriteGroups: [...new Set(st.favoriteGroups.filter((g) => g !== path).map((g) => (inGroup(g, path) ? up(g) : g)))],
    favorites: st.favorites.map((f) => (inGroup(f.group, path) ? { ...f, group: up(f.group!) || undefined } : f)),
  }));
}

export function setFavoriteGroup(path: string, group: string | undefined) {
  S().updateSettings((st) => ({ favorites: st.favorites.map((f) => (f.path === path ? { ...f, group: group || undefined } : f)) }));
}

/** Menu of the folders to move a favorite into. */
export function pickFavoriteGroup(path: string, x = 200, y = 120) {
  const st = S();
  const fav = st.settings.favorites.find((f) => f.path === path);
  const groups = [...new Set([...st.settings.favoriteGroups, ...st.settings.favorites.map((f) => f.group).filter((g): g is string => !!g)])].sort();
  if (!groups.length) return newFavoriteGroupWith(path);
  const items = [
    { label: `${!fav?.group ? "✓ " : "　"}（いちばん上）`, run: () => setFavoriteGroup(path, undefined) },
    ...groups.map((g) => ({ label: `${fav?.group === g ? "✓ " : "　"}${g.replace(/\//g, " › ")}`, run: () => setFavoriteGroup(path, g) })),
    null,
    { label: "新しいフォルダを作って移動…", run: () => newFavoriteGroupWith(path) },
  ];
  st.set({ menu: { x, y, items } });
}

function newFavoriteGroupWith(favPath: string) {
  S().set({
    dialog: {
      title: "フォルダを作って移動",
      input: { value: "", placeholder: "フォルダ名（「仕事/顧客」のように / で入れ子）" },
      confirmLabel: "作成して移動",
      onConfirm: (name) => {
        const g = name.split("/").map(cleanGroupName).filter(Boolean).join("/");
        if (!g) return;
        S().updateSettings((st) => ({ favoriteGroups: st.favoriteGroups.includes(g) ? st.favoriteGroups : [...st.favoriteGroups, g] }));
        setFavoriteGroup(favPath, g);
      },
    },
  });
}

/* ---------- network ---------- */

/** Asks for a server's address. With `editing` (a saved server's URL), the saved entry is changed in place. */
export function connectDialog(prefill = "", editing?: string) {
  S().set({
    dialog: {
      title: editing ? "アドレスを編集" : "サーバへ接続",
      message: "NAS やファイルサーバ（SMB・AFP・NFS・WebDAV・SFTP）のアドレスを入力してください。ログインが必要なときは OS の画面で入力でき、パスワードは" + (isMac ? "キーチェーン" : "資格情報マネージャー") + "に保存できます（SFTP は SSH の鍵を使い、パスワードは保存しません）。",
      input: { value: prefill, placeholder: isMac ? "smb://nas.local/share" : "\\\\NAS\\share", hint: "例: smb://192.168.1.10/share 、 \\\\NAS\\share 、 sftp://user@server/home/user 、 WebDAV は https://cloud.example.com/remote.php/dav/files/me" },
      checkbox: editing ? undefined : { label: "サイドバーの「ネットワーク」に保存", checked: true },
      confirmLabel: "接続",
      onConfirm: (url, save) => {
        if (editing) updateServerUrl(editing, url.trim());
        void connectTo(url, !editing && save);
      },
    },
  });
}

const serverNameOf = (url: string) => url.replace(/^\w+:\/\//, "").replace(/\\\\/g, "");

/** A saved server's address changed: the entry keeps its place (and its name, unless that was just the old address). */
function updateServerUrl(from: string, to: string) {
  if (!to || to === from) return;
  S().updateSettings((st) => {
    // Already saved under the new address: the edited entry just goes away.
    if (st.servers.some((x) => x.url === to)) return { servers: st.servers.filter((x) => x.url !== from) };
    return {
      servers: st.servers.map((x) => (x.url === from ? { name: x.name === serverNameOf(from) ? serverNameOf(to) : x.name, url: to } : x)),
    };
  });
}

/** Moves a saved server to another place in the list (`to` counts before the move, as with favorites). */
export function moveServer(from: number, to: number) {
  S().updateSettings((st) => {
    const servers = [...st.servers];
    if (!servers[from]) return {};
    const [it] = servers.splice(from, 1);
    servers.splice(Math.max(0, Math.min(to > from ? to - 1 : to, servers.length)), 0, it);
    return { servers };
  });
}

export async function connectTo(url: string, save = false) {
  const s = S();
  const target = url.trim();
  if (!target) return;
  if (save && !s.settings.servers.some((x) => x.url === target)) {
    s.updateSettings((st) => ({ servers: [...st.servers, { name: serverNameOf(target), url: target }] }));
  }
  // SFTP is spoken by Folio itself: nothing to mount, the folder is just opened.
  if (isSftp(target)) return void (await s.navigate(s.activePane, target));
  const busy = s.toast({ kind: "info", text: `${target} に接続中…`, sticky: true });
  try {
    const path = await api.connectServer(target);
    s.dismissToast(busy);
    await s.reloadPlaces();
    if (path) {
      const root = mountRoot(path);
      if (root) s.updateSettings((st) => ({ remotes: { ...st.remotes, [root]: target } }));
      await s.navigate(s.activePane, path);
    }
  } catch (e) {
    s.dismissToast(busy);
    s.toast({ kind: "error", text: errText(e) });
  }
}

/** Ejects a drive (or disconnects a network share) shown under 場所 in the sidebar. */
export async function ejectVolume(path: string, name: string) {
  const s = S();
  const root = /[\\/]$/.test(path) ? path : path + (path.includes("\\") ? "\\" : "/");
  const inside = (p: string) => samePath(p, path) || pathKey(p).startsWith(pathKey(root));
  const tabs = s.panes.flatMap((p) => p.tabs).filter((t) => inside(t.path));
  // A folder being watched keeps the drive busy (Windows refuses to eject it): stop watching
  // first. Refreshing afterwards watches again, or marks the tab offline once the drive is gone.
  await Promise.all(tabs.map((t) => api.unwatchDir(t.id)));
  const busy = s.toast({ kind: "info", text: `${name} を取り出し中…`, sticky: true });
  try {
    await api.ejectVolume(path);
    s.toast({ kind: "success", text: `${name} を取り出しました` });
  } catch (e) {
    s.toast({ kind: "error", text: errText(e) });
  } finally {
    s.dismissToast(busy);
    await s.reloadPlaces();
    await Promise.all(tabs.map((t) => S().refresh(t.id)));
  }
}

export function renameServer(url: string) {
  const server = S().settings.servers.find((x) => x.url === url);
  if (!server) return;
  S().set({
    dialog: {
      title: "サーバの名前",
      input: { value: server.name },
      confirmLabel: "変更",
      onConfirm: (name) =>
        name.trim() && S().updateSettings((st) => ({ servers: st.servers.map((x) => (x.url === url ? { ...x, name: name.trim() } : x)) })),
    },
  });
}

export function removeServer(url: string) {
  S().updateSettings((st) => ({ servers: st.servers.filter((x) => x.url !== url) }));
}

/** Re-mount the share a tab was showing, then reload it. */
export async function reconnect(tabId: string) {
  const s = S();
  const tab = s.findTab(tabId);
  if (!tab) return;
  const url = remoteUrl(tab.path, s.settings.remotes);
  if (!url) {
    // Not a known network share (e.g. a USB drive): just try again.
    await s.refresh(tabId);
    if (S().findTab(tabId)?.offline) s.toast({ kind: "error", text: "まだ開けません。ドライブやネットワークの接続を確認してください" });
    return;
  }
  const busy = s.toast({ kind: "info", text: `${url} に再接続中…`, sticky: true });
  try {
    await api.connectServer(url);
  } catch (e) {
    s.toast({ kind: "error", text: errText(e) });
  } finally {
    s.dismissToast(busy);
  }
  await s.reloadPlaces();
  await s.refresh(tabId);
}

export function leaveOffline(tabId: string) {
  const s = S();
  const pi = s.paneOf(tabId);
  const t = s.findTab(tabId);
  if (pi < 0 || !t) return;
  s.patchTab(tabId, { pinned: false });
  void s.navigate(pi, s.home);
}


/* ---------- opened from outside (default file manager, command line) ---------- */

/** Folders open in a new tab (or the tab already showing them); files are shown in their folder. */
export async function openExternal() {
  const all = await api.takePendingOpens();
  // From the launcher: a command for the terminal.
  all.filter((p) => p.startsWith("folio://shell?")).forEach((p) => {
    const q = new URLSearchParams(p.slice("folio://shell?".length));
    runInTerminal(q.get("cmd") ?? "", q.get("close") === "1");
  });
  // Search results sent from the quick search window open as a tab.
  all.filter((p) => p.startsWith("folio://") && !p.startsWith("folio://shell?")).forEach((p) => S().newTab(S().activePane, p));
  const paths = all.filter((p) => !p.startsWith("folio://"));
  if (!paths.length) return;
  const dirs = await api.dirsOf(paths);
  const s = S();
  paths.forEach((p, i) => {
    const isDir = dirs[i] === p;
    const existing = s.panes[s.activePane].tabs.findIndex((t) => samePath(t.path, dirs[i]));
    if (isDir && existing >= 0) return s.activateTab(s.activePane, existing);
    s.newTab(s.activePane, dirs[i], isDir ? undefined : p.split(/[\\/]/).pop());
  });
}

/* ---------- batch rename, folder sizes ---------- */

export function openBatchRename() {
  const paths = selection();
  if (!paths.length) return;
  // One item selected: the whole folder is usually what's meant… but only if nothing is marked.
  const { tab } = current();
  const all = paths.length === 1 && !tab.marked.length ? visibleEntries(tab, S().settings).map((e) => e.path) : paths;
  S().set({ batchRename: all });
}

export async function applyBatchRename(items: { from: string; to: string }[]) {
  const s = S();
  try {
    const done = await api.renameBatch(items);
    s.set({ batchRename: null });
    if (done.length) {
      const op = recordUndo("一括リネーム", [{ t: "rename", pairs: done.map(([from, to]) => ({ from, to })) }]);
      s.toast({ kind: "success", text: `${done.length} 項目の名前を変更しました`, action: undoButton(op) });
    }
    refreshPath(current().tab.path);
  } catch (e) {
    await failed(errText(e), items.map((i) => i.from), () => void applyBatchRename(items));
  }
}

/** Sizes of the selected folders (or every folder here when none is selected). */
export async function computeDirSizes() {
  const { s, tab } = current();
  const vis = visibleEntries(tab, s.settings);
  const marked = tab.marked.length ? new Set(tab.marked) : null;
  const dirs = vis.filter((e) => e.isDir && (!marked || marked.has(e.path)));
  if (!dirs.length) return s.toast({ kind: "info", text: "フォルダがありません" });
  const busy = s.toast({ kind: "info", text: `${dirs.length} 個のフォルダのサイズを計算中…`, sticky: true });
  const sizes: Record<string, number> = { ...(tab.dirSizes ?? {}) };
  let next = 0;
  // A few at a time: in parallel, but not so many that a NAS chokes.
  const worker = async () => {
    while (next < dirs.length) {
      const d = dirs[next++];
      const r = await api.dirSize(d.path).catch(() => null);
      if (r) sizes[d.path] = r.bytes;
      const t = S().findTab(tab.id);
      if (t?.listing && t.path === tab.path) S().patchTab(tab.id, { dirSizes: { ...sizes }, listing: withSizes(t.listing, { ...sizes }) });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, dirs.length) }, worker));
  s.dismissToast(busy);
  s.toast({ kind: "success", text: "フォルダのサイズを計算しました（サイズ順に並べ替えられます）" });
}

/** The files of a folder and all its subfolders as one list. */
const FLAT = "folio://flat?";
const flatUrl = (root: string, hidden: boolean) => FLAT + new URLSearchParams({ root, ...(hidden ? { hidden: "1" } : {}) });
/** The folder a flat view is of; null for anything else. */
export const flatRoot = (path: string) => (path.startsWith(FLAT) ? new URLSearchParams(path.slice(FLAT.length)).get("root") : null);

/** Folders that can be shown flat (and flat views, to go back): not zip contents, servers over SFTP or searches. */
export const canFlat = (path: string) => !!flatRoot(path) || !(path.startsWith("folio://") || inZip(path) || isSftp(path));

/** v f: everything below this folder in one list, or back to the folder. */
export function toggleFlat() {
  const { s, tab, entry } = current();
  const root = flatRoot(tab.path);
  if (root) {
    const focus = entry && samePath(dirOf(entry.path), root) ? entry.name : undefined;
    return void s.navigate(s.activePane, root, { here: true, focus });
  }
  if (!canFlat(tab.path)) return void s.toast({ kind: "info", text: "この PC やネットワーク上のフォルダで使えます" });
  void s.navigate(s.activePane, flatUrl(tab.path, s.settings.showHidden), { here: true });
}

export function toggleGrid() {
  const { tab } = current();
  setTabView(tab.id, tab.view === "grid" ? "list" : "grid");
}

export function toggleColumns() {
  const { tab } = current();
  setTabView(tab.id, tab.view === "columns" ? "list" : "columns");
}

/** Search results and tag views are not real folders: nothing can be created or pasted there. */
export function realFolder(): string | null {
  const { s, tab } = current();
  if (inZip(tab.path)) {
    s.toast({ kind: "info", text: "zip の中には作成・貼り付けできません" });
    return null;
  }
  if (!tab.path.startsWith("folio://")) return tab.path;
  s.toast({ kind: "info", text: "検索結果やタグの一覧には作成・貼り付けできません" });
  return null;
}

/** Runs a slow task, telling the user if it takes more than a moment. */
async function busy<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t = setTimeout(() => S().toast({ kind: "info", text: `${label}中…` }), 500);
  try {
    return await fn();
  } finally {
    clearTimeout(t);
  }
}

/** A path inside a zip file being browsed like a folder. */
export const inZip = (path: string) => /\.zip[\\/]/i.test(path) || (/\.zip$/i.test(path) && S().panes.some((p) => p.tabs.some((t) => t.path === path)));
const isZipFile = (e: Entry) => !e.isDir && e.ext === "zip";
/** Archives "extract here" understands: zip, tar, tar.gz / tgz, 7z. */
export const isArchiveFile = (e: Entry) => !e.isDir && (/^(zip|tar|tgz|7z)$/.test(e.ext) || /\.tar\.gz$/i.test(e.name));

/** Items inside a zip can only be copied out or opened. */
function zipReadOnly(paths: string[]) {
  if (!paths.some((p) => /\.zip[\\/]/i.test(p))) return false;
  S().toast({ kind: "info", text: "zip の中の項目はコピー（取り出し）と表示だけできます" });
  return true;
}

/** Passwords that worked, until Folio is closed. */
const passwords = new Map<string, string>();

/** Reads an archive, asking for its password when it has one. Undefined: given up. */
async function withPassword<T>(path: string, fn: (password?: string) => Promise<T>): Promise<T | undefined> {
  const archive = path.match(/^.*?\.zip(?=[\\/])/i)?.[0] ?? path;
  let password = passwords.get(archive);
  for (;;) {
    try {
      const r = await fn(password);
      if (password) passwords.set(archive, password);
      return r;
    } catch (e) {
      const why = errText(e);
      if (why !== "password-needed" && why !== "password-wrong") throw e;
      passwords.delete(archive);
      const typed = await new Promise<string | null>((done) =>
        S().set({
          dialog: {
            title: "パスワードを入力してください",
            message: why === "password-wrong" ? `「${nameOf(archive)}」のパスワードが違うか、ファイルが壊れています` : `「${nameOf(archive)}」はパスワードで保護されています`,
            input: { value: "" },
            password: true,
            confirmLabel: "開く",
            onConfirm: (v) => done(v),
            onCancel: () => done(null),
          },
        }),
      );
      if (typed === null) return undefined;
      password = typed;
    }
  }
}

/** Something couldn't be done to files. On Windows, when programs have them open: which ones, and
 * a way to try again. */
async function failed(text: string, paths: string[], retry: () => void) {
  const real = paths.filter((p) => !p.startsWith("folio://") && !isSftp(p));
  if (isWindows && real.length) {
    const who = await api.whoUses(real).catch(() => []);
    if (who.length) return S().set({ inUse: { paths: real, text, who, retry } });
  }
  S().toast({ kind: "error", text });
}

/** The selection, when it is of files on this computer. */
function localSelection(): string[] {
  const paths = selection();
  if (!paths.some((p) => p.startsWith("folio://") || isSftp(p) || /\.zip[\\/]/i.test(p)) && current().tab.path !== "folio://trash") return paths;
  S().toast({ kind: "info", text: "このパソコンにあるファイルで使えます（zip の中・サーバー・ゴミ箱では使えません）" });
  return [];
}

export function showInUse() {
  const paths = localSelection();
  if (paths.length) S().set({ inUse: { paths } });
}

export function showAttrs() {
  const paths = localSelection();
  if (!paths.length) return;
  const dirs = new Set(current().tab.listing?.entries.filter((e) => e.isDir).map((e) => e.path));
  S().set({ attrsOf: { paths, folders: paths.some((p) => dirs.has(p)) } });
}

export function zipCreateLocked() {
  const paths = selection();
  if (!paths.length || zipReadOnly(paths) || !realFolder()) return;
  S().set({ zipLock: { name: zipName(paths), onConfirm: (name, password, strong) => void zipCreate({ paths, name, password, strong }) } });
}

const zipName = (paths: string[]) => `${paths.length === 1 ? nameOf(paths[0]).replace(/\.[^.]+$/, "") || nameOf(paths[0]) : "アーカイブ"}.zip`;

/** Compresses the selection into a zip next to it. */
export async function zipCreate(locked?: { paths: string[]; name: string; password: string; strong: boolean }) {
  const { s, tab } = current();
  const paths = locked?.paths ?? selection();
  if (!paths.length || zipReadOnly(paths) || !realFolder()) return;
  const name = locked ? locked.name.replace(/[\\/:*?"<>|]/g, "_").replace(/(\.zip)?$/i, ".zip") : zipName(paths);
  const sep = tab.path.includes("\\") ? "\\" : "/";
  try {
    const out = await busy("圧縮", () => api.zipCreate(paths, `${tab.path.replace(/[\\/]$/, "")}${sep}${name}`, locked?.password, locked?.strong));
    s.toast({ kind: "success", text: `${nameOf(out)} を作りました` });
    recordCreated("圧縮", [out]);
    await s.refresh(tab.id);
    s.patchTab(tab.id, { restoreName: nameOf(out) });
  } catch (e) {
    s.toast({ kind: "error", text: `圧縮できません: ${errText(e)}` });
  }
}

/** Extracts the selected zip files next to them. */
export async function zipExtractHere() {
  const { s, tab } = current();
  const zips = (tab.listing?.entries ?? []).filter((e) => selection().includes(e.path) && isArchiveFile(e));
  if (!zips.length) return s.toast({ kind: "info", text: "zip・tar・tar.gz・7z ファイルを選んでください" });
  for (const z of zips) {
    try {
      const out = await withPassword(z.path, (p) => busy(`${z.name} を展開`, () => api.zipExtractHere(z.path, p)));
      if (!out) continue;
      recordCreated("展開", [out]);
      s.toast({ kind: "success", text: `${nameOf(out)} に展開しました` });
    } catch (e) {
      s.toast({ kind: "error", text: `展開できません: ${errText(e)}` });
    }
  }
  void s.refresh(tab.id);
}

/** Copy / move the selection to a folder chosen from a list (other panes, favourites, recent). */
export function transferTo(move: boolean) {
  const paths = selection();
  if (!paths.length) return;
  if (move && zipReadOnly(paths)) return;
  S().set({
    folderPicker: {
      move,
      names: paths.map(nameOf),
      onPick: (dest: string) => void transfer(paths, dest, move).then(() => clearMarks()),
    },
  });
}

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp|tiff?|heic|heif)$/i;

/** Convert / shrink the selected images (dialog). */
export function imageBatch() {
  const paths = selection().filter((p) => IMAGE_EXT.test(p) && !/\.zip[\\/]/i.test(p));
  if (!paths.length) return S().toast({ kind: "info", text: "画像ファイルを選んでください" });
  S().set({ imageBatch: paths });
}

/** Photos by date: the selected pictures, or every picture here when one or none is selected. */
export function photoOrganize() {
  const { s, tab } = current();
  if (!realFolder()) return;
  const images = (tab.listing?.entries ?? []).filter((e) => !e.isDir && IMAGE_EXT.test(e.name));
  const picked = selection().filter((p) => IMAGE_EXT.test(p));
  const paths = picked.length > 1 ? picked : images.map((e) => e.path);
  if (!paths.length) return s.toast({ kind: "info", text: "このフォルダに写真がありません" });
  s.set({ photoOrganize: paths });
}

/** Joins the selected PDFs, in the order they were marked, into one file here. */
export function pdfMerge() {
  const { s, tab } = current();
  const paths = selection().filter((p) => /\.pdf$/i.test(p) && !/\.zip[\\/]/i.test(p));
  if (paths.length < 2) return s.toast({ kind: "info", text: "結合する PDF を 2 つ以上マークしてください（マークした順に結合します）" });
  if (!realFolder()) return;
  s.set({
    dialog: {
      title: `${paths.length} 個の PDF を結合`,
      message: paths.map(nameOf).join(" → "),
      input: { value: "結合.pdf", placeholder: "ファイル名" },
      confirmLabel: "結合",
      onConfirm: (name) => {
        const file = name.trim().replace(/(\.pdf)?$/i, ".pdf");
        const sep = tab.path.includes("\\") ? "\\" : "/";
        void busy("結合", () => api.pdfMerge(paths, `${tab.path.replace(/[\\/]$/, "")}${sep}${file}`))
          .then(async (out) => {
            recordCreated("PDF の結合", [out]);
            s.toast({ kind: "success", text: `${nameOf(out)} を作りました` });
            await s.refresh(tab.id);
            s.patchTab(tab.id, { restoreName: nameOf(out) });
          })
          .catch((e) => s.toast({ kind: "error", text: `結合できません: ${errText(e)}` }));
      },
    },
  });
}

/** u o: where the item under the cursor came from. */
export function showOrigin() {
  const { s, entry } = current();
  if (!entry || isSftp(entry.path) || entry.path.startsWith("folio://") || inZip(entry.path)) return s.toast({ kind: "info", text: "この PC やネットワーク上のファイルで使えます" });
  s.set({ originOf: entry.path });
}
