/**
 * Organising: search results and tags shown like folders, saved searches, tags,
 * workspaces, comparing the two panes, Migemo filtering.
 */
import { api, errText } from "./api";
import { current, selection } from "./actions";
import { recordUndo } from "./undo";
import { runJob } from "./jobs";
import { paneCount, sessionOfState, useStore } from "./store";
import type { CompareState, SavedSearch, TagDef } from "./types";
import { setFilterMatcher } from "./view";

const S = () => useStore.getState();

/* ---------- views that look like folders ---------- */

export const isVirtual = (path: string) => path.startsWith("folio://");

export function searchUrl(q: { query: string; kind?: string; regex?: boolean; caseSensitive?: boolean; literal?: boolean; nameOnly?: boolean; title?: string }) {
  const p = new URLSearchParams({ q: q.query, kind: q.kind ?? "all" });
  if (q.regex) p.set("regex", "1");
  if (q.caseSensitive) p.set("case", "1");
  if (q.literal) p.set("literal", "1");
  if (q.nameOnly) p.set("nameonly", "1");
  if (S().settings.migemo) p.set("migemo", "1");
  if (q.title) p.set("title", q.title);
  return `folio://search?${p}`;
}
export const tagUrl = (name: string) => `folio://tag?${new URLSearchParams({ name })}`;

/** Search results as a tab, where every file operation works (Everything style). */
export function openSearchInPane(q: { query: string; kind?: string; regex?: boolean; caseSensitive?: boolean; literal?: boolean; nameOnly?: boolean }) {
  const s = S();
  s.set({ searchOpen: false });
  s.newTab(s.activePane, searchUrl(q));
}

export function saveSearch(q: SavedSearch) {
  S().updateSettings((st) => ({ savedSearches: [...st.savedSearches.filter((x) => x.name !== q.name), q] }));
  S().toast({ kind: "success", text: `「${q.name}」をサイドバーに保存しました` });
}

export function removeSavedSearch(name: string) {
  S().updateSettings((st) => ({ savedSearches: st.savedSearches.filter((x) => x.name !== name) }));
}

/* ---------- tags ---------- */

export async function toggleTag(tag: TagDef, paths = selection(), force?: boolean) {
  const s = S();
  if (!paths.length) return;
  const tab = current().tab;
  const byPath = new Map(tab.listing?.entries.map((e) => [e.path, e]));
  // Like Finder: if every selected item has the tag, remove it; otherwise add it.
  const on = force ?? !paths.every((p) => byPath.get(p)?.tags?.some((t) => t.name === tag.name));
  try {
    await api.setTag(paths, tag, on);
    recordUndo(on ? "タグを付ける" : "タグを外す", () => api.setTag(paths, tag, !on), () => api.setTag(paths, tag, on));
    s.toast({ kind: "success", text: `${paths.length} 項目${on ? "に" : "から"}「${tag.name}」${on ? "を付けました" : "を外しました"}` });
  } catch (e) {
    s.toast({ kind: "error", text: errText(e) });
  }
  // The folders on screen, and every tag view (also ones in background tabs).
  for (const p of s.panes)
    p.tabs.forEach((t, i) => {
      if (i === p.active || (t.listing && t.path.startsWith("folio://tag"))) void s.refresh(t.id);
    });
}

export const toggleTagN = (n: number) => () => {
  const t = S().settings.tagDefs[n];
  if (t) void toggleTag(t);
};

export function addTagDef(name: string, color: number) {
  S().updateSettings((st) => ({ tagDefs: [...st.tagDefs.filter((t) => t.name !== name), { name, color }] }));
}

/* ---------- workspaces ---------- */

export function saveWorkspace() {
  S().set({
    dialog: {
      title: "ワークスペースとして保存",
      message: "今のタブとペインの並びに名前を付けて保存します",
      input: { value: "", placeholder: "例: 案件A" },
      confirmLabel: "保存",
      onConfirm: (name?: string) => {
        if (!name?.trim()) return;
        const session = sessionOfState(S());
        S().updateSettings((st) => ({ workspaces: [...st.workspaces.filter((w) => w.name !== name), { name: name.trim(), session }] }));
        S().toast({ kind: "success", text: `ワークスペース「${name}」を保存しました` });
      },
    },
  });
}

export function openWorkspace(name: string) {
  const w = S().settings.workspaces.find((x) => x.name === name);
  if (!w) return;
  S().loadSession(w.session);
  S().toast({ kind: "info", text: `ワークスペース「${name}」` });
}

export function removeWorkspace(name: string) {
  S().updateSettings((st) => ({ workspaces: st.workspaces.filter((w) => w.name !== name) }));
}

/* ---------- compare / sync the two panes ---------- */

function otherPaneIdx() {
  const s = S();
  const n = paneCount(s.layout);
  if (n < 2) return null;
  return s.activePane === 0 ? 1 : s.activePane === 1 ? 0 : s.activePane === 2 ? 3 : 2;
}

/** Marks what differs between this folder and the other pane's (by name, size and date). */
/** `hint`: the keys for what can be done next (from commands.ts, which imports this file). */
export function compare(hint = "") {
  const s = S();
  const o = otherPaneIdx();
  if (o === null) return s.toast({ kind: "info", text: "分割表示にすると、左右のフォルダを比較できます" });
  const a = s.tab();
  const b = s.tab(o);
  if (!a.listing || !b.listing) return;
  const left = new Map(a.listing.entries.map((e) => [e.name.normalize("NFC"), e]));
  const right = new Map(b.listing.entries.map((e) => [e.name.normalize("NFC"), e]));
  const state = (x: typeof a.listing.entries[number], y?: typeof x): CompareState => {
    if (!y) return "only";
    if (x.isDir && y.isDir) return "same";
    // 2 s tolerance: FAT / SMB store times coarsely.
    if (Math.abs(x.modified - y.modified) < 2000) return x.size === y.size ? "same" : "differ";
    return x.modified > y.modified ? "newer" : "older";
  };
  const ca: Record<string, CompareState> = {};
  const cb: Record<string, CompareState> = {};
  for (const [n, e] of left) ca[e.path] = state(e, right.get(n));
  for (const [n, e] of right) cb[e.path] = state(e, left.get(n));
  s.patchTab(a.id, { compare: ca });
  s.patchTab(b.id, { compare: cb });
  const diff = Object.values(ca).filter((v) => v === "only" || v === "newer").length;
  s.toast({ kind: "info", text: `比較: こちらにだけある・新しいもの ${diff} 項目${hint && `（${hint}）`}` });
}

export function clearCompare() {
  const s = S();
  s.panes.forEach((p) => p.tabs.forEach((t) => t.compare && s.patchTab(t.id, { compare: undefined })));
}

const syncable = () => {
  const { tab } = current();
  return Object.entries(tab.compare ?? {}).filter(([, v]) => v === "only" || v === "newer").map(([p]) => p);
};

export function markDifferences() {
  const { s, tab } = current();
  if (!tab.compare) compare();
  s.patchTab(tab.id, { marked: syncable() });
}

/** Copies what's missing or newer here to the other pane (one-way sync). */
export async function syncToOther() {
  const s = S();
  if (!current().tab.compare) compare();
  const o = otherPaneIdx();
  if (o === null) return;
  const paths = syncable();
  if (!paths.length) return s.toast({ kind: "info", text: "反対側と同じです" });
  const dest = s.tab(o).path;
  const d = await runJob(`${paths.length} 項目を同期`, () => api.jobTransfer(paths, dest, false, "newer"));
  if (d.error) s.toast({ kind: "error", text: d.error });
  else s.toast({ kind: "success", text: `${d.created.length} 項目を反対側へ同期しました` });
  for (const p of s.panes) void s.refresh(p.tabs[p.active].id);
  setTimeout(() => compare(), 400);
}

/* ---------- Migemo in the folder filter ---------- */

const patterns = new Map<string, RegExp | null>();
const pending = new Set<string>();

export function setupMigemo() {
  if (!S().settings.migemo) return setFilterMatcher(null);
  setFilterMatcher((query) => {
    const words = query.trim().split(/\s+/);
    if (words.length !== 1 || !/^[a-z-]{2,}$/i.test(words[0])) return null;
    const w = words[0].toLowerCase();
    if (patterns.has(w)) {
      const re = patterns.get(w);
      return re ? (name) => re.test(name.normalize("NFC")) : null;
    }
    if (!pending.has(w)) {
      pending.add(w);
      void api
        .migemoQuery(w)
        .then((p) => {
          let re: RegExp | null = null;
          try {
            re = p ? new RegExp(p, "i") : null;
          } catch {
            re = null;
          }
          patterns.set(w, re);
          pending.delete(w);
          // Filter again now that the pattern is here.
          setupMigemo();
          useStore.setState((st) => ({ panes: [...st.panes] }));
        })
        .catch(() => pending.delete(w));
    }
    return null;
  });
}
