/**
 * Selection by pattern, the folder menus of the path bar, and checksums.
 */
import { pathKey } from "./platform";
import { api, errText } from "./api";
import { current } from "./actions";
import { useStore } from "./store";
import type { Entry, MenuItemDef } from "./types";
import { visibleEntries } from "./view";

const S = () => useStore.getState();

/* ---------- marking by pattern ---------- */

/**
 * A name test from what was typed: "*.jpg; *.png" (wildcards, ; or , between several),
 * "/^IMG_\d+/" (a regular expression), or plain text (names that contain it). Case is ignored.
 */
export function namePattern(input: string): ((name: string) => boolean) | null {
  const q = input.trim().normalize("NFC");
  if (!q) return null;
  const re = q.match(/^\/(.+)\/([a-z]*)$/);
  if (re) {
    try {
      const r = new RegExp(re[1], re[2].includes("i") ? re[2] : re[2] + "i");
      return (n) => r.test(n.normalize("NFC"));
    } catch {
      return null;
    }
  }
  const tests = q
    .split(/[;,]/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      if (!/[*?]/.test(p)) {
        const low = p.toLowerCase();
        return (n: string) => n.toLowerCase().includes(low);
      }
      const src = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      const r = new RegExp(`^${src}$`, "i");
      return (n: string) => r.test(n);
    });
  return tests.length ? (n) => tests.some((t) => t(n.normalize("NFC"))) : null;
}

let lastPattern = "*.";

/** Mark (or unmark) the items whose names match a pattern (+ / -). */
export function markByPattern(on: boolean) {
  const s = S();
  s.set({
    dialog: {
      title: on ? "パターンに合う項目をマーク" : "パターンに合う項目のマークを外す",
      input: { value: lastPattern, placeholder: "*.jpg; *.png", hint: "* と ? が使えます。; で区切ると複数。/…/ は正規表現、それ以外は名前に含むもの" },
      confirmLabel: on ? "マーク" : "外す",
      onConfirm: (value) => {
        lastPattern = value;
        const test = namePattern(value);
        if (!test) return S().toast({ kind: "error", text: "パターンを読み取れません" });
        markWhere((e) => test(e.name), on);
      },
    },
  });
}

/** Adds to (or takes from) the marks every visible item that passes `pred`. */
export function markWhere(pred: (e: Entry) => boolean, on = true) {
  const { s, tab, vis } = current();
  const hits = vis.filter(pred).map((e) => e.path);
  if (!hits.length) return s.toast({ kind: "info", text: "当てはまる項目はありません" });
  const set = new Set(tab.marked);
  hits.forEach((p) => (on ? set.add(p) : set.delete(p)));
  // Keep the order things were marked in (PDF merge uses it), new ones at the end.
  const marked = [...tab.marked.filter((p) => set.has(p)), ...hits.filter((p) => on && !tab.marked.includes(p))];
  s.patchTab(tab.id, { marked });
  s.toast({ kind: "info", text: `${hits.length} 項目${on ? "をマーク" : "のマークを外しました"}` });
}

/** Marks the files with the same extension as the one under the cursor. */
export function markSameExt() {
  const { s, entry } = current();
  if (!entry || entry.isDir) return s.toast({ kind: "info", text: "ファイルにカーソルを置いてください" });
  markWhere((e) => !e.isDir && e.ext === entry.ext);
}

/** Marks what changed today. */
export function markToday() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  markWhere((e) => e.modified >= start.getTime());
}

/** Marks every file (no folders). */
export function markFiles() {
  markWhere((e) => !e.isDir);
}

/* ---------- path bar: the folders at each level ---------- */

const sepOf = (p: string) => (p.includes("\\") ? "\\" : "/");

/**
 * The › after a folder in the path bar: its subfolders as a menu (the one on the path ticked),
 * to step sideways without going up first.
 */
export async function crumbMenu(e: React.MouseEvent, paneIdx: number, folder: string, onPath?: string) {
  const x = e.clientX;
  const y = (e.currentTarget as HTMLElement).getBoundingClientRect().bottom + 2;
  const s = S();
  try {
    const listing = await api.listDir(folder);
    const dirs = listing.entries
      .filter((d) => d.isDir && (s.settings.showHidden || !d.hidden))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    const items: MenuItemDef[] = dirs.map((d) => ({
      label: `${onPath && d.path === onPath ? "✓ " : "　"}${d.name}`,
      run: () => void S().navigate(paneIdx, d.path),
    }));
    if (!items.length) items.push({ label: "（フォルダはありません）", disabled: true, run: () => {} });
    S().set({ menu: { x, y, items } });
  } catch (err) {
    s.toast({ kind: "error", text: errText(err) });
  }
}

/** The folder one level below `folder` on the way to `path` (to tick it in the menu). */
export function childOnPath(folder: string, path: string): string | undefined {
  const base = folder.replace(/[\\/]+$/, "");
  if (!pathKey(path).startsWith(pathKey(base)) || path.length <= base.length) return undefined;
  const rest = path.slice(base.length).replace(/^[\\/]+/, "");
  const first = rest.split(/[\\/]/)[0];
  return first ? `${base}${sepOf(path)}${first}` : undefined;
}

/* ---------- checksums ---------- */

/** SHA-256 / MD5 of the selected files (c h). */
export function showHashes() {
  const { s, tab } = current();
  const sel = tab.marked.length ? tab.marked : [current().entry?.path].filter((p): p is string => !!p);
  const entries = visibleEntries(tab, s.settings);
  const files = sel.filter((p) => {
    const e = entries.find((x) => x.path === p);
    return e ? !e.isDir : true;
  });
  if (!files.length) return s.toast({ kind: "info", text: "ファイルを選んでください（フォルダは計算できません）" });
  if (files.some((p) => p.startsWith("folio://") || /\.zip[\\/]/i.test(p))) return s.toast({ kind: "info", text: "zip の中の項目は計算できません" });
  s.set({ hashes: files.slice(0, 50) });
}
