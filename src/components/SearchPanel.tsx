import { listen } from "@tauri-apps/api/event";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type GrepDone, type GrepHit, type SearchHit, type SearchResult, type SearchSort } from "../api";
import { formatBinding } from "../commands";
import { composing, isMac, mod, mouseMoved, pageStep, stepIn, pathKey } from "../platform";
import type { Settings } from "../types";
import { formatDate, formatSize } from "../view";
import { highlightTerms, readPattern, readQuery, smartCase, tokens as queryTerms } from "../searchSyntax";
import { FileIcon } from "./Icon";

const LIMIT = 500;
const SORTS: SearchSort[] = ["relevance", "name", "path", "modified", "size"];
/** Dates and sizes start newest / largest first; names and places A→Z. */
const SORT_DESC_FIRST = new Set<SearchSort>(["modified", "size"]);

function SortButton({ by, label, sort, onClick }: { by: SearchSort; label: string; sort: { by: SearchSort; desc: boolean }; onClick: (by: SearchSort) => void }) {
  const on = sort.by === by;
  return (
    <button className={on ? "sorted" : ""} onClick={() => onClick(by)}>
      {label}
      {on && <span className="arrow">{sort.desc ? "↓" : "↑"}</span>}
    </button>
  );
}

export interface PanelActions {
  /** Show the item in Folio (folder opened, file selected). */
  reveal: (path: string, isDir: boolean) => void;
  /** Open with its app. */
  open: (path: string) => void;
  close: () => void;
  /** Results as a tab in a pane, where all file operations work. */
  openInPane?: (q: { query: string; kind: string; regex: boolean; caseSensitive: boolean; literal: boolean; nameOnly: boolean }) => void;
  save?: (q: { query: string; kind: string; regex: boolean; literal: boolean; nameOnly: boolean }) => void;
}

interface Props {
  settings: Settings;
  actions: PanelActions;
  /** Folder Grep starts in, and the "only under this folder" scope for name search. */
  folder: string;
  /** Bumped by the host to focus and select the input (quick window shown again). */
  focusKey?: number;
  quick?: boolean;
  /** Text to start with (from the launcher). */
  initialQuery?: string;
}

/** Search by name (instant, from the index) or inside files (Grep), shared by the main window and the quick window. */
export function SearchPanel(props: Props) {
  const [tab, setTab] = useState<"name" | "grep">("name");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (mod(e) && (e.key === "1" || e.key === "2")) {
        e.preventDefault();
        setTab(e.key === "1" ? "name" : "grep");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div className={`search${props.quick ? " quick" : ""}`} onMouseDown={(e) => e.stopPropagation()}>
      <div className="search-tabs" data-tauri-drag-region>
        <button className={tab === "name" ? "on" : ""} onClick={() => setTab("name")}>
          名前で検索 <kbd>{formatBinding("mod+1")}</kbd>
        </button>
        <button className={tab === "grep" ? "on" : ""} onClick={() => setTab("grep")}>
          ファイルの内容（Grep） <kbd>{formatBinding("mod+2")}</kbd>
        </button>
      </div>
      {tab === "name" ? <NameSearch {...props} /> : <GrepSearch {...props} />}
    </div>
  );
}

function Toggle({ on, label, title, onClick }: { on: boolean; label: React.ReactNode; title: string; onClick: () => void }) {
  return (
    <button className={`opt${on ? " on" : ""}`} title={title} onClick={onClick} tabIndex={-1}>
      {label}
    </button>
  );
}

/**
 * A switch that follows what is typed (`auto`) until it is pressed; pressing overrides it for this
 * search, and clearing the field hands it back to the input.
 */
function useAutoSwitch(auto: boolean, raw: string) {
  const [override, setOverride] = useState<boolean | null>(null);
  useEffect(() => {
    if (!raw.trim()) setOverride(null);
  }, [raw]);
  const on = override ?? auto;
  return [on, () => setOverride(!on), override !== null] as const;
}

/** A switch kept between searches (and shared by the main and quick windows). */
function useRememberedSwitch(key: string, initial: boolean) {
  const [on, setOn] = useState(() => {
    const v = localStorage.getItem(key);
    return v === null ? initial : v === "1";
  });
  const flip = () =>
    setOn((v) => {
      localStorage.setItem(key, v ? "0" : "1");
      return !v;
    });
  return [on, flip] as const;
}

/** The 正規表現 switch: on, terms written like a regex are regexes; off, everything is taken as written. */
const regexTitle = (on: boolean) =>
  `${on ? "正規表現: オン（^IMG_\\d+ のような正規表現の書き方を正規表現として扱う）" : "正規表現: オフ（すべて文字どおりに検索）"}。クリックか ${formatBinding("alt+r")} で切り替え（次回も同じ状態で始まります）`;

/** A file outline, for the "file names only" switch. */
function NameOnlyGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
      <path d="M4 1.8h5.2L12 4.6v9.6H4zM9 1.8v3h3" />
    </svg>
  );
}

/** The keys of the panel, in a bar along its bottom edge. */
function KeyBar({ keys }: { keys: [string, string][] }) {
  return (
    <div className="search-keys">
      {keys.map(([k, label]) => (
        <span key={k}>
          <kbd>{formatBinding(k)}</kbd>
          {label}
        </span>
      ))}
    </div>
  );
}

/** Title of a switch: what it does now, whether the input decided it, and its key. */
const switchTitle = (now: string, manual: boolean, key: string) =>
  `${now}（${manual ? "手動で切り替え中。検索欄を空にすると自動に戻ります" : "入力に合わせて自動で切り替わります"}）。クリックか ${formatBinding(key)} で切り替え`;

/* ---------- name search ---------- */

/** Marks every occurrence of the words (or the regex) in a name or a folder path. */
function Highlight({ text, words, regexes = [] }: { text: string; words: string[]; regexes?: RegExp[] }) {
  const ranges = useMemo(() => {
    const out: [number, number][] = [];
    for (const re of regexes) for (const m of text.matchAll(re)) if (m[0]) out.push([m.index!, m.index! + m[0].length]);
    const hay = text.toLowerCase();
    for (const raw of words) {
      const t = raw.toLowerCase();
      for (let i = hay.indexOf(t); i >= 0; i = hay.indexOf(t, i + 1)) out.push([i, i + t.length]);
    }
    return out;
  }, [text, words, regexes]);
  if (!ranges.length) return <>{text}</>;
  const mark = new Array(text.length).fill(false);
  ranges.forEach(([a, b]) => mark.fill(true, a, b));
  const parts: [string, boolean][] = [];
  for (let i = 0; i < text.length; i++) {
    if (parts.length && parts[parts.length - 1][1] === mark[i]) parts[parts.length - 1][0] += text[i];
    else parts.push([text[i], mark[i]]);
  }
  return <>{parts.map(([t, m], i) => (m ? <mark key={i}>{t}</mark> : <span key={i}>{t}</span>))}</>;
}

function NameSearch({ settings, actions, folder, focusKey, initialQuery }: Props) {
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"all" | "dir" | "file">("all");
  const [here, setHere] = useState(false);
  const read = readQuery(q, false);
  const { text } = read;
  // 正規表現 (remembered): on, a term written like a regex is one; off, all is taken as written.
  // "re:" makes the whole query one regex either way.
  const [regexOn, toggleRegex] = useRememberedSwitch("folio.searchRegex", true);
  const regex = read.forced;
  const literal = !regexOn && read.hasRegex;
  // A word may be in the file's name or in the folders it is in (names that match come first).
  // The ファイル名だけ switch (off again once the field is cleared) asks for every word in the name.
  // A term with "/" is always a path.
  const terms = useMemo(() => queryTerms(text), [text]);
  const hasPathTerm = terms.some((t) => !t.quoted && /[\\/]/.test(t.text));
  const [nameOnlyOn, flipNameOnly] = useAutoSwitch(false, q);
  const nameOnly = nameOnlyOn && !hasPathTerm;
  const togglePath = () => !hasPathTerm && flipNameOnly();
  // File names never differ only in case (macOS / Windows), so the search doesn't either.
  const caseSensitive = false;
  const { words, regexes } = useMemo(() => highlightTerms({ ...read, forced: regex, literal }), [text, regex, literal]); // eslint-disable-line react-hooks/exhaustive-deps
  const [res, setRes] = useState<SearchResult | null>(null);
  const [err, setErr] = useState("");
  const [sel, setSel] = useState(0);
  const [sort, setSort] = useState<{ by: SearchSort; desc: boolean }>({ by: "relevance", desc: false });
  const [status, setStatus] = useState<{ indexed: number; building: boolean } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (initialQuery) setQ(initialQuery);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Status is polled only while the index is being built (the quick window stays loaded,
  // hidden, all day: it must not keep working in the background).
  useEffect(() => {
    let timer = 0;
    let stop = false;
    const tick = () =>
      void api.searchStatus().then((st) => {
        if (stop) return;
        setStatus(st);
        if (st.building) timer = window.setTimeout(tick, 800);
      });
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [focusKey]);

  const scope = here ? folder : null;
  useEffect(() => {
    const id = ++seq.current;
    const run = () =>
      api
        .searchQuery(text, kind, scope, LIMIT, regex, caseSensitive, settings.migemo, literal, nameOnly, sort.by, sort.desc)
        .then((r) => {
          if (id !== seq.current) return;
          setRes(r);
          setErr("");
          setSel(0);
        })
        .catch((e) => id === seq.current && setErr(String(e)));
    void run();
    const t = status?.building ? setInterval(run, 1500) : undefined;
    return () => clearInterval(t);
  }, [text, kind, scope, regex, literal, nameOnly, sort, status?.building]);

  /** A column clicked: sort by it; again: the other way; a third time: back to best matches. */
  const sortBy = (by: SearchSort) =>
    setSort((s) => (s.by !== by ? { by, desc: SORT_DESC_FIRST.has(by) } : s.desc === SORT_DESC_FIRST.has(by) ? { by, desc: !s.desc } : { by: "relevance", desc: false }));
  /** Alt+S: the next order, each in its usual direction (Alt+Shift+S: reverse the current one). */
  const nextSort = (reverse: boolean) =>
    setSort((s) => {
      if (reverse) return s.by === "relevance" ? s : { ...s, desc: !s.desc };
      const by = SORTS[(SORTS.indexOf(s.by) + 1) % SORTS.length];
      return { by, desc: SORT_DESC_FIRST.has(by) };
    });

  // One row per path: the list places rows by position and tells them apart by path, so a path
  // listed twice would leave a stale row drawn over another one.
  const hits = useMemo(() => {
    const seen = new Set<string>();
    return (res?.hits ?? []).filter((h) => !seen.has(pathKey(h.path)) && !!seen.add(pathKey(h.path)));
  }, [res]);
  const virt = useVirtualizer({ count: hits.length, getScrollElement: () => listRef.current, estimateSize: () => 44, overscan: 10 });
  useEffect(() => {
    if (hits.length) virt.scrollToIndex(sel, { align: "auto" });
  }, [sel, hits.length, virt]);

  const choose = (h: SearchHit | undefined, how: "show" | "open") => {
    if (!h) return;
    if (how === "open") actions.open(h.path);
    else actions.reveal(h.path, h.isDir);
  };

  const indexed = status?.indexed ?? res?.indexed ?? 0;
  return (
    <>
      <div className="search-top">
        <SearchIcon />
        <input
          ref={inputRef}
          autoFocus
          value={q}
          spellCheck={false}
          placeholder="名前やフォルダ名で検索（スペースで AND・*.pdf・ext:pdf・dm:7d）"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (composing(e)) return;
            const down = e.key === "ArrowDown" || (e.ctrlKey && e.key === "n");
            const up = e.key === "ArrowUp" || (e.ctrlKey && e.key === "p");
            const page = pageStep(e, listRef.current);
            if (page) { e.preventDefault(); setSel(stepIn(hits.length, page)); }
            else if (down) { e.preventDefault(); setSel((x) => Math.min(x + 1, hits.length - 1)); }
            else if (up) { e.preventDefault(); setSel((x) => Math.max(x - 1, 0)); }
            else if (e.key === "o" && mod(e) && q.trim()) { e.preventDefault(); actions.openInPane?.({ query: text, kind, regex, caseSensitive, literal, nameOnly }); }
            else if (e.key === "Enter") choose(hits[sel], mod(e) ? "open" : "show");
            else if (e.key === "Escape") actions.close();
            else if (e.altKey && e.code === "KeyR") { e.preventDefault(); toggleRegex(); }
            else if (e.altKey && e.code === "KeyP") { e.preventDefault(); togglePath(); }
            else if (e.altKey && e.code === "KeyS") { e.preventDefault(); nextSort(e.shiftKey); }
          }}
        />
        <Toggle on={regexOn} label=".*" title={regexTitle(regexOn)} onClick={toggleRegex} />
        <Toggle
          on={nameOnly}
          label={<NameOnlyGlyph />}
          title={
            hasPathTerm ? "「/」を含む語はパスで探すので、ファイル名だけにはできません"
            : `ファイル名だけで検索: ${nameOnly ? "オン（フォルダ名では探さない）" : "オフ（フォルダ名でも探す）"}。クリックか ${formatBinding("alt+p")} で切り替え（検索欄を空にするとオフに戻ります）`
          }
          onClick={togglePath}
        />
        {actions.openInPane && (
          <button className="btn small" disabled={!q.trim()} title="結果をタブで開いて、コピー・移動・リネームなど普段の操作をする" onClick={() => actions.openInPane?.({ query: text, kind, regex, caseSensitive, literal, nameOnly })}>
            ペインで開く <kbd>{formatBinding("mod+o")}</kbd>
          </button>
        )}
        {actions.save && (
          <button className="btn small ghost" disabled={!q.trim()} title="この検索をサイドバーに保存" onClick={() => actions.save?.({ query: text, kind, regex, literal, nameOnly })}>
            保存
          </button>
        )}
      </div>
      <div className="search-bar">
        <div className="segments small">
          {([["all", "すべて"], ["dir", "フォルダ"], ["file", "ファイル"]] as const).map(([k, l]) => (
            <button key={k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>{l}</button>
          ))}
        </div>
        <label className="check small" title={folder}>
          <input type="checkbox" checked={here} onChange={(e) => setHere(e.target.checked)} />
          今のフォルダ以下だけ
        </label>
        <span className="search-stat">
          {err ? <span className="err">{err}</span>
            : !settings.searchEnabled ? "検索インデックスがオフです（設定 → 検索）"
            : status?.building ? <><span className="spin" /> インデックス作成中… {indexed.toLocaleString()} 件</>
            : <>{indexed.toLocaleString()} 件から{res && q.trim() ? ` ${res.total.toLocaleString()} 件 · ${res.millis}ms` : "検索"}</>}
        </span>
      </div>
      {hits.length > 0 && (
        <div className="search-head" title={`クリックで並べ替え（もう一度で逆順、3回目で一致順に戻る）・ ${formatBinding("alt+s")} で順に切り替え`}>
          <span className="search-head-icon" />
          <span className="search-head-main">
            <SortButton by="name" label="名前" sort={sort} onClick={sortBy} />
            <SortButton by="path" label="場所" sort={sort} onClick={sortBy} />
            {sort.by !== "relevance" && (
              <button className="search-head-reset" onClick={() => setSort({ by: "relevance", desc: false })}>
                一致順に戻す
              </button>
            )}
          </span>
          <span className="search-head-meta">
            <SortButton by="size" label="サイズ" sort={sort} onClick={sortBy} />
            <SortButton by="modified" label="更新日" sort={sort} onClick={sortBy} />
          </span>
        </div>
      )}
      <div className="search-list" ref={listRef}>
        {q.trim() && !err && hits.length === 0 && <div className="palette-empty">見つかりませんでした</div>}
        {!q.trim() && (
          <div className="search-help">
            <dl className="help-grid">
              <dt className="help-title">書き方</dt>
              <dt><code>会議 2024</code></dt><dd>スペースで区切ると、すべてを含むもの（AND）</dd>
              <dt><code>projA readme</code></dt><dd>フォルダ名でも絞り込める（名前で当たったものが上。ファイル名だけにするには右上のファイルのボタン）</dd>
              <dt><code>*.pdf</code> <code>IMG_????</code></dt><dd>ワイルドカード（名前全体）</dd>
              <dt><code>"my notes"</code></dt><dd>スペースを含む語（文字どおり）</dd>
              <dt><code>ext:pdf;xlsx</code></dt><dd>拡張子</dd>
              <dt><code>size:&gt;100mb</code></dt><dd>サイズ</dd>
              <dt><code>dm:7d</code></dt><dd>更新日（today・2w・3m も可）</dd>
              <dt><code>^IMG_\d+</code></dt><dd>正規表現（<code>.*</code> がオンのとき）</dd>
              <dt><code>re:…</code></dt><dd>全体を 1 つの正規表現として検索</dd>
            </dl>
            <div className="set-desc">対象フォルダや除外は 設定 → 検索 で変更できます</div>
          </div>
        )}
        <div style={{ height: virt.getTotalSize(), position: "relative" }}>
          {virt.getVirtualItems().map((v) => {
            const h = hits[v.index];
            const entry = { name: h.name, path: h.path, isDir: h.isDir, isSymlink: false, hidden: false, size: h.size, modified: h.modified, created: 0, ext: h.isDir ? "" : (h.name.split(".").pop() ?? "").toLowerCase() };
            return (
              <div
                key={h.path}
                className={`search-item${v.index === sel ? " on" : ""}`}
                style={{ transform: `translateY(${v.start}px)`, height: 44 }}
                onMouseMove={(e) => mouseMoved(e) && setSel(v.index)}
                onClick={() => choose(h, "show")}
                onDoubleClick={() => choose(h, "open")}
              >
                <FileIcon entry={entry} />
                <div className="search-main">
                  <div className="search-name"><Highlight text={h.name} words={words} regexes={regexes} /></div>
                  <div className="search-path"><Highlight text={h.parent} words={words.filter((w) => !h.name.toLowerCase().includes(w.toLowerCase()))} /></div>
                </div>
                <div className="search-meta">
                  <span>{h.isDir ? "フォルダ" : formatSize(h.size)}</span>
                  <span>{formatDate(h.modified, settings.dateFormat)}</span>
                </div>
              </div>
            );
          })}
        </div>
        {res && res.total > LIMIT && <div className="search-more">上位 {LIMIT} 件を表示中。語を足して絞り込めます</div>}
      </div>
      <KeyBar
        keys={[
          ["enter", "Folio で表示"],
          ["mod+enter", "アプリで開く"],
          ...(actions.openInPane ? ([["mod+o", "ペインで開く"]] as [string, string][]) : []),
          ["alt+r", "正規表現"],
          ["alt+p", "ファイル名だけ"],
          ["escape", "閉じる"],
        ]}
      />
    </>
  );
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
      <circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.5 10.5l3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

/* ---------- Grep (search inside files) ---------- */

type Row = { kind: "file"; path: string; count: number; encoding: string } | { kind: "hit"; hit: GrepHit };

let grepSeq = 0;

function GrepSearch({ settings, actions, folder, focusKey }: Props) {
  const [pattern, setPattern] = useState("");
  const [include, setInclude] = useState(settings.grepInclude);
  const [root, setRoot] = useState(folder);
  const read = readPattern(pattern, false);
  const { text } = read;
  // 正規表現 (remembered, as in name search): on, a pattern written like a regex is one; "re:" always.
  // 大文字小文字 follows the pattern until pressed: upper case matches case ("smart case").
  const [regexOn, flipRegex] = useRememberedSwitch("folio.grepRegex", true);
  const regex = read.forced || (regexOn && read.hasRegex);
  const toggleRegex = () => {
    flipRegex();
    setDone(null);
  };
  const [caseSensitive, flipCase, caseManual] = useAutoSwitch(smartCase(text, regex), pattern);
  const toggleCase = () => {
    flipCase();
    setDone(null);
  };
  const [word, setWord] = useState(false);
  const [subdirs, setSubdirs] = useState(true);
  const [documents, flipDocuments] = useRememberedSwitch("folio.grepDocuments", true);
  const [hits, setHits] = useState<GrepHit[]>([]);
  const [running, setRunning] = useState(false);
  const [done, setDone] = useState<GrepDone | null>(null);
  const [err, setErr] = useState("");
  const [sel, setSel] = useState(0);
  const runId = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => setRoot(folder), [folder]);
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusKey]);

  useEffect(() => {
    const a = listen<{ id: number; hits: GrepHit[] }>("grep-hits", (e) => {
      if (e.payload.id === runId.current) setHits((h) => h.concat(e.payload.hits));
    });
    const b = listen<GrepDone>("grep-done", (e) => {
      if (e.payload.id !== runId.current) return;
      setDone(e.payload);
      setRunning(false);
    });
    return () => {
      void a.then((f) => f());
      void b.then((f) => f());
      void api.grepCancel();
    };
  }, []);

  // Group lines under their file, files in path order.
  const rows = useMemo<Row[]>(() => {
    const byFile = new Map<string, GrepHit[]>();
    for (const h of hits) byFile.set(h.path, [...(byFile.get(h.path) ?? []), h]);
    const out: Row[] = [];
    for (const path of [...byFile.keys()].sort()) {
      const list = byFile.get(path)!.sort((a, b) => a.line - b.line);
      out.push({ kind: "file", path, count: list.length, encoding: list[0].encoding });
      for (const hit of list) out.push({ kind: "hit", hit });
    }
    return out;
  }, [hits]);

  // Keep the selection on a result line (not a file header) as results stream in.
  useEffect(() => {
    if (rows[sel]?.kind === "file") {
      const i = rows.findIndex((r, j) => j >= sel && r.kind === "hit");
      if (i >= 0) setSel(i);
    }
  }, [rows, sel]);

  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => listRef.current, estimateSize: () => 26, overscan: 20 });
  useEffect(() => {
    if (rows.length) virt.scrollToIndex(sel, { align: "auto" });
  }, [sel, rows.length, virt]);

  const start = async (online = false) => {
    if (!text) return;
    const id = ++grepSeq;
    runId.current = id;
    setHits([]);
    setDone(null);
    setErr("");
    setSel(0);
    setRunning(true);
    try {
      await api.grepStart(id, {
        pattern: text, regex, caseSensitive, wholeWord: word, root, include, subdirs,
        hidden: settings.searchHidden, excludes: settings.searchExcludes, online, documents,
      });
    } catch (e) {
      setErr(String(e));
      setRunning(false);
    }
  };

  const stop = () => {
    void api.grepCancel();
    setRunning(false);
  };

  const move = (d: number) => {
    // Skip file header rows.
    let i = sel;
    do i += d; while (i >= 0 && i < rows.length && rows[i].kind !== "hit");
    if (i >= 0 && i < rows.length) setSel(i);
  };

  /** A page on, to a result (not a file header) at or near that row. */
  const movePage = (d: number) => {
    const to = stepIn(rows.length, d)(sel);
    const isHit = (i: number) => rows[i]?.kind === "hit";
    for (let n = 0; n < rows.length; n++) {
      const near = [to - Math.sign(d) * n, to + Math.sign(d) * n].find(isHit);
      if (near !== undefined) return setSel(near);
    }
  };

  const openHit = (r: Row | undefined, how: "edit" | "show" | "open") => {
    if (!r) return;
    const path = r.kind === "file" ? r.path : r.hit.path;
    if (how === "show") return actions.reveal(path, false);
    // (Office and PDF files open in their own app.)
    if (how === "edit" && settings.editorCommand && r.kind === "hit" && r.hit.place === undefined) {
      void api.openInEditor(settings.editorCommand, path, r.hit.line).catch((e) => setErr(String(e)));
      actions.close();
      return;
    }
    actions.open(path);
  };

  const keys = (e: React.KeyboardEvent) => {
    if (composing(e)) return;
    const page = pageStep(e, listRef.current);
    if (page) { e.preventDefault(); movePage(page); }
    else if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) { e.preventDefault(); move(-1); }
    else if (e.key === "Enter") {
      e.preventDefault();
      // Enter in the pattern field starts the search; on results it opens the line.
      if (e.currentTarget === inputRef.current && (!hits.length || !done)) void start();
      else if (e.shiftKey) openHit(rows[sel], "show");
      else openHit(rows[sel], mod(e) ? "open" : "edit");
    }
    else if (e.key === "Escape") running ? stop() : actions.close();
    else if (e.altKey && e.code === "KeyR") { e.preventDefault(); toggleRegex(); }
    else if (e.altKey && e.code === "KeyC") { e.preventDefault(); toggleCase(); }
    else if (e.altKey && e.code === "KeyW") { e.preventDefault(); setWord((v) => !v); }
  };

  const rel = (p: string) => (p.startsWith(root) ? p.slice(root.length).replace(/^[\\/]/, "") : p);

  return (
    <>
      <div className="search-top">
        <SearchIcon />
        <input
          ref={inputRef}
          autoFocus
          value={pattern}
          spellCheck={false}
          placeholder="検索する文字列（正規表現・大文字小文字の区別は、書き方に合わせて自動で切り替わります）"
          onChange={(e) => { setPattern(e.target.value); setDone(null); }}
          onKeyDown={keys}
        />
        <Toggle on={caseSensitive} label="Aa" title={switchTitle(caseSensitive ? "大文字と小文字を区別中" : "大文字と小文字を区別しない", caseManual, "alt+c")} onClick={toggleCase} />
        <Toggle on={word} label="ab" title={`単語単位 (${formatBinding("alt+w")})`} onClick={() => setWord((v) => !v)} />
        <Toggle on={regexOn} label=".*" title={regexTitle(regexOn)} onClick={toggleRegex} />
        {running ? (
          <button className="btn small" onClick={stop}>中止</button>
        ) : (
          <button className="btn small primary" onClick={() => void start()} disabled={!text}>検索</button>
        )}
      </div>
      <div className="grep-opts">
        <label>
          <span>ファイル</span>
          <input className="text-input small" value={include} placeholder="*.txt;*.md（空 = すべて）" spellCheck={false} onChange={(e) => setInclude(e.target.value)} onKeyDown={keys} />
        </label>
        <label className="grep-folder">
          <span>フォルダ</span>
          <input className="text-input small" value={root} spellCheck={false} onChange={(e) => setRoot(e.target.value)} onKeyDown={keys} />
        </label>
        <label className="check small">
          <input type="checkbox" checked={subdirs} onChange={(e) => setSubdirs(e.target.checked)} />
          サブフォルダも
        </label>
        <label className="check small" title="Word・Excel・PowerPoint・OpenDocument・PDF の中の文字も検索します">
          <input type="checkbox" checked={documents} onChange={() => { flipDocuments(); setDone(null); }} />
          Office・PDF の中も
        </label>
      </div>
      <div className="search-bar">
        <span className="search-stat left">
          {err ? <span className="err">{err}</span>
            : running ? <><span className="spin" /> 検索中… {hits.length.toLocaleString()} 件</>
            : done ? <>{done.files.toLocaleString()} ファイル中 {done.matchedFiles.toLocaleString()} ファイル · {done.hits.toLocaleString()} 件 · {(done.millis / 1000).toFixed(2)}秒{done.truncated && "（上限 20,000 件で打ち切り）"}{done.online > 0 && <> · オンラインのみの {done.online.toLocaleString()} ファイルは対象外 <button className="btn small ghost" onClick={() => void start(true)}>ダウンロードして検索（{formatSize(done.onlineBytes)}）</button></>}</>
            : <>Enter で検索。文字コード（UTF-8 / Shift_JIS / EUC-JP / UTF-16）は自動判別します</>}
        </span>
        <span className="search-stat">
          <kbd>Enter</kbd> {settings.editorCommand ? "エディタで行を開く" : "開く"} <kbd>⇧Enter</kbd> Folio で表示 <kbd>{formatBinding("alt+c")}</kbd> 大文字小文字 <kbd>{formatBinding("alt+w")}</kbd> 単語 <kbd>{formatBinding("alt+r")}</kbd> 正規表現
        </span>
      </div>
      <div className="search-list grep" ref={listRef}>
        {done && !hits.length && <div className="palette-empty">見つかりませんでした</div>}
        <div style={{ height: virt.getTotalSize(), position: "relative" }}>
          {virt.getVirtualItems().map((v) => {
            const r = rows[v.index];
            const style = { transform: `translateY(${v.start}px)`, height: 26 };
            if (r.kind === "file")
              return (
                <div key={`f:${r.path}`} className="grep-file" style={style} title={r.path} onDoubleClick={() => openHit(r, "show")}>
                  <span className="grep-file-name">{rel(r.path)}</span>
                  <span className="grep-count">{r.count}</span>
                  {r.encoding !== "UTF-8" && <span className="grep-enc">{r.encoding}</span>}
                </div>
              );
            return (
              <div
                key={`h:${r.hit.path}:${r.hit.line}`}
                className={`grep-hit${v.index === sel ? " on" : ""}`}
                style={style}
                onMouseMove={(e) => mouseMoved(e) && setSel(v.index)}
                onClick={() => setSel(v.index)}
                onDoubleClick={() => openHit(r, "edit")}
              >
                {r.hit.place === undefined ? <span className="grep-line">{r.hit.line}</span> : <span className="grep-line place" title={r.hit.place}>{r.hit.place}</span>}
                <span className="grep-text">
                  {r.hit.parts.map(([t, m], i) => (m ? <mark key={i}>{t}</mark> : <span key={i}>{t}</span>))}
                </span>
              </div>
            );
          })}
        </div>
      </div>
      {!settings.editorCommand && done && hits.length > 0 && (
        <div className="grep-tip">
          ヒント: 設定 → 検索 で{isMac ? " VS Code など" : "サクラエディタなど"}を選ぶと、Enter でその行を直接開けます
        </div>
      )}
      <KeyBar
        keys={[
          ["enter", settings.editorCommand ? "検索 / エディタで開く" : "検索 / 開く"],
          ["shift+enter", "Folio で表示"],
          ["mod+enter", "アプリで開く"],
          ["alt+c", "大文字小文字"],
          ["alt+w", "単語単位"],
          ["alt+r", "正規表現"],
          ["escape", "中止 / 閉じる"],
        ]}
      />
    </>
  );
}
