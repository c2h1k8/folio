/**
 * Drag & drop inside Folio, done with mouse events instead of HTML5 drag & drop:
 * HTML5 DnD is unreliable in the system WebViews (and off on Windows while the app accepts
 * file drops from other apps). Drop targets are marked in the DOM with data-drop attributes:
 *   data-drop="folder" data-path=…      files go into this folder
 *   data-drop="tab" data-pane data-index data-path   a tab (files go into its folder; tabs reorder)
 *   data-drop="tabbar" data-pane         end of a tab bar
 *   data-drop="tabgroup" data-pane data-group   a tab group's label (tabs join the group)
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
    if (t.drop === "tab" || t.drop === "tabbar" || t.drop === "tabgroup") return true;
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

type TabSlot = { pane: number; index: number; group: string | null };

/**
 * Where a dragged tab lands in the tab bar under the mouse. While dragging, the bars already show
 * the tab there and the others slide aside, so this measures the bar's layout (offsetLeft, which
 * ignores those slide animations) rather than what is under the pointer:
 *  - the left / right half of a tab puts it before / after that tab, in that tab's group, so it can
 *    join a group at either end;
 *  - a group's label: its left half puts the tab just before the group, outside it; its right half
 *    puts it into the group, at the front (at the end when the group is folded);
 *  - the empty start of the bar: first, outside every group;
 *  - over the dragged tab itself, or a gap between tabs: stays where it is;
 *  - the empty end of the bar: last, outside every group.
 * `null`: not over a tab bar (or the tab can't go there).
 */
function tabBarSlot(p: { pane: number; index: number }, x: number, y: number, current: TabSlot | null): TabSlot | null {
  const bar = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>(".tabbar");
  if (!bar) return null;
  const s = S();
  const pi = Number(bar.dataset.pane);
  const pane = s.panes[pi];
  if (!pane) return null;
  if (pi !== p.pane && s.panes[p.pane].tabs.length === 1) return null; // a pane keeps one tab
  const bx = bar.getBoundingClientRect().left - bar.scrollLeft;
  let firstLeft = Infinity;
  let lastRight = -Infinity;
  for (const el of bar.querySelectorAll<HTMLElement>("[data-drop='tab'], [data-drop='tabgroup']")) {
    const left = bx + el.offsetLeft;
    const right = left + el.offsetWidth;
    firstLeft = Math.min(firstLeft, left);
    lastRight = Math.max(lastRight, right);
    if (x < left || x >= right) continue;
    if (el.dataset.drop === "tabgroup") {
      const g = pane.groups.find((x) => x.id === el.dataset.group);
      if (!g) return current;
      let first = -1;
      let last = -1;
      pane.tabs.forEach((t, i) => t.group === g.id && (first < 0 && (first = i), (last = i)));
      // Left half: before the group, outside it (the only way there when the group starts the bar).
      if (x < left + el.offsetWidth / 2) return { pane: pi, index: first, group: null };
      return { pane: pi, index: g.collapsed ? last + 1 : first, group: g.id };
    }
    if (el.dataset.dragging !== undefined) return current;
    const i = Number(el.dataset.index);
    return { pane: pi, index: x < left + el.offsetWidth / 2 ? i : i + 1, group: pane.tabs[i]?.group ?? null };
  }
  if (x >= lastRight) return { pane: pi, index: pane.tabs.length, group: null };
  if (x < firstLeft) return { pane: pi, index: 0, group: null };
  return current?.pane === pi ? current : null;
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
  let slot: TabSlot | null = null;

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
    // A tab moved over the tab bars: the bars show it where it would land.
    if (p.kind === "tab" && !wantsCopy(ev)) {
      slot = tabBarSlot(p, ev.clientX, ev.clientY, slot);
      if (slot) {
        hover(null);
        const prev = S().tabDrag?.to;
        if (prev?.pane !== slot.pane || prev.index !== slot.index || prev.group !== slot.group) {
          S().set({ tabDrag: { from: { pane: p.pane, index: p.index }, tab: S().panes[p.pane].tabs[p.index], to: slot } });
        }
        S().set({ drag: { x: ev.clientX, y: ev.clientY, label: labelOf(p), copy: false, ok: true, inBar: true } });
        return;
      }
    } else slot = null;
    if (S().tabDrag) S().set({ tabDrag: null });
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
      if (p.kind === "tab" && slot && !wantsCopy(ev)) S().moveTab(p.pane, p.index, slot.pane, slot.index, slot.group);
      else {
        const t = targetAt(ev.clientX, ev.clientY);
        if (accepts(p, t)) drop(p, t!, wantsCopy(ev));
      }
    }
    cleanup();
  };
  const cleanup = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up, true);
    document.body.classList.remove("dragging");
    hover(null);
    spring(null);
    S().set({ drag: null, tabDrag: null });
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
