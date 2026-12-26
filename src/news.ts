/**
 * What changed in a folder since it was last looked at. A folder counts as looked at while it is
 * on screen and the window is in front; what Folio itself changed is no news.
 */
import { api } from "./api";
import { diffSeen, type Seen } from "./seen";
import { isSftp } from "./sftp";
import { paneCount, save, useStore } from "./store";
import type { Listing, News, Tab } from "./types";

const S = () => useStore.getState();
const MAX_FOLDERS = 300;
const MAX_ITEMS = 2000;
/** Marks come back when a folder is opened again within this time. */
const KEEP = 10 * 60e3;
/** After this long in another app, changed files are news too, not only new ones. */
const AWAY = 10 * 60e3;

let seen: Record<string, Seen> = {};
let loaded = false;
/** Marks of folders shown a moment ago. */
const recent = new Map<string, { news: News; left: number }>();
/** The tabs on screen (id + folder), with the listing last looked at. */
let shown = new Map<string, Listing>();
let away: number | null = document.hasFocus() ? null : Date.now();
let returning = false;

const skip = (p: string) => p.startsWith("folio://") || isSftp(p) || /\.zip([\\/]|$)/i.test(p);

function note(path: string, l: Listing) {
  const files = l.entries.filter((e) => !e.hidden);
  delete seen[path]; // (to the end: the oldest go first)
  if (files.length <= MAX_ITEMS) seen[path] = { at: Date.now(), items: Object.fromEntries(files.map((e) => [e.name, e.isDir ? 0 : [e.modified, e.size]])) };
  const all = Object.keys(seen);
  for (const p of all.slice(0, Math.max(0, all.length - MAX_FOLDERS))) delete seen[p];
  save("seen", seen, 5000);
}

/** Compares a folder that comes into view with how it was, and marks what is new. */
async function arrive(tabId: string, path: string, l: Listing, onlyNew: boolean) {
  const before = seen[path];
  note(path, l);
  const r = recent.get(path);
  let news = r && Date.now() - r.left < KEEP ? r.news : undefined;
  if (before) {
    const d = diffSeen(before, l.entries.filter((e) => !e.hidden));
    if (onlyNew) d.changed = [];
    if (d.added.length + d.changed.length + d.removed.length) {
      const own = new Set(await api.ownChanges(path, before.at).catch(() => []));
      const theirs = (list: string[]) => list.filter((n) => !own.has(n));
      const found = { since: before.at, added: theirs(d.added), changed: theirs(d.changed), removed: theirs(d.removed) };
      if (found.added.length + found.changed.length + found.removed.length) news = news ? merge(news, found) : found;
    }
  }
  const t = S().findTab(tabId);
  if (news && t?.path === path) S().patchTab(tabId, { news });
}

const merge = (a: News, b: News): News => {
  const added = [...new Set([...a.added, ...b.added])];
  return { since: a.since, added, changed: [...new Set([...a.changed, ...b.changed])].filter((n) => !added.includes(n)), removed: [...new Set([...a.removed, ...b.removed])].filter((n) => !added.includes(n)) };
};

function look() {
  const s = S();
  if (!loaded || !s.ready || !s.settings.showNews) return;
  const now = new Map<string, Listing>();
  for (const p of s.panes.slice(0, paneCount(s.layout))) {
    const t = p.tabs[p.active];
    if (!t?.listing || t.offline || t.path !== t.listing.path || skip(t.path)) continue;
    const key = `${t.id}|${t.path}`;
    const before = shown.get(key);
    if (away !== null || returning) {
      // Nobody is looking: compared once the window is in front again.
      if (before) now.set(key, before);
      continue;
    }
    now.set(key, t.listing);
    if (!before) void arrive(t.id, t.path, t.listing, false);
    else if (before !== t.listing) note(t.path, t.listing);
    if (t.news) recent.set(t.path, { news: t.news, left: Date.now() });
  }
  shown = now;
}

export async function watchNews() {
  seen = await api
    .loadJson("seen")
    .then((r) => (r ? JSON.parse(r) : {}))
    .catch(() => ({}));
  loaded = true;
  useStore.subscribe((s, prev) => {
    if (s.panes !== prev.panes || s.layout !== prev.layout || s.ready !== prev.ready) look();
  });
  window.addEventListener("blur", () => (away ??= Date.now()));
  window.addEventListener("focus", () => {
    if (away === null) return;
    const long = Date.now() - away > AWAY;
    away = null;
    returning = true;
    // (Folders that changed while the window was hidden are being read again.)
    setTimeout(() => {
      returning = false;
      const s = S();
      if (loaded && s.settings.showNews)
        for (const p of s.panes.slice(0, paneCount(s.layout))) {
          const t = p.tabs[p.active];
          const key = `${t?.id}|${t?.path}`;
          const before = shown.get(key);
          if (!t?.listing || !before || before === t.listing || t.offline) continue;
          shown.set(key, t.listing);
          void arrive(t.id, t.path, t.listing, !long);
        }
      look();
    }, 800);
  });
  look();
}

export function clearNews(tab: Tab) {
  recent.delete(tab.path);
  S().patchTab(tab.id, { news: undefined });
}

/** Marks the new (and changed) items, to copy or move them. */
export function markNews(tab: Tab, changed = true) {
  const n = tab.news;
  const want = new Set([...(n?.added ?? []), ...(changed ? (n?.changed ?? []) : [])]);
  const paths = tab.listing?.entries.filter((e) => want.has(e.name)).map((e) => e.path) ?? [];
  if (!paths.length) return void S().toast({ kind: "info", text: "前に見たときから、新しい項目や変わった項目はありません" });
  S().patchTab(tab.id, { marked: paths });
}
