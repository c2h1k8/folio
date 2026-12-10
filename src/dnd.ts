/**
 * Drag & drop inside Folio, done with mouse events instead of HTML5 drag & drop:
 * HTML5 DnD is unreliable in the system WebViews (and off on Windows while the app accepts
 * file drops from other apps). Drop targets are marked in the DOM with data-drop attributes:
 *   data-drop="folder" data-path=…      files go into this folder
 *   data-drop="tab" data-pane data-index data-path   a tab (files go into its folder; tabs reorder)
 *   data-drop="tabbar" data-pane         end of a tab bar
 *   data-drop="fav" data-index           a favorite (favorites reorder; folders are added here)
 *   data-drop="favs"                     the favorites list
 *   data-drop="favgroup" data-group      a folder in the favorites
 * Files dragged in from Finder / Explorer arrive through Tauri's drag-drop event and use the
 * same targets.
 */
import { getCurrentWebview } from "@tauri-apps/api/webview";
import * as A from "./actions";
import * as O from "./organize";
import { api } from "./api";
import { isMac } from "./platform";
import { useStore } from "./store";

export type DragPayload =
  | { kind: "files"; paths: string[] }
  | { kind: "tab"; pane: number; index: number; label: string }
  | { kind: "fav"; index: number; label: string };

interface Target {
  el: HTMLElement;
  drop: string;
  path?: string;
  pane?: number;
  index?: number;
  group?: string;
}

const S = () => useStore.getState();
let hovered: HTMLElement | null = null;
let suppressClick = false;

function targetAt(x: number, y: number): Target | null {
  const el = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>("[data-drop]");
  if (!el) return null;
  const d = el.dataset;
  return {
    el,
    drop: d.drop!,
    path: d.path,
    pane: d.pane !== undefined ? Number(d.pane) : undefined,
    index: d.index !== undefined ? Number(d.index) : undefined,
    group: d.group,
  };
}

function accepts(p: DragPayload | "external", t: Target | null): boolean {
  if (!t) return false;
  if (p === "external" || p.kind === "files") {
    if (t.drop === "folder" || t.drop === "tab") return !!t.path && (p === "external" || !p.paths.includes(t.path));
    if (t.drop === "tag") return true;
    return t.drop === "fav" || t.drop === "favs" || t.drop === "favgroup";
  }
  if (p.kind === "tab") {
    if (t.drop === "tab" || t.drop === "tabbar") return true;
    // A tab's folder can be added to the favorites or tagged, if it is a real folder.
    return !!tabFolder(p) && (t.drop === "fav" || t.drop === "favs" || t.drop === "favgroup" || t.drop === "tag");
  }
  return t.drop === "fav" || t.drop === "favs" || t.drop === "favgroup";
}

function hover(el: HTMLElement | null) {
  if (hovered === el) return;
  hovered?.classList.remove("drop-hover");
  hovered = el;
  el?.classList.add("drop-hover");
}

/* Spring-loaded folders: hold dragged files over a folder (or a tab) and it opens, so they can be
   dropped deeper without letting go. */
let springEl: HTMLElement | null = null;
let springTimer: number | undefined;
const SPRING_MS = 750;

function spring(t: Target | null) {
  const el = t && S().settings.springLoad && springable(t) ? t.el : null;
  if (el === springEl) return;
  clearTimeout(springTimer);
  springEl?.classList.remove("spring");
  springEl = el;
  if (!el || !t) return;
  el.classList.add("spring");
  springTimer = window.setTimeout(() => {
    el.classList.remove("spring");
    springEl = null;
    springOpen(t);
  }, SPRING_MS);
}

/** A folder other than the one already open under the mouse, or a tab not in front. */
function springable(t: Target) {
  if (t.drop === "tab") {
    const pane = S().panes[t.pane!];
    return !!pane && pane.active !== t.index;
  }
  return t.drop === "folder" && !!t.path && !t.el.matches(".flist-scroll, .col-main");
}

function springOpen(t: Target) {
  const s = S();
  if (t.drop === "tab") return s.activateTab(t.pane!, t.index!);
  const pane = t.el.closest<HTMLElement>("[data-pane-index]")?.dataset.paneIndex;
  const pi = pane !== undefined ? Number(pane) : s.activePane;
  s.setActivePane(pi);
  void s.navigate(pi, t.path!);
}

const wantsCopy = (e: { altKey: boolean; ctrlKey: boolean }) => e.altKey || (!isMac && e.ctrlKey);

/** Call from onMouseDown; the drag starts once the mouse has moved a few pixels. */
export function beginDrag(e: React.MouseEvent, payload: () => DragPayload | null) {
  if (e.button !== 0) return;
  const start = { x: e.clientX, y: e.clientY };
  let p: DragPayload | null = null;

  const move = (ev: MouseEvent) => {
    if (!p) {
      if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 6) return;
      p = payload();
      if (!p) return cleanup();
      document.body.classList.add("dragging");
    }
    // Files dragged to the window's edge: continue as an OS drag into other apps.
    if (p.kind === "files" && S().settings.dragOut && atEdge(ev)) {
      const real = p.paths.filter((x) => !x.startsWith("folio://") && !/\.zip[\\/]/i.test(x));
      const move = !wantsCopy(ev) && ev.shiftKey;
      cleanup();
      if (real.length) void api.dragOut(real, move);
      return;
    }
    const t = targetAt(ev.clientX, ev.clientY);
    const ok = accepts(p, t);
    hover(ok ? t!.el : null);
    spring(ok && p.kind === "files" ? t : null);
    S().set({ drag: { x: ev.clientX, y: ev.clientY, label: labelOf(p), copy: wantsCopy(ev), ok } });
  };
  const up = (ev: MouseEvent) => {
    if (p) {
      suppressClick = true;
      setTimeout(() => (suppressClick = false), 0);
      const t = targetAt(ev.clientX, ev.clientY);
      if (accepts(p, t)) drop(p, t!, wantsCopy(ev));
    }
    cleanup();
  };
  const cleanup = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up, true);
    document.body.classList.remove("dragging");
    hover(null);
    spring(null);
    S().set({ drag: null });
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up, true);
}

const atEdge = (ev: MouseEvent) => ev.clientX <= 2 || ev.clientY <= 2 || ev.clientX >= window.innerWidth - 3 || ev.clientY >= window.innerHeight - 3;

/** True right after a drag ended, so the click that follows mouseup is ignored. */
export const dragJustEnded = () => suppressClick;

function labelOf(p: DragPayload) {
  if (p.kind === "files") return p.paths.length === 1 ? p.paths[0].split(/[\\/]/).pop()! : `${p.paths.length} 項目`;
  return p.label;
}

function drop(p: DragPayload, t: Target, copy: boolean) {
  const s = S();
  if (p.kind === "files") {
    if (t.drop === "favgroup") return void addFolders(p.paths, undefined, t.group);
    if (t.drop === "fav" || t.drop === "favs") return void addFolders(p.paths, t.index, t.drop === "fav" ? s.settings.favorites[t.index!]?.group : undefined);
    // Dropped on a tag in the sidebar: tag the files.
    if (t.drop === "tag") {
      const tag = s.settings.tagDefs[t.index!];
      if (tag) void O.toggleTag(tag, p.paths, true);
      return;
    }
    // A plain drop moves (like Finder within a disk); Option / Ctrl copies.
    void A.dropInto(p.paths, t.path!, !copy);
  } else if (p.kind === "tab") {
    const folder = tabFolder(p);
    if (folder && t.drop === "favgroup") return A.addFavorite(folder, t.group);
    if (folder && (t.drop === "fav" || t.drop === "favs")) return void addFolders([folder], t.index, t.drop === "fav" ? s.settings.favorites[t.index!]?.group : undefined);
    if (folder && t.drop === "tag") {
      const tag = s.settings.tagDefs[t.index!];
      if (tag) void O.toggleTag(tag, [folder], true);
      return;
    }
    // Option / Ctrl: open the same folder there too (the tab stays where it was).
    if (copy) {
      const path = s.panes[p.pane].tabs[p.index]?.path;
      if (path) s.newTab(t.pane!, path, undefined, true);
      return;
    }
    if (t.drop === "tab") s.moveTab(p.pane, p.index, t.pane!, t.index!);
    else s.moveTab(p.pane, p.index, t.pane!, s.panes[t.pane!].tabs.length);
  } else {
    const fav = s.settings.favorites[p.index];
    if (!fav) return;
    // Into a folder, next to another favorite (and into its folder), or to the end of the top level.
    if (t.drop === "favgroup") return A.setFavoriteGroup(fav.path, t.group);
    const target = t.drop === "fav" ? s.settings.favorites[t.index!] : undefined;
    A.moveFavorite(p.index, t.drop === "fav" ? t.index! : s.settings.favorites.length);
    A.setFavoriteGroup(fav.path, target?.group);
  }
}

/** The folder a dragged tab shows, unless it is a search, a tag view, the inside of a zip and so on. */
function tabFolder(p: { pane: number; index: number }) {
  const path = S().panes[p.pane]?.tabs[p.index]?.path;
  return path && !path.startsWith("folio://") && !/\.zip([\\/]|$)/i.test(path) ? path : undefined;
}

async function addFolders(paths: string[], at?: number, group?: string) {
  // Only folders can be favorites; a file adds the folder it is in.
  const dirs = [...new Set(await api.dirsOf(paths))];
  const before = S().settings.favorites.length;
  dirs.forEach((d) => A.addFavorite(d, group));
  const added = S().settings.favorites.length - before;
  if (at !== undefined) for (let i = 0; i < added; i++) A.moveFavorite(before + i, at + i);
}

/** Files dragged in from Finder / Explorer / other apps. */
export function listenExternalDrops() {
  return getCurrentWebview().onDragDropEvent((event) => {
    const ev = event.payload;
    if (ev.type === "leave") {
      spring(null);
      return hover(null);
    }
    const x = ev.position.x / devicePixelRatio;
    const y = ev.position.y / devicePixelRatio;
    const t = targetAt(x, y);
    const ok = accepts("external", t);
    if (ev.type === "over" || ev.type === "enter") {
      spring(ok ? t : null);
      return hover(ok ? t!.el : null);
    }
    hover(null);
    spring(null);
    if (ev.type === "drop" && ok) {
      if (t!.drop === "favgroup") void addFolders(ev.paths, undefined, t!.group);
      else if (t!.drop === "fav" || t!.drop === "favs") void addFolders(ev.paths, t!.index);
      else void A.dropInto(ev.paths, t!.path!, false); // from another app: copy
    }
  });
}
