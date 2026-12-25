/**
 * The launcher in the quick window (Alfred / Keypirinha style): apps, files, bookmarks,
 * calculator, web searches, clipboard history, snippets, system actions and the user's own
 * commands, in one list. Things used often rise to the top.
 *
 *   g 東京 天気   web search by keyword       = 1+2*3   calculator (also without "=")
 *   > ls -la      run in the terminal (>> : and close it when done)
 *                     cb 会議   clipboard history
 *   sn            snippets                    Shift+Tab more actions for the selected item
 *   Tab on a folder goes into it (as in GitHub's command palette): what is typed then searches
 *   there. Backspace in the empty box goes back out.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Bookmark, type ClipItem, type LauncherApp, type SearchHit, type SysAction } from "../api";
import { calculate, formatNumber, looksLikeMath } from "../calc";
import { composing, isMac, mouseMoved, pageStep, pathKey, sideways, stepIn } from "../platform";
import type { Entry, Settings } from "../types";
import { iconUrl } from "./Icon";
import { SNAP_ACTIONS } from "../settings";
import { cdCommand } from "../terminal";

const SHELL_NAMES: Record<string, string> = { internal: "Folio の内蔵ターミナル", cmd: "コマンドプロンプト", powershell: "PowerShell", system: "ターミナル" };

export interface Action {
  label: string;
  keys?: string;
  run: () => void | Promise<void>;
}

interface Item {
  id: string;
  kind: "app" | "file" | "folder" | "bookmark" | "system" | "web" | "calc" | "clip" | "snippet" | "script" | "shell" | "hint";
  title: string;
  sub?: string;
  icon?: string;
  glyph?: string;
  score: number;
  actions: Action[];
  /** A folder Tab can go into. */
  folder?: { path: string; name: string };
}

/** A folder gone into with Tab. */
interface Scope {
  path: string;
  name: string;
  /** null while reading. */
  entries: Entry[] | null;
  error?: string;
  /** What was on screen before, to go back to. */
  back: { q: string; sel: number; files: SearchHit[] };
}

interface Props {
  settings: Settings;
  focusKey: number;
  /** Hide the window. */
  hide: () => void;
  /** Switch to the full file search, with this text. */
  toFileSearch: (q: string) => void;
}

/* ---------- usage (things used often come first) ---------- */

const USAGE_KEY = "folio.launcherUsage";
type Usage = Record<string, { n: number; t: number }>;
const loadUsage = (): Usage => {
  try {
    return JSON.parse(localStorage.getItem(USAGE_KEY) ?? "{}");
  } catch {
    return {};
  }
};
function noteUse(id: string) {
  const u = loadUsage();
  u[id] = { n: (u[id]?.n ?? 0) + 1, t: Date.now() };
  // Keep it small.
  const keys = Object.keys(u);
  if (keys.length > 800) keys.sort((a, b) => u[a].t - u[b].t).slice(0, keys.length - 800).forEach((k) => delete u[k]);
  localStorage.setItem(USAGE_KEY, JSON.stringify(u));
}
function usageBoost(u: Usage, id: string) {
  const x = u[id];
  if (!x) return 0;
  const days = (Date.now() - x.t) / 86_400_000;
  return Math.log2(x.n + 1) * 12 * (days < 1 ? 1.3 : days < 7 ? 1 : 0.7);
}

/* ---------- matching ---------- */

/** How well `q` matches `text` (0 = not at all). Prefix > word start > anywhere > initials. */
function match(text: string, q: string): number {
  if (!q) return 1;
  const t = text.toLowerCase().normalize("NFKC");
  const words = q.toLowerCase().normalize("NFKC").split(/\s+/).filter(Boolean);
  let total = 0;
  for (const w of words) {
    if (t.startsWith(w)) total += 100;
    else if (new RegExp(`(^|[\\s\\-_./()])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(t)) total += 70;
    else if (t.includes(w)) total += 40;
    else if (subsequence(t, w)) total += 15;
    else return 0;
  }
  return total - Math.min(t.length, 60) / 10;
}
function subsequence(t: string, w: string) {
  if (w.length < 2) return false;
  let i = 0;
  for (const c of t) if (c === w[i] && ++i === w.length) return true;
  return false;
}

/* ---------- text helpers ---------- */

function expandSnippet(text: string, clip: string) {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const fmt = (f: string) =>
    f
      .replace(/ddd/g, "\u0001")
      .replace(/yyyy/g, String(d.getFullYear()))
      .replace(/MM/g, p(d.getMonth() + 1))
      .replace(/dd/g, p(d.getDate()))
      .replace(/HH/g, p(d.getHours()))
      .replace(/mm/g, p(d.getMinutes()))
      .replace(/ss/g, p(d.getSeconds()))
      .replace(/\u0001/g, "日月火水木金土"[d.getDay()]);
  return text
    .replace(/\{date(?::([^}]+))?\}/g, (_, f) => fmt(f ?? "yyyy/MM/dd"))
    .replace(/\{clipboard\}/g, clip);
}

const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "たった今";
  if (m < 60) return `${m} 分前`;
  if (m < 1440) return `${Math.round(m / 60)} 時間前`;
  return `${Math.round(m / 1440)} 日前`;
};

const fileEntry = (h: { path: string; name: string; isDir: boolean }): Entry => ({
  name: h.name,
  path: h.path,
  isDir: h.isDir,
  isSymlink: false,
  hidden: false,
  size: 0,
  modified: 0,
  created: 0,
  ext: h.isDir ? "" : (h.name.includes(".") ? h.name.split(".").pop()!.toLowerCase() : ""),
});

const isUrl = (s: string) => /^https?:\/\/\S+$/i.test(s.trim());

/* ---------- the component ---------- */

export function Launcher({ settings, focusKey, hide, toFileSearch }: Props) {
  const L = settings.launcher;
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [panel, setPanel] = useState<Item | null>(null);
  const [panelSel, setPanelSel] = useState(0);
  const [apps, setApps] = useState<LauncherApp[]>([]);
  const [marks, setMarks] = useState<Bookmark[]>([]);
  const [sys, setSys] = useState<SysAction[]>([]);
  const [clips, setClips] = useState<ClipItem[]>([]);
  const [files, setFiles] = useState<SearchHit[]>([]);
  const [scopes, setScopes] = useState<Scope[]>([]);
  const scope = scopes[scopes.length - 1] as Scope | undefined;
  /** The row to select once the list has gone back to an earlier one. */
  const backTo = useRef<number | null>(null);
  const [output, setOutput] = useState<{ title: string; text: string } | null>(null);
  const [usage, setUsage] = useState<Usage>(loadUsage);
  const [migemoRe, setMigemoRe] = useState<RegExp | null>(null);
  const [confirm, setConfirm] = useState<Item | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  /** Something was opened and the window is going away: ignore further Enter presses. */
  const launched = useRef(false);

  // Each time the window is shown: fresh lists, empty box.
  useEffect(() => {
    setQ("");
    setSel(0);
    setScopes([]);
    setPanel(null);
    setOutput(null);
    setConfirm(null);
    launched.current = false;
    setUsage(loadUsage());
    if (L.apps) void api.launcherApps().then(setApps);
    if (L.bookmarks) void api.launcherBookmarks().then(setMarks);
    if (L.system) void api.launcherSystemActions().then(setSys);
    if (L.clipboard) void api.clipHistory().then(setClips);
    requestAnimationFrame(() => input.current?.focus());
  }, [focusKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Files from the index (a little after typing stops).
  const plain = q.trim();
  useEffect(() => {
    setMigemoRe(null);
    if (scope ? plain.length < 2 : !L.files || plain.length < 2 || /^[>=]/.test(plain)) return setFiles([]);
    let alive = true;
    const t = setTimeout(() => {
      void api.searchQuery(plain, "all", scope?.path ?? null, scope ? 60 : 12, false, false, settings.migemo).then((r) => alive && setFiles(r.hits)).catch(() => alive && setFiles([]));
      if (settings.migemo && /^[a-z]{2,}$/i.test(plain))
        void api.migemoQuery(plain).then((p) => {
          if (!alive) return;
          try {
            setMigemoRe(p ? new RegExp(p, "i") : null);
          } catch {
            setMigemoRe(null);
          }
        });
    }, 120);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [plain, scope?.path, L.files, settings.migemo]);

  /** Tab on a folder: its contents, and what is typed next searches in it. */
  const enter = (folder: { path: string; name: string }) => {
    setScopes((x) => [...x, { ...folder, entries: null, back: { q, sel, files } }]);
    setQ("");
    setFiles([]);
    setConfirm(null);
    const fill = (p: Partial<Scope>) => setScopes((x) => x.map((s) => (s.path === folder.path ? { ...s, ...p } : s)));
    api.listDir(folder.path).then(
      (l) => fill({ entries: l.entries.filter((e) => settings.showHidden || !e.hidden).sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, "ja", { numeric: true })) }),
      (e) => fill({ entries: [], error: String(e) }),
    );
  };
  /** Back to the list the folder was chosen from, with the folder selected again. */
  const leave = () => {
    if (!scope) return;
    backTo.current = scope.back.sel;
    setQ(scope.back.q);
    setFiles(scope.back.files);
    setScopes((x) => x.slice(0, -1));
  };

  const run = async (it: Item, a: Action = it.actions[0]) => {
    if (!a || launched.current) return;
    if (it.kind === "system" && sys.find((x) => `sys:${x.id}` === it.id)?.confirm && confirm?.id !== it.id) {
      setConfirm(it);
      return;
    }
    if (it.kind !== "hint" && it.kind !== "calc") noteUse(it.id);
    await a.run();
  };

  /** In Folio's terminal panel (through the main window), or straight into a new shell window. */
  const runShell = (cmd: string, close: boolean) => {
    if (settings.shellTarget === "internal")
      return void api.openInMain([`folio://shell?${new URLSearchParams({ cmd, ...(close ? { close: "1" } : {}) })}`]);
    void api.runInShellWindow(cmd, null, settings.shellTarget, !close).then(hide, (e) => setOutput({ title: cmd, text: String(e) }));
  };

  /**
   * Opens an app / file / page: the window goes away at once, before the (sometimes slow)
   * launch, so it is clear the choice went through and a second Enter can't start it twice.
   */
  const launch = (open: () => Promise<unknown>) => {
    launched.current = true;
    hide();
    void open().catch(() => {});
  };

  const copyText = async (text: string) => {
    await api.clipWriteText(text);
    hide();
  };

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    const [first, ...restWords] = plain.split(/\s+/);
    const rest = restWords.join(" ");

    // In a folder: its own items first, then what the index finds deeper inside.
    if (scope) {
      const hint = (title: string, sub?: string) => out.push({ id: "hint:scope", kind: "hint", title, sub, glyph: "⌕", score: 0, actions: [] });
      const own = new Set(scope.entries?.map((e) => pathKey(e.path)));
      scope.entries?.forEach((e, i) => {
        const m = plain ? Math.max(match(e.name, plain), migemoRe?.test(e.name) ? 60 : 0) : 1;
        if (m) out.push(fileItem(e, undefined, plain ? 1000 + m + usageBoost(usage, `file:${e.path}`) : -i, e));
      });
      if (plain) {
        const below = scope.path.replace(/[\\/]+$/, "").length + 1;
        files.forEach((h, i) => !own.has(pathKey(h.path)) && out.push(fileItem(h, h.parent.slice(below), 500 - i)));
      }
      out.sort((a, b) => b.score - a.score);
      if (!out.length) {
        if (!scope.entries) hint("読み込み中…");
        else if (scope.error) hint("フォルダを開けません", scope.error);
        else hint(plain ? `「${plain}」に一致する項目はありません` : "空のフォルダ", "Backspace で戻る");
      }
      return out.slice(0, 200);
    }

    // > command: run it in the terminal; >> command: and close the terminal when it ends
    if (plain.startsWith(">")) {
      const close = plain.startsWith(">>");
      const cmd = plain.slice(close ? 2 : 1).trim();
      const where = SHELL_NAMES[settings.shellTarget] ?? SHELL_NAMES.internal;
      out.push({
        id: "shell",
        kind: "shell",
        title: cmd ? `ターミナルで実行${close ? "して閉じる" : ""}: ${cmd}` : `${close ? ">>" : ">"} の後にコマンドを入力`,
        sub: `${where}で実行します${close ? "（終わったら閉じる）" : "（>> で終わったら閉じる）"}`,
        glyph: ">_",
        score: 1000,
        actions: cmd
          ? [
              { label: close ? "ターミナルで実行して閉じる" : "ターミナルで実行", run: () => runShell(cmd, close) },
              { label: "バックグラウンドで実行して結果を表示", keys: "mod+enter", run: async () => setOutput({ title: cmd, text: await api.launcherRun(cmd, null, true).catch((e) => String(e)) }) },
            ]
          : [],
      });
      return out;
    }

    // Calculator
    if (L.calculator) {
      const expr = plain.startsWith("=") ? plain.slice(1) : looksLikeMath(plain) ? plain : "";
      const v = expr ? calculate(expr) : null;
      if (v !== null) {
        const text = formatNumber(v);
        const raw = String(Number(v.toPrecision(15)));
        out.push({
          id: "calc",
          kind: "calc",
          title: `= ${text}`,
          sub: `${expr.trim()}  ・ Enter でコピー`,
          glyph: "=",
          score: 900,
          actions: [
            { label: "結果をコピー", run: () => copyText(raw) },
            { label: "桁区切り付きでコピー", run: () => copyText(text) },
          ],
        });
      }
    }

    // Web searches by keyword: "g 東京 天気"
    for (const w of L.webSearches) {
      if (first?.toLowerCase() === w.keyword.toLowerCase() && rest) {
        const url = w.url.replace(/\{q\}/g, encodeURIComponent(rest));
        out.push({ id: `web:${w.keyword}`, kind: "web", title: `${w.name} で「${rest}」を検索`, sub: url, glyph: "🔎", score: 950, actions: [{ label: "ブラウザで開く", run: () => launch(() => api.openUrl(url)) }, { label: "URL をコピー", run: () => copyText(url) }] });
      }
    }

    // Clipboard history: "cb" (+ words)
    if (L.clipboard && first?.toLowerCase() === "cb") {
      clips
        .filter((c) => !rest || c.text.toLowerCase().includes(rest.toLowerCase()))
        .slice(0, 80)
        .forEach((c, i) =>
          out.push({
            id: `clip:${i}`,
            kind: "clip",
            title: c.text.replace(/\s+/g, " ").slice(0, 200),
            sub: `${ago(c.time)} ・ ${c.text.length} 文字`,
            glyph: "📋",
            score: 800 - i,
            actions: [
              { label: "コピー", run: () => copyText(c.text) },
              ...(isUrl(c.text) ? [{ label: "ブラウザで開く", run: () => launch(() => api.openUrl(c.text.trim())) }] : []),
              { label: "履歴から削除", keys: "mod+backspace", run: async () => { await api.clipRemove(c.text); setClips(await api.clipHistory()); } },
              { label: "履歴をすべて消す", run: async () => { await api.clipRemove(null); setClips([]); } },
            ],
          }),
        );
      if (!clips.length) out.push({ id: "hint:clip", kind: "hint", title: "クリップボードの履歴はまだありません", sub: "コピーしたテキストがここに並びます（パスワード管理アプリのものは記録しません）", glyph: "📋", score: 0, actions: [] });
      return out;
    }

    // Snippets: "sn" lists them; a snippet's own keyword finds it directly.
    const listSnippets = first?.toLowerCase() === "sn";
    for (const sn of L.snippets) {
      const m = listSnippets ? (rest ? match(`${sn.keyword} ${sn.name}`, rest) : 1) : first?.toLowerCase() === sn.keyword.toLowerCase() ? 200 : match(sn.name, plain) * 0.6;
      if (!m || !plain) continue;
      const text = expandSnippet(sn.text, clips[0]?.text ?? "");
      out.push({ id: `sn:${sn.keyword}`, kind: "snippet", title: sn.name, sub: text.replace(/\s+/g, " ").slice(0, 120), glyph: "✂︎", score: 300 + m, actions: [{ label: "コピー", run: () => copyText(text) }] });
    }
    if (listSnippets) return out;

    if (!plain) {
      // Nothing typed: what's used most.
      const u = usage;
      const known: Item[] = [];
      for (const a of apps) if (u[`app:${a.path}`]) known.push(appItem(a, 0));
      for (const s of sys) if (u[`sys:${s.id}`]) known.push(sysItem(s, 0));
      for (const sc of L.scripts) if (u[`script:${sc.name}`]) known.push(scriptItem(sc, 0));
      for (const b of marks) if (u[`bm:${b.url}`]) known.push(bookmarkItem(b, 0));
      known.forEach((k) => (k.score = usageBoost(u, k.id)));
      known.sort((a, b) => b.score - a.score);
      if (!known.length)
        out.push({
          id: "hint:start",
          kind: "hint",
          title: "アプリ、ファイル、ブックマーク、計算、Web 検索…",
          sub: `「g 天気」で Google、「=1+2」で計算、「cb」でクリップボード履歴、「sn」でスニペット、「>」でコマンド、Tab でフォルダの中へ・操作の一覧`,
          glyph: "⌘",
          score: 0,
          actions: [],
        });
      return [...out, ...known.slice(0, 9)];
    }

    // Apps
    if (L.apps)
      for (const a of apps) {
        const m = Math.max(match(a.name, plain), a.alt ? match(a.alt, plain) : 0, migemoRe?.test(a.name) ? 60 : 0);
        if (m) out.push(appItem(a, m + 40));
      }
    // System actions
    if (L.system)
      for (const s of sys) {
        const m = Math.max(match(s.name, plain), match(s.keywords, plain) * 0.8, migemoRe?.test(s.name) ? 55 : 0);
        if (m) out.push(sysItem(s, m + 20));
      }
    // Window snapping ("左半分", "maximize"…)
    if (settings.winSnap)
      for (const [id, label] of SNAP_ACTIONS) {
        const name = `ウインドウ: ${label.replace(/（.*）/, "")}`;
        const m = Math.max(match(name, plain), match(label, plain), match(id, plain) * 0.8);
        if (m)
          out.push({
            id: `win:${id}`,
            kind: "system",
            title: name,
            sub: settings.winSnapKeys[id] ? `ウインドウ整列 ・ ${settings.winSnapKeys[id]}` : "ウインドウ整列",
            glyph: "▣",
            score: m + 10,
            actions: [{ label: "前面のウインドウに適用", run: () => { hide(); void api.winmgmtApply(id); } }],
          });
      }
    // The user's commands
    for (const sc of L.scripts) {
      const m = Math.max(match(sc.name, plain), first?.toLowerCase() === sc.keyword.toLowerCase() ? 200 : 0);
      if (m) out.push(scriptItem(sc, m + 30, first?.toLowerCase() === sc.keyword.toLowerCase() ? rest : ""));
    }
    // Bookmarks
    if (L.bookmarks) {
      let n = 0;
      for (const b of marks) {
        const m = Math.max(match(b.name, plain), match(b.url.replace(/^https?:\/\/(www\.)?/, ""), plain) * 0.7, migemoRe?.test(b.name) ? 50 : 0);
        if (m && n++ < 40) out.push(bookmarkItem(b, m));
      }
    }
    // Files
    files.forEach((h, i) => out.push(fileItem(h, h.parent, 30 - i + match(h.name, plain) * 0.3)));
    // Web search fallbacks (the first ones) at the bottom.
    L.webSearches.slice(0, 2).forEach((w, i) => {
      const url = w.url.replace(/\{q\}/g, encodeURIComponent(plain));
      out.push({ id: `webfb:${w.keyword}`, kind: "web", title: `${w.name} で「${plain}」を検索`, sub: `キーワード「${w.keyword}」でも使えます`, glyph: "🔎", score: -10 - i, actions: [{ label: "ブラウザで開く", run: () => launch(() => api.openUrl(url)) }] });
    });
    out.push({ id: "tofiles", kind: "hint", title: `ファイルを詳しく検索: ${plain}`, sub: "正規表現・種類・場所の指定や Grep", glyph: "⌕", score: -20, actions: [{ label: "ファイル検索を開く", keys: "mod+f", run: () => toFileSearch(plain) }] });

    for (const it of out) it.score += usageBoost(usage, it.id);
    out.sort((a, b) => b.score - a.score);
    // One row per id: the same thing twice would only be noise, and React needs unique keys
    // (with a repeated key, rows go stale and the selection / scrolling stops following).
    const seen = new Set<string>();
    return out.filter((it) => !seen.has(it.id) && !!seen.add(it.id)).slice(0, 60);

    function fileItem(h: { path: string; name: string; isDir: boolean }, sub: string | undefined, score: number, entry = fileEntry(h)): Item {
      return {
        id: `file:${h.path}`,
        kind: h.isDir ? "folder" : "file",
        title: h.name,
        sub,
        icon: iconUrl(entry),
        score,
        folder: h.isDir ? { path: h.path, name: h.name } : undefined,
        actions: [
          { label: h.isDir ? "Folio で開く" : "開く", run: () => (h.isDir ? void api.openInMain([h.path]) : launch(() => api.openPath(h.path))) },
          { label: "Folio で表示", keys: "mod+enter", run: () => void api.openInMain([h.path]) },
          { label: "パスをコピー", keys: "mod+c", run: () => copyText(h.path) },
          { label: "ファイルをコピー（ほかのアプリに貼り付け）", run: () => void api.clipWriteFiles([h.path], false).then(hide) },
          ...(h.isDir ? [{ label: "ターミナルで開く", run: () => void api.openInMain([`folio://shell?${new URLSearchParams({ cmd: cdCommand(h.path, settings.shellTarget) })}`]) }] : []),
        ],
      };
    }
    function appItem(a: LauncherApp, m: number): Item {
      return {
        id: `app:${a.path}`,
        kind: "app",
        title: a.name,
        sub: a.alt && a.alt !== a.name ? `${a.alt} ・ アプリ` : "アプリ",
        icon: iconUrl({ ...fileEntry({ path: a.path, name: a.path.split(/[\\/]/).pop()!, isDir: isMac }), ext: isMac ? "" : a.path.split(".").pop()!.toLowerCase() }),
        score: m,
        actions: [
          { label: "開く", run: () => launch(() => api.openPath(a.path)) },
          { label: "Folio で場所を表示", keys: "mod+enter", run: () => void api.openInMain([a.path]) },
          { label: "パスをコピー", keys: "mod+c", run: () => copyText(a.path) },
        ],
      };
    }
    function sysItem(s: SysAction, m: number): Item {
      return { id: `sys:${s.id}`, kind: "system", title: s.name, sub: s.confirm ? "システム ・ 確認してから実行" : "システム", glyph: "⚙︎", score: m, actions: [{ label: "実行", run: () => void api.launcherSystemAction(s.id).then(hide, (e) => setOutput({ title: s.name, text: String(e) })) }] };
    }
    function scriptItem(sc: Settings["launcher"]["scripts"][number], m: number, arg = ""): Item {
      const cmd = sc.command.includes("{q}") ? sc.command.replace(/\{q\}/g, arg) : arg ? `${sc.command} ${arg}` : sc.command;
      return {
        id: `script:${sc.name}`,
        kind: "script",
        title: sc.name,
        sub: `${sc.keyword ? `${sc.keyword} ・ ` : ""}${cmd}`,
        glyph: "▶︎",
        score: m,
        actions: [
          {
            label: sc.terminal ? "ターミナルで実行" : sc.showOutput ? "実行して結果を表示" : "実行",
            run: async () => {
              if (sc.terminal) return runShell(cmd, false);
              if (sc.showOutput) return setOutput({ title: sc.name, text: await api.launcherRun(cmd, null, true).catch((e) => String(e)) });
              await api.launcherRun(cmd, null, false);
              hide();
            },
          },
          { label: "コマンドをコピー", keys: "mod+c", run: () => copyText(cmd) },
        ],
      };
    }
    function bookmarkItem(b: Bookmark, m: number): Item {
      return {
        id: `bm:${b.url}`,
        kind: "bookmark",
        title: b.name || b.url,
        sub: `${b.source} ・ ${b.url.replace(/^https?:\/\//, "")}`,
        glyph: "★",
        score: m,
        actions: [
          { label: "ブラウザで開く", run: () => launch(() => api.openUrl(b.url)) },
          { label: "URL をコピー", keys: "mod+c", run: () => copyText(b.url) },
        ],
      };
    }
  }, [plain, apps, marks, sys, clips, files, usage, migemoRe, L, scope]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setSel(backTo.current ?? 0);
    backTo.current = null;
  }, [plain, scope?.path]);
  useEffect(() => {
    list.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [sel, panelSel]);

  const cur = items[Math.min(sel, items.length - 1)];
  const mod = (e: React.KeyboardEvent) => (isMac ? e.metaKey : e.ctrlKey);

  const onKey = (e: React.KeyboardEvent) => {
    if (composing(e)) return;
    if (output) {
      if (e.key === "Escape" || e.key === "Enter") {
        e.preventDefault();
        setOutput(null);
      }
      return;
    }
    if (panel) {
      const acts = panel.actions;
      if (e.key === "Escape" || e.key === "Tab" || e.key === "ArrowLeft") {
        e.preventDefault();
        setPanel(null);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setPanelSel((x) => Math.min(x + 1, acts.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setPanelSel((x) => Math.max(x - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        const a = acts[panelSel];
        setPanel(null);
        if (a) void run(panel, a);
      }
      return;
    }
    const down = e.key === "ArrowDown" || (e.ctrlKey && e.key === "n");
    const up = e.key === "ArrowUp" || (e.ctrlKey && e.key === "p");
    const page = pageStep(e, list.current);
    const side = sideways(e, input.current);
    if (page) {
      e.preventDefault();
      setSel(stepIn(items.length, page));
    } else if (down) {
      e.preventDefault();
      setSel((x) => Math.min(x + 1, items.length - 1));
    } else if (up) {
      e.preventDefault();
      setSel((x) => Math.max(x - 1, 0));
    } else if (side === "in" && cur?.folder) {
      e.preventDefault();
      enter(cur.folder);
    } else if (e.key === "Tab") {
      e.preventDefault();
      if (cur?.folder && !e.shiftKey) enter(cur.folder);
      else if (cur?.actions.length) {
        setPanel(cur);
        setPanelSel(0);
      }
    } else if ((side === "out" || (e.key === "Backspace" && !q)) && scope) {
      e.preventDefault();
      // Held down to clear the text: stop here, not all the way out.
      if (!e.repeat) leave();
    } else if (e.key === "Enter" && cur) {
      e.preventDefault();
      const alt = mod(e) ? cur.actions.find((a) => a.keys === "mod+enter") ?? cur.actions[1] : undefined;
      void run(cur, alt);
    } else if (mod(e) && e.key === "c" && cur && !window.getSelection()?.toString()) {
      const a = cur.actions.find((x) => x.keys === "mod+c");
      if (a) {
        e.preventDefault();
        void run(cur, a);
      }
    } else if (mod(e) && e.key === "Backspace" && cur) {
      const a = cur.actions.find((x) => x.keys === "mod+backspace");
      if (a) {
        e.preventDefault();
        void a.run();
      }
    } else if (mod(e) && e.key === "f") {
      e.preventDefault();
      toFileSearch(plain);
    } else if (/^[1-9]$/.test(e.key) && mod(e)) {
      e.preventDefault();
      const it = items[Number(e.key) - 1];
      if (it) void run(it);
    } else if (e.key === "Escape") {
      e.preventDefault();
      // Always closes: Backspace goes back, and the window opens empty anyway.
      hide();
    }
  };

  return (
    <div className="launcher" onKeyDown={onKey}>
      <div className="launcher-bar">
        <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden>
          <path d="M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM10.3 10.3l3.4 3.4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
        {scopes.length > 0 && (
          <span className="launcher-scope" title={scope!.path}>
            {scopes.length > 2 && <span className="launcher-crumb">… /</span>}
            {scopes.slice(-2).map((x) => <span key={x.path} className="launcher-crumb"><b>{x.name}</b> /</span>)}
          </span>
        )}
        <input ref={input} value={q} spellCheck={false} placeholder={scope ? "この中を検索" : "アプリ、ファイル、計算、g 検索ワード、cb、sn、> コマンド"} onChange={(e) => { setQ(e.target.value); setConfirm(null); }} />
        <kbd title={cur?.folder ? "フォルダの中へ" : "操作の一覧"}>Tab</kbd>
      </div>
      {output ? (
        <div className="launcher-output">
          <div className="launcher-output-title">{output.title}</div>
          <pre>{output.text || "（出力はありません）"}</pre>
          <div className="launcher-foot">Enter / Esc で戻る</div>
        </div>
      ) : (
        <div className="launcher-list" ref={list}>
          {items.map((it, i) => (
            <div key={it.id} className={`launcher-item${i === sel ? " on" : ""}${it.kind === "hint" ? " hint" : ""}`} onMouseMove={(e) => !panel && mouseMoved(e) && setSel(i)} onClick={() => void run(it)}>
              <span className="launcher-icon">{it.icon ? <img src={it.icon} alt="" draggable={false} /> : <span className="launcher-glyph">{it.glyph}</span>}</span>
              <span className="launcher-text">
                <span className="launcher-title">{confirm?.id === it.id ? `${it.title} … もう一度 Enter で実行` : it.title}</span>
                {it.sub && <span className="launcher-sub">{it.sub}</span>}
              </span>
              {i < 9 && i !== sel && <kbd className="launcher-num">{isMac ? "⌘" : "Ctrl+"}{i + 1}</kbd>}
              {i === sel && it.actions.length > 0 && <span className="launcher-enter">{it.actions[0].label}</span>}
            </div>
          ))}
          {panel && (
            <div className="launcher-panel" onMouseDown={(e) => e.stopPropagation()}>
              <div className="launcher-panel-title">{panel.title}</div>
              {panel.actions.map((a, i) => (
                <div
                  key={a.label}
                  className={`launcher-action${i === panelSel ? " on" : ""}`}
                  onMouseMove={() => setPanelSel(i)}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPanel(null);
                    void run(panel, a);
                  }}
                >
                  <span>{a.label}</span>
                  {a.keys && <kbd>{a.keys.replace("mod+", isMac ? "⌘" : "Ctrl+").replace("enter", "↩").replace("backspace", "⌫").replace("c", "C")}</kbd>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {!output && <div className="launcher-foot">↩ 実行 ・ {isMac ? "⌘" : "Ctrl+"}↩ 別の操作 ・ {cur?.folder ? "→ / Tab 中へ ・ Shift+Tab" : "Tab"} 操作の一覧{scope ? " ・ ← / Backspace 戻る" : ""} ・ {isMac ? "⌘" : "Ctrl+"}F ファイル検索 ・ Esc 閉じる</div>}
    </div>
  );
}
