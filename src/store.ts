import { create } from "zustand";
import { api, errText } from "./api";
import { toAccelerator } from "./platform";
import { loadVisits, recordVisit } from "./frecency";
import { applyAppearance, DEFAULT_SETTINGS, mergeSettings } from "./settings";
import type { FileSide } from "./compareFiles";
import type { Dialog, FolderView, Layout, Listing, MenuItemDef, Pane, Place, RulePlanItem, Server, Settings, SortKey, Tab, TabGroup, Toast, ViewMode } from "./types";
import { visibleEntries } from "./view";

const PANE_COUNT = 4;

export const paneCount = (l: Layout) => (l === "single" ? 1 : l === "quad" ? 4 : 2);

const uid = () => crypto.randomUUID();

interface SavedTab {
  path: string;
  history?: string[];
  histIndex?: number;
  sort?: { key: SortKey; asc: boolean };
  pinned?: boolean;
  cursorName?: string;
  group?: string;
  view?: ViewMode;
  inherit?: FolderView;
}
interface SavedSession {
  layout: Layout;
  activePane: number;
  panes: { active: number; tabs: SavedTab[]; groups?: TabGroup[] }[];
}

function panesFrom(saved: SavedSession | null, home: string): Pane[] {
  return Array.from({ length: PANE_COUNT }, (_, i) => {
    const sp = saved?.panes?.[i];
    const tabs = sp?.tabs?.length ? sp.tabs.map((t) => makeTab(t.path, t)) : [makeTab(home)];
    const groups = (sp?.groups ?? []).filter((g) => tabs.some((t) => t.group === g.id));
    for (const t of tabs) if (t.group && !groups.some((g) => g.id === t.group)) t.group = undefined;
    return { id: uid(), tabs, groups, active: Math.max(0, Math.min(sp?.active ?? 0, tabs.length - 1)) };
  });
}

function makeTab(path: string, saved?: Partial<SavedTab>): Tab {
  const history = saved?.history?.length ? saved.history : [path];
  return {
    id: uid(),
    path,
    listing: null,
    loading: false, // tabs not on screen are read when first shown
    error: null,
    history,
    histIndex: Math.min(saved?.histIndex ?? history.length - 1, history.length - 1),
    cursor: 0,
    anchor: 0,
    marked: [],
    filter: "",
    sort: saved?.sort ?? { key: "name", asc: true },
    renaming: null,
    editingPath: false,
    polled: false,
    pinned: saved?.pinned ?? false,
    group: saved?.group,
    view: saved?.view === "list" ? undefined : saved?.view,
    inherit: saved?.inherit,
    offline: false,
    restoreName: saved?.cursorName,
  };
}

interface NavOpts {
  /** Add to back/forward history (false for back/forward themselves). */
  history?: boolean;
  /** Put the cursor on this entry after loading, e.g. the folder we came up from. */
  focus?: string;
  /** Same folder reloaded: keep cursor, filter and marks. */
  keep?: boolean;
  /** First load of a tab (session restore or a new tab). */
  initial?: boolean;
  /** Stay in this tab even when the folder is open in another one, so Back comes here again. */
  here?: boolean;
  /** Already tried to reconnect the share this folder is on: don't try again. */
  reconnected?: boolean;
}

interface State {
  ready: boolean;
  home: string;
  places: Place[];
  discovered: Server[];
  panes: Pane[];
  layout: Layout;
  activePane: number;
  settings: Settings;
  clipboard: { mode: "copy" | "cut"; paths: string[] } | null;
  /** The OS clipboard has files (copied in Explorer, a Remote Desktop session…). */
  osFiles: boolean;
  closedTabs: string[];
  toasts: Toast[];
  paletteOpen: boolean;
  /** The shortcut sheet over the window ("?"). */
  keysOpen: boolean;
  /** "jump": the palette lists folders you go to often (g j). */
  paletteMode: "all" | "jump";
  settingsOpen: string | null;
  /** Text in the search field of the settings. */
  settingsQuery: string;
  searchOpen: boolean;
  /** Paths being renamed in the batch rename dialog. */
  batchRename: string[] | null;
  pendingKeys: string;
  filterFocus: string | null;
  menu: { x: number; y: number; items: (MenuItemDef | null)[]; /** Opened with the keyboard: the first item is chosen. */ keyboard?: boolean } | null;
  dialog: Dialog | null;
  /** Choosing where to copy / move to. */
  folderPicker: { move: boolean; names: string[]; onPick: (path: string) => void } | null;
  imageBatch: string[] | null;
  /** "Organize photos by date" dialog: the files. */
  photoOrganize: string[] | null;
  /** Rules dry run waiting for confirmation. */
  rulesPlan: RulePlanItem[] | null;
  /** The rule whose "auto" is turned on once `rulesPlan` (what it would trash now) is confirmed. */
  rulesAutoFor: string | null;
  /** Checksum dialog: the files. */
  hashes: string[] | null;
  /** What has these open. `text`: what went wrong; `retry`: does it again. */
  inUse: { paths: string[]; text?: string; who?: import("./api").FileUser[]; retry?: () => void } | null;
  /** Whose dates and attributes are shown. */
  attrsOf: { paths: string[]; folders: boolean } | null;
  /** Asking for the password of a new zip. */
  zipLock: { name: string; onConfirm: (name: string, password: string, strong: boolean) => void } | null;
  historyOpen: boolean;
  /** The two files being compared. */
  fileDiff: [FileSide, FileSide] | null;
  /** The list of repositories. */
  gitRepos: boolean;
  /** The Git changes on show, as they were when opened. */
  gitView: (import("./api").GitChanges & { /** Its history is shown. */ file?: string; /** To be applied. */ patch?: string; /** Who wrote its lines. */ blame?: string }) | null;
  /** Goes up when more is known about photos and videos (media.ts). */
  mediaVersion: number;
  /** The file whose origin is shown. */
  originOf: string | null;
  /** Large preview of the item under the cursor (follows the cursor while open). */
  previewModal: boolean;
  drag: { x: number; y: number; label: string; copy: boolean; ok: boolean; inBar?: boolean; op?: "move" | "copy"; onto?: string } | null;
  /** A tab being dragged over the tab bars: where it would land (the bars show it there already). */
  tabDrag: { from: { pane: number; index: number }; tab: Tab; to: { pane: number; index: number; group: string | null } | null } | null;
  /** The tab group whose name-and-colour bubble is open. */
  groupEditor: { pane: number; group: string } | null;

  init(): Promise<void>;
  /** Replace all panes and tabs with a saved arrangement (workspaces). */
  loadSession(saved: unknown): void;
  tab(paneIdx?: number): Tab;
  findTab(id: string): Tab | undefined;
  paneOf(id: string): number;
  patchTab(id: string, patch: Partial<Tab> | ((t: Tab) => Partial<Tab>)): void;
  navigate(paneIdx: number, path: string, opts?: NavOpts): Promise<void>;
  refresh(tabId: string): Promise<void>;
  setActivePane(i: number): void;
  setLayout(l: Layout): void;
  /** Opens `path` in a new tab, or shows the tab of that pane already showing it (unless `duplicate`). */
  newTab(paneIdx?: number, path?: string, focusName?: string, duplicate?: boolean): void;
  /** Shows another tab of the pane that already shows `path` (instead of opening it twice). */
  showOpenTab(paneIdx: number, path: string, focusName?: string): boolean;
  closeTab(paneIdx: number, tabIdx: number): void;
  closeOtherTabs(paneIdx: number, tabIdx: number): void;
  activateTab(paneIdx: number, tabIdx: number): void;
  /** `group`: the group the tab ends up in (null = none); left out, it is worked out from the neighbours. */
  moveTab(fromPane: number, fromIdx: number, toPane: number, toIdx: number, group?: string | null): void;
  togglePin(paneIdx: number, tabIdx: number): void;
  reopenTab(): void;
  updateSettings(patch: Partial<Settings> | ((s: Settings) => Partial<Settings>)): void;
  reloadPlaces(): Promise<void>;
  toast(t: Omit<Toast, "id">): number;
  dismissToast(id: number): void;
  set(p: Partial<State>): void;
}

/** Same folder: trailing separators ignored, and case too on Windows. */
const winPaths = navigator.userAgent.includes("Windows");
const normPath = (p: string) => {
  const t = p.length > 1 && !/^[a-zA-Z]:[\\/]$/.test(p) ? p.replace(/[\\/]+$/, "") : p;
  return winPaths ? t.toLowerCase() : t;
};
export const samePath = (a: string, b: string) => normPath(a) === normPath(b);
/** Key of a folder in settings.folderViews. */
export const viewKey = normPath;

/** Tab groups that still have tabs (a group goes away with its last tab). */
export function pruneGroups(p: Pane): Pane {
  const groups = p.groups.filter((g) => p.tabs.some((t) => t.group === g.id));
  return groups.length === p.groups.length ? p : { ...p, groups };
}

/** A server wants a password before this folder can be read (SFTP): ask, then call `retry`. */
let authNeeded: ((url: string, retry: () => void) => void) | null = null;
export const onAuthNeeded = (f: typeof authNeeded) => void (authNeeded = f);

/** Run after a tab reloads its folder (actions.ts reads folders opened in place again). */
let afterReload: ((tabId: string) => void) | null = null;
export const onTabReloaded = (f: (tabId: string) => void) => void (afterReload = f);

let toastSeq = 0;

export const useStore = create<State>((set, get) => ({
  ready: false,
  home: "/",
  places: [],
  discovered: [],
  panes: [],
  layout: "cols",
  activePane: 0,
  settings: DEFAULT_SETTINGS,
  clipboard: null,
  osFiles: false,
  closedTabs: [],
  toasts: [],
  paletteOpen: false,
  keysOpen: false,
  paletteMode: "all",
  settingsOpen: null,
  settingsQuery: "",
  searchOpen: false,
  batchRename: null,
  pendingKeys: "",
  filterFocus: null,
  menu: null,
  dialog: null,
  folderPicker: null,
  imageBatch: null,
  photoOrganize: null,
  rulesPlan: null,
  rulesAutoFor: null,
  hashes: null,
  inUse: null,
  attrsOf: null,
  zipLock: null,
  historyOpen: false,
  fileDiff: null,
  gitView: null,
  gitRepos: false,
  mediaVersion: 0,
  originOf: null,
  previewModal: false,
  drag: null,
  tabDrag: null,
  groupEditor: null,

  set: (p) => set(p),

  async init() {
    const [home, places, rawSettings, rawSession] = await Promise.all([
      api.homeDir(),
      api.places(),
      api.loadJson("settings").catch(() => null),
      api.loadJson("session").catch(() => null),
      loadVisits(),
    ]);
    const settings: Settings = mergeSettings(parse(rawSettings) as Partial<Settings>);
    const saved = settings.startup === "restore" ? (parse(rawSession) as SavedSession | null) : null;
    applyAppearance(settings);

    const panes = panesFrom(saved, home);
    set({
      home,
      places,
      settings,
      panes,
      layout: saved?.layout ?? "cols",
      activePane: Math.min(saved?.activePane ?? 0, PANE_COUNT - 1),
      ready: true,
    });
    // Only tabs on screen are read now; the rest load when first shown (restoring many tabs,
    // some on a NAS, no longer slows down start-up).
    loadShownTabs();
    useStore.subscribe((st, prev) => {
      if (st.panes !== prev.panes || st.layout !== prev.layout) loadShownTabs();
    });
    configureSearch(settings);
    applyHotkey(settings);
    applySnapKeys(settings);
    void api.discoverServers().then((d) => set({ discovered: d.map((s) => ({ name: s.name, url: s.url })) }));
  },

  loadSession(raw) {
    const saved = raw as SavedSession;
    const s = get();
    s.panes.forEach((p) => p.tabs.forEach((t) => void api.unwatchDir(t.id)));
    set({ panes: panesFrom(saved, s.home), layout: saved.layout ?? s.layout, activePane: Math.min(saved.activePane ?? 0, PANE_COUNT - 1) });
  },

  tab(paneIdx) {
    const s = get();
    const pane = s.panes[paneIdx ?? s.activePane];
    return pane.tabs[pane.active];
  },

  findTab(id) {
    for (const p of get().panes) for (const t of p.tabs) if (t.id === id) return t;
  },

  paneOf(id) {
    return get().panes.findIndex((p) => p.tabs.some((t) => t.id === id));
  },

  patchTab(id, patch) {
    set((s) => ({
      panes: s.panes.map((p) =>
        p.tabs.some((t) => t.id === id)
          ? { ...p, tabs: p.tabs.map((t) => (t.id === id ? { ...t, ...(typeof patch === "function" ? patch(t) : patch) } : t)) }
          : p,
      ),
    }));
  },

  showOpenTab(paneIdx, path, focusName) {
    const s = get();
    const pane = s.panes[paneIdx];
    if (!pane) return false;
    const i = pane.tabs.findIndex((t, j) => j !== pane.active && samePath(t.path, path));
    if (i < 0) return false;
    const t = pane.tabs[i];
    const at = focusName ? visibleEntries(t, s.settings).findIndex((e) => e.name === focusName) : -1;
    set({ activePane: paneIdx, panes: s.panes.map((p, k) => (k === paneIdx ? { ...p, active: i } : p)) });
    if (at >= 0) s.patchTab(t.id, { cursor: at, anchor: at });
    return true;
  },

  async navigate(paneIdx, path, opts = {}) {
    const s = get();
    const tab = s.tab(paneIdx);
    // Already open in another tab of this pane: show that one rather than a second copy.
    if (!opts.here && !opts.keep && !opts.initial && !samePath(path, tab.path) && s.showOpenTab(paneIdx, path, opts.focus)) return;
    // A pinned tab stays where it is: going elsewhere opens a new tab (like Tablacus' tab lock).
    if (tab.pinned && s.settings.pinnedOpensNewTab && opts.history !== false && !opts.keep && path !== tab.path) {
      s.newTab(paneIdx, path);
      return;
    }
    await loadInto(tab.id, path, opts);
  },

  async refresh(tabId) {
    const t = get().findTab(tabId);
    if (t) await loadInto(tabId, t.path, { history: false, keep: true });
  },

  setActivePane(i) {
    if (i < paneCount(get().layout) && i !== get().activePane) set({ activePane: i });
  },

  setLayout(layout) {
    set((s) => ({ layout, activePane: Math.min(s.activePane, paneCount(layout) - 1) }));
  },

  newTab(paneIdx, path, focusName, duplicate) {
    const s = get();
    const pi = paneIdx ?? s.activePane;
    if (path && !duplicate && (samePath(path, s.tab(pi).path) ? false : s.showOpenTab(pi, path, focusName))) return;
    const t = makeTab(path ?? s.tab(pi).path, { cursorName: focusName });
    set({
      activePane: pi,
      panes: s.panes.map((p, i) => {
        if (i !== pi) return p;
        const at = p.active + 1;
        const tabs = [...p.tabs];
        // It opens right after the tab in front: in a group, it joins it, so the group's tabs stay together.
        tabs.splice(at, 0, p.tabs[p.active]?.group ? { ...t, group: p.tabs[p.active].group } : t);
        return { ...p, tabs, active: at };
      }),
    });
    void loadInto(t.id, t.path, { initial: true });
  },

  closeTab(paneIdx, tabIdx) {
    const s = get();
    const pane = s.panes[paneIdx];
    const closing = pane.tabs[tabIdx];
    if (!closing) return;
    if (closing.pinned) {
      s.toast({ kind: "info", text: "ピン留めしたタブは閉じられません。先にピン留めを外してください" });
      return;
    }
    void api.unwatchDir(closing.id);
    if (pane.tabs.length === 1) {
      void s.navigate(paneIdx, s.home);
      return;
    }
    const tabs = pane.tabs.filter((_, i) => i !== tabIdx);
    const active =
      tabIdx < pane.active ? pane.active - 1 : tabIdx === pane.active ? Math.min(tabIdx, tabs.length - 1) : pane.active;
    set({
      closedTabs: [...s.closedTabs.slice(-29), closing.path],
      panes: s.panes.map((p, i) => (i === paneIdx ? pruneGroups({ ...p, tabs, active }) : p)),
    });
  },

  closeOtherTabs(paneIdx, tabIdx) {
    const s = get();
    const pane = s.panes[paneIdx];
    const keep = pane.tabs.filter((t, i) => i === tabIdx || t.pinned);
    pane.tabs.filter((t) => !keep.includes(t)).forEach((t) => void api.unwatchDir(t.id));
    set({
      panes: s.panes.map((p, i) => (i === paneIdx ? pruneGroups({ ...p, tabs: keep, active: keep.indexOf(pane.tabs[tabIdx]) }) : p)),
    });
  },

  activateTab(paneIdx, tabIdx) {
    set((s) => ({ activePane: paneIdx, panes: s.panes.map((p, i) => (i === paneIdx ? { ...p, active: tabIdx } : p)) }));
  },

  moveTab(fromPane, fromIdx, toPane, toIdx, wanted) {
    const s = get();
    const tab = s.panes[fromPane].tabs[fromIdx];
    if (!tab) return;
    if (fromPane !== toPane && s.panes[fromPane].tabs.length === 1) return; // keep at least one tab
    const srcActiveId = s.panes[fromPane].tabs[s.panes[fromPane].active].id;
    const panes = s.panes.map((p) => ({ ...p, tabs: [...p.tabs] }));
    panes[fromPane].tabs.splice(fromIdx, 1);
    let idx = toIdx;
    if (fromPane === toPane && fromIdx < toIdx) idx--;
    idx = Math.max(0, Math.min(idx, panes[toPane].tabs.length));
    // Groups are per pane and their tabs sit together: a tab dropped between two tabs of a group
    // joins it; one dropped away from its own group leaves it.
    const left = panes[toPane].tabs[idx - 1]?.group;
    const right = panes[toPane].tabs[idx]?.group;
    const group =
      wanted !== undefined
        ? wanted ?? undefined
        : left && left === right ? left : fromPane === toPane && tab.group && (left === tab.group || right === tab.group) ? tab.group : undefined;
    panes[toPane].tabs.splice(idx, 0, group === tab.group ? tab : { ...tab, group });
    panes[fromPane] = pruneGroups(panes[fromPane]);
    panes[toPane] = pruneGroups(panes[toPane]);
    if (fromPane !== toPane) {
      const keep = panes[fromPane].tabs.findIndex((t) => t.id === srcActiveId);
      panes[fromPane].active = keep >= 0 ? keep : Math.min(fromIdx, panes[fromPane].tabs.length - 1);
    }
    panes[toPane].active = idx;
    set({ panes, activePane: toPane });
  },

  togglePin(paneIdx, tabIdx) {
    const s = get();
    const pane = s.panes[paneIdx];
    if (!pane.tabs[tabIdx]) return;
    // The tab keeps its place: pinning only locks it.
    const tabs = pane.tabs.map((t, i) => (i === tabIdx ? { ...t, pinned: !t.pinned } : t));
    set({ panes: s.panes.map((p, i) => (i === paneIdx ? { ...p, tabs } : p)) });
  },

  reopenTab() {
    const s = get();
    const path = s.closedTabs.at(-1);
    if (!path) return;
    set({ closedTabs: s.closedTabs.slice(0, -1) });
    s.newTab(s.activePane, path);
  },

  updateSettings(patch) {
    const s = get();
    const settings = { ...s.settings, ...(typeof patch === "function" ? patch(s.settings) : patch) };
    const searchChanged = (["searchEnabled", "searchRoots", "searchExcludes", "searchHidden"] as const).some(
      (k) => JSON.stringify(settings[k]) !== JSON.stringify(s.settings[k]),
    );
    set({ settings });
    if (searchChanged) configureSearch(settings);
    if (settings.quickHotkey !== s.settings.quickHotkey) applyHotkey(settings);
    if (settings.winSnap !== s.settings.winSnap || settings.winSnapKeys !== s.settings.winSnapKeys) applySnapKeys(settings);
    applyAppearance(settings);
    save("settings", settings, 200);
  },

  async reloadPlaces() {
    set({ places: await api.places() });
  },

  toast(t) {
    const id = ++toastSeq;
    set((s) => ({ toasts: [...s.toasts.slice(-4), { ...t, id }] }));
    // A toast with a button (元に戻す…) stays long enough to reach it.
    if (!t.sticky) setTimeout(() => get().dismissToast(id), t.kind === "error" || t.action ? 6500 : 3200);
    return id;
  },

  dismissToast(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },
}));

/** Register the global quick-search shortcut. The dev build leaves it to the installed app. */
export function applyHotkey(s: Settings) {
  if (import.meta.env.DEV) return;
  api.setQuickHotkey(toAccelerator(s.quickHotkey)).catch((e) => useStore.getState().toast({ kind: "error", text: String(e) }));
}

/** Registers the window snapping shortcuts (none when off). Skipped in the dev build, like the quick hotkey. */
export function applySnapKeys(s: Settings) {
  if (import.meta.env.DEV) return;
  const map = s.winSnap ? Object.fromEntries(Object.entries(s.winSnapKeys).filter(([, k]) => k).map(([a, k]) => [a, toAccelerator(k)])) : {};
  void api.winmgmtSetHotkeys(map).then((errs) => {
    if (errs.length) useStore.getState().toast({ kind: "error", text: `ウインドウ整列のショートカットを登録できません: ${errs.map((e) => e.accel).join("、")}（ほかのアプリが使っている可能性があります）` });
  });
}

/** (Re)build the search index in the background (or empty it when search is off). */
export function configureSearch(s: Settings) {
  if (s.searchEnabled) void api.searchConfigure(s.searchRoots, s.searchExcludes, s.searchHidden);
  else void api.searchConfigure(["\u0000"], [], false); // no valid roots = empty index
}

function parse(raw: string | null) {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/* ---------- loading folders ---------- */

/** Folder sizes computed earlier, put into the listing so the size column and sort use them. */
export function withSizes(listing: Listing, sizes: Record<string, number>): Listing {
  return { ...listing, entries: listing.entries.map((e) => (e.isDir && sizes[e.path] !== undefined ? { ...e, size: sizes[e.path] } : e)) };
}

/** Loads tabs that are on screen but have never been read. */
const requested = new Set<string>();
function loadShownTabs() {
  const s = useStore.getState();
  for (const p of s.panes.slice(0, paneCount(s.layout))) {
    const t = p.tabs[p.active];
    // (New tabs start with loading: true, so "already asked for" is tracked separately.)
    if (t && !t.listing && !requested.has(t.id)) {
      requested.add(t.id);
      void loadInto(t.id, t.path, { initial: true });
    }
  }
}

/** Whether the main window is on screen (it stays alive, hidden, while Folio is resident). */
let shown = true;
const dirty = new Set<string>();
export function setWindowShown(v: boolean) {
  shown = v;
  if (v) {
    // Catch up on folders that changed while hidden.
    const ids = [...dirty];
    dirty.clear();
    ids.forEach((id) => void useStore.getState().refresh(id));
  }
}
export const windowShown = () => shown && !document.hidden;
/** A watched folder changed: reload now, or once the window is shown again. */
export function onFolderChanged(tabId: string) {
  if (windowShown()) void useStore.getState().refresh(tabId);
  else dirty.add(tabId);
}

const inflight = new Set<string>();

/** The share a network path lives on: /Volumes/<name> on macOS, \\host\share on Windows. */
export function mountRoot(path: string): string | null {
  const mac = path.match(/^\/Volumes\/[^/]+/);
  if (mac) return mac[0];
  const unc = path.match(/^\\\\[^\\]+\\[^\\]+/);
  return unc ? unc[0] : null;
}

/**
 * The server address to reconnect the share `path` is on: the one learnt when it was opened,
 * or on Windows the UNC share itself. Undefined for local folders and unknown mounts.
 */
export function remoteUrl(path: string, remotes: Record<string, string>): string | undefined {
  const root = mountRoot(path);
  if (!root) return undefined;
  return remotes[root] ?? (root.startsWith("\\\\") ? root : undefined);
}

/**
 * A folder on a network share couldn't be opened: if the share itself is gone, connect it again
 * (the OS asks for a login when needed). Returns the folder to retry, or null when not worth it.
 */
async function reconnectFor(path: string): Promise<string | null> {
  const root = mountRoot(path);
  const url = remoteUrl(path, useStore.getState().settings.remotes);
  if (!root || !url) return null;
  // The share is still mounted (the folder is missing, or access is denied): reconnecting won't
  // help. (Only checked for /Volumes/…, which answers at once; on Windows reading an unreachable
  // \\server\share waits for a timeout, while connecting one already connected returns at once.)
  if (root.startsWith("/") && (await api.listDir(root).then(() => true, () => false))) return null;
  const { toast, dismissToast, reloadPlaces } = useStore.getState();
  const busy = toast({ kind: "info", text: `${url} に再接続中…`, sticky: true });
  try {
    const mounted = await api.connectServer(url);
    // macOS may mount it under another name this time (e.g. /Volumes/share-1).
    const now = mounted ? mountRoot(mounted) : null;
    return now && now !== root ? now + path.slice(root.length) : path;
  } finally {
    dismissToast(busy);
    void reloadPlaces();
  }
}

const asked = new Set<string>();
/** Remember which server a mounted share comes from, so it can be reconnected later. */
async function learnRemote(path: string) {
  const root = mountRoot(path);
  if (!root || asked.has(root)) return;
  asked.add(root);
  const url = await api.mountSource(path).catch(() => null);
  const st = useStore.getState();
  if (url && st.settings.remotes[root] !== url) st.updateSettings((s) => ({ remotes: { ...s.remotes, [root]: url } }));
}

/**
 * Sort and view for a tab arriving at `path`: the folder's remembered ones (the tab's own are
 * kept aside), or the tab's own back when it leaves such folders. Undefined: nothing changes.
 */
function folderViewFor(path: string, settings: Settings): ((t: Tab) => Partial<Tab>) | undefined {
  if (path.startsWith("folio://")) return undefined;
  const fv = settings.rememberFolderViews ? settings.folderViews[viewKey(path)] : undefined;
  return (t: Tab) => {
    if (fv) return { inherit: t.inherit ?? { sort: t.sort, view: t.view ?? "list" }, sort: fv.sort, view: fv.view === "list" ? undefined : fv.view };
    if (t.inherit) return { inherit: undefined, sort: t.inherit.sort, view: t.inherit.view === "list" ? undefined : t.inherit.view };
    return {};
  };
}

async function loadInto(tabId: string, path: string, opts: NavOpts) {
  requested.add(tabId);
  const { patchTab, findTab, toast } = useStore.getState();
  const before = findTab(tabId);
  if (!before) return;
  if (opts.keep && inflight.has(tabId)) return; // a slow (network) reload is still running
  inflight.add(tabId);
  if (!opts.keep) patchTab(tabId, { loading: true });
  try {
    const listing = await api.listDir(path);
    const st = useStore.getState();
    const before = findTab(tabId);
    const wasOffline = before?.offline ?? false;
    // "Reconnected" only when the folder that couldn't be read is back, not when going elsewhere.
    const cameBack = wasOffline && !!before && samePath(before.path, listing.path);
    patchTab(tabId, (t) => {
      const pushHistory = !opts.initial && !opts.keep && opts.history !== false && listing.path !== t.path;
      const history = pushHistory ? [...t.history.slice(0, t.histIndex + 1), listing.path].slice(-100) : t.history;
      // Leaving a location: remember the item under the cursor for back / forward.
      let leftAt = t.leftAt;
      const leaving = listing.path !== t.path && t.listing ? visibleEntries(t, st.settings)[t.cursor]?.path : undefined;
      if (leaving) {
        const keep = new Set(history);
        leftAt = Object.fromEntries(Object.entries(t.leftAt ?? {}).filter(([k]) => keep.has(k)));
        leftAt[t.path] = leaving;
      }
      const moved = listing.path !== t.path && !opts.keep;
      const views = moved ? folderViewFor(listing.path, st.settings)?.(t) : undefined;
      const next: Tab = {
        ...t,
        ...(views ?? {}),
        path: listing.path,
        listing: t.dirSizes && listing.path === t.path ? withSizes(listing, t.dirSizes) : listing,
        dirSizes: listing.path === t.path ? t.dirSizes : undefined,
        compare: listing.path === t.path ? t.compare : undefined,
        compareInside: listing.path === t.path ? t.compareInside : undefined,
        usage: listing.path === t.path ? t.usage : undefined,
        news: listing.path === t.path ? t.news : undefined,
        suggest: listing.path === t.path ? t.suggest : undefined,
        suggestMove: listing.path === t.path ? t.suggestMove : undefined,
        loading: false,
        error: null,
        offline: false,
        history,
        histIndex: pushHistory ? history.length - 1 : t.histIndex,
        leftAt,
      };
      if (opts.keep && t.listing) {
        // Same folder reloaded: keep the cursor on the same item and drop marks that vanished.
        const prevPath = visibleEntries(t, st.settings)[t.cursor]?.path;
        const names = new Set(listing.entries.map((e) => e.path));
        // (Items inside folders opened in place are checked when those are read again.)
        next.marked = t.marked.filter((p) => names.has(p) || Object.keys(t.expanded ?? {}).some((d) => p.startsWith(d)));
        const vis = visibleEntries(next, st.settings);
        const idx = vis.findIndex((e) => e.path === prevPath);
        next.cursor = idx >= 0 ? idx : Math.min(t.cursor, Math.max(vis.length - 1, 0));
      } else {
        next.filter = "";
        next.marked = [];
        if (listing.path !== t.path) next.expanded = undefined;
        next.renaming = null;
        const vis = visibleEntries(next, st.settings);
        const want = opts.focus ?? t.restoreName;
        const was = opts.history === false ? t.leftAt?.[listing.path] : undefined;
        next.cursor = Math.max(0, want ? vis.findIndex((e) => e.name === want) : was ? vis.findIndex((e) => e.path === was) : 0);
        next.anchor = next.cursor;
        next.restoreName = undefined;
      }
      return next;
    });
    if (opts.keep) afterReload?.(tabId);
    if (cameBack) toast({ kind: "success", text: `再接続しました: ${listing.path}` });
    if (!opts.keep && !opts.initial && st.settings.frecency) recordVisit(listing.path);
    // (Re)start watching: needed for a new folder and after a connection came back.
    // (A server over SFTP can't be watched: sftp.ts checks the shown folders every few seconds.)
    // (The trash view watches the OS trash folders, a flat view all its subfolders; other folio://
    // views aren't watched.)
    const flat = listing.path.startsWith("folio://flat?");
    if ((!opts.keep || wasOffline) && (!listing.path.startsWith("folio://") || flat || listing.path === "folio://trash") && !/^sftp:\/\//i.test(listing.path)) {
      const watched = await api.watchDir(tabId, listing.path);
      // (Reading every subfolder again every few seconds would be too much for a NAS.)
      patchTab(tabId, { polled: !watched && !flat });
    }
    void learnRemote(listing.path);
  } catch (e) {
    const t = findTab(tabId);
    if (errText(e).startsWith("SFTP_AUTH|") && authNeeded) {
      patchTab(tabId, { loading: false });
      authNeeded(path, () => void loadInto(tabId, path, opts));
      return;
    }
    if (opts.keep || opts.initial) {
      // The folder this tab shows can't be read right now (NAS offline, drive unplugged…).
      // Keep the tab on it with the last listing; it recovers on reload / reconnect.
      if (t && !t.offline && !opts.initial) toast({ kind: "error", text: `接続が切れました: ${t.path}` });
      patchTab(tabId, { loading: false, offline: true, error: errText(e) });
      void api.unwatchDir(tabId);
    } else {
      // A favorite / tag / path on a share that is disconnected: connect it again and retry once.
      if (!opts.reconnected) {
        let retry: string | null = null;
        try {
          retry = await reconnectFor(path);
        } catch (re) {
          patchTab(tabId, { loading: false });
          toast({ kind: "error", text: errText(re) });
          return;
        }
        if (retry) {
          inflight.delete(tabId);
          return void (await loadInto(tabId, retry, { ...opts, reconnected: true }));
        }
      }
      // Going to a new folder failed: stay where we are.
      patchTab(tabId, { loading: false });
      toast({ kind: "error", text: errText(e) });
    }
  } finally {
    inflight.delete(tabId);
  }
}

/* ---------- persistence (files in the app config folder) ---------- */

const timers: Record<string, number> = {};
const pending: Record<string, unknown> = {};
export function save(name: string, data: unknown, delay: number) {
  pending[name] = data;
  clearTimeout(timers[name]);
  timers[name] = window.setTimeout(() => void flush(name), delay);
}
async function flush(name: string) {
  if (!(name in pending)) return;
  const data = pending[name];
  delete pending[name];
  await api.saveJson(name, JSON.stringify(data)).catch((e) => console.warn("save failed", name, e));
}
/** Write anything not yet saved; called when the window closes. */
export async function flushAll() {
  saveSession();
  await Promise.all(Object.keys(pending).map(flush));
}

export const sessionOfState = (s: State): SavedSession => sessionOf(s);

function sessionOf(s: State): SavedSession {
  return {
    layout: s.layout,
    activePane: s.activePane,
    panes: s.panes.map((p) => ({
      active: p.active,
      tabs: p.tabs.map((t) => ({
        path: t.path,
        history: t.history.slice(-50),
        histIndex: Math.max(0, t.histIndex - Math.max(0, t.history.length - 50)),
        sort: t.sort,
        pinned: t.pinned,
        cursorName: t.listing ? visibleEntries(t, s.settings)[t.cursor]?.name : t.restoreName,
        group: t.group,
        view: t.view,
        inherit: t.inherit,
      })),
      groups: p.groups,
    })),
  };
}

function saveSession() {
  const s = useStore.getState();
  if (s.ready) pending.session = sessionOf(s);
}

let lastSession = "";
useStore.subscribe((s, prev) => {
  if (!s.ready || (s.panes === prev.panes && s.layout === prev.layout && s.activePane === prev.activePane)) return;
  clearTimeout(timers.sessionCheck);
  timers.sessionCheck = window.setTimeout(() => {
    const session = sessionOf(useStore.getState());
    const json = JSON.stringify(session);
    if (json !== lastSession) {
      lastSession = json;
      save("session", session, 0);
    }
  }, 300);
});
