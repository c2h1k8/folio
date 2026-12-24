/**
 * Organising: search results and tags shown like folders, saved searches, tags,
 * workspaces, comparing the two panes, Migemo filtering.
 */
import { api, errText } from "./api";
import { current, selection } from "./actions";
import { isSftp } from "./sftp";
import { recordUndo } from "./undo";
import { runJob } from "./jobs";
import { paneCount, sessionOfState, useStore } from "./store";
import type { CompareInside, CompareState, SavedSearch, TagDef } from "./types";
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

/** Folders the comparison can look into: on this computer or a share, not on a server or in a zip. */
const onDisk = (p: string) => !isVirtual(p) && !isSftp(p) && !/\.zip([\\/]|$)/i.test(p);

const mirrored = { only: "other", other: "only", newer: "older", older: "newer", differ: "differ", error: "error" } as const;
const total = (x: CompareInside) => x.only + x.other + x.newer + x.older + x.differ;

/**
 * Marks what differs between this folder and the other pane's, subfolders included (by name,
 * size and date). `hint`: the keys for what can be done next (from commands.ts, which imports
 * this file). Returns how many items this side has that the other lacks / has older; null when
 * it didn't get that far.
 */
export async function compare(hint = ""): Promise<{ only: number; newer: number } | null> {
  const s = S();
  const o = otherPaneIdx();
  if (o === null) return s.toast({ kind: "info", text: "分割表示にすると、左右のフォルダを比較できます" }), null;
  const a = s.tab();
  const b = s.tab(o);
  if (!a.listing || !b.listing) return null;
  if (!onDisk(a.path) || !onDisk(b.path)) return s.toast({ kind: "info", text: "サーバー・zip・検索結果などは比較できません。このPCか共有フォルダのフォルダを開いてください" }), null;
  let done;
  try {
    done = await runJob("フォルダを比較", () => api.jobCompare(a.path, b.path));
  } catch (e) {
    return s.toast({ kind: "error", text: `比較できません: ${errText(e)}` }), null;
  }
  if (done.cancelled) return s.toast({ kind: "info", text: "比較を中止しました" }), null;
  if (done.error || !done.compared) return s.toast({ kind: "error", text: `比較できません: ${done.error ?? ""}` }), null;

  const sides = { a: { state: {} as Record<string, CompareState>, inside: {} as Record<string, CompareInside> }, b: { state: {} as Record<string, CompareState>, inside: {} as Record<string, CompareInside> } };
  const n = { only: 0, newer: 0, other: 0, older: 0, differ: 0, errors: 0 };
  for (const it of done.compared.items) {
    const { only, other, newer, older, differ, errors, examples } = it;
    const inside: CompareInside = { only, other, newer, older, differ, errors, examples };
    const state = it.state ?? (total(inside) ? "inside" : errors ? "error" : "same");
    if (it.a && state !== "other") {
      sides.a.state[it.a] = state;
      if (state === "inside" || state === "error") sides.a.inside[it.a] = inside;
    }
    if (it.b && state !== "only") {
      sides.b.state[it.b] = state === "inside" || state === "same" ? state : (mirrored[state] as CompareState);
      if (state === "inside" || state === "error")
        sides.b.inside[it.b] = { only: other, other: only, newer: older, older: newer, differ, errors, examples: examples.map(([p, v]) => [p, mirrored[v as keyof typeof mirrored]]) };
    }
    for (const k of ["only", "newer", "other", "older", "differ"] as const) n[k] += it[k] + (it.state === k ? 1 : 0);
    n.errors += errors;
  }
  // The panes may have gone elsewhere meanwhile.
  if (s.findTab(a.id)?.path !== a.path || s.findTab(b.id)?.path !== b.path) return null;
  s.patchTab(a.id, { compare: sides.a.state, compareInside: sides.a.inside });
  s.patchTab(b.id, { compare: sides.b.state, compareInside: sides.b.inside });
  const parts = [n.only && `こちらだけ ${n.only}`, n.newer && `こちらが新しい ${n.newer}`, n.other && `反対側だけ ${n.other}`, n.older && `反対側が新しい ${n.older}`, n.differ && `サイズや種類が違う ${n.differ}`].filter(Boolean);
  const unread = n.errors ? `・読めないフォルダ ${n.errors}（中は比べていません）` : "";
  s.toast({ kind: n.errors ? "error" : parts.length ? "info" : "success", text: `比較: ${parts.join("・") || "違いはありません（サブフォルダの中を含む）"}${unread}${parts.length && hint ? `（${hint}）` : ""}` });
  return { only: n.only, newer: n.newer };
}

export function clearCompare() {
  const s = S();
  s.panes.forEach((p) => p.tabs.forEach((t) => t.compare && s.patchTab(t.id, { compare: undefined, compareInside: undefined })));
}

const syncable = () => {
  const { tab } = current();
  const inside = (p: string) => (tab.compareInside?.[p]?.only ?? 0) + (tab.compareInside?.[p]?.newer ?? 0) > 0;
  return Object.entries(tab.compare ?? {}).filter(([p, v]) => v === "only" || v === "newer" || (v === "inside" && inside(p))).map(([p]) => p);
};

export async function markDifferences() {
  if (!current().tab.compare && !(await compare())) return;
  const { s, tab } = current();
  s.patchTab(tab.id, { marked: syncable() });
}

/** Copies what's missing or newer here, at any depth, to the other pane (one-way sync). */
export async function syncToOther() {
  const s = S();
  const o = otherPaneIdx();
  const from = s.tab().path;
  const dest = o === null ? "" : s.tab(o).path;
  const n = await compare();
  if (!n) return;
  if (!n.only && !n.newer) return s.toast({ kind: "info", text: "反対側へコピーするものはありません" });
  s.set({
    dialog: {
      title: "反対側へ同期しますか？",
      message: `${[n.only && `反対側にないもの ${n.only} 項目`, n.newer && `こちらが新しいもの ${n.newer} 項目`].filter(Boolean).join("と、")}をコピーします（サブフォルダの中を含む）。\n${dest}\n反対側だけにあるものは消しません。置き換えた古いファイルはゴミ箱に入ります。`,
      confirmLabel: "同期",
      onConfirm: () => void run(),
    },
  });
  const run = async () => {
    try {
      const d = await runJob("反対側へ同期", () => api.jobSync(from, dest));
      if (d.cancelled) s.toast({ kind: "info", text: "同期を中止しました（済んだ分はそのままです）" });
      else if (d.error) s.toast({ kind: "error", text: `同期に失敗: ${d.error}` });
      else s.toast({ kind: "success", text: `${d.created.length} 項目を反対側へ同期しました${d.replaced ? `・置き換えた ${d.replaced} 項目はゴミ箱へ` : ""}` });
      clearCompare(); // no longer true
    } catch (e) {
      s.toast({ kind: "error", text: `同期に失敗: ${errText(e)}` });
    }
    for (const p of s.panes) void s.refresh(p.tabs[p.active].id);
  };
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
