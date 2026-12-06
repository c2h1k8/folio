import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import { api, type SearchHit, type SearchResult } from "../api";
import { bindingsOf, formatBinding } from "../commands";
import { composing, mod } from "../platform";
import { useStore } from "../store";
import { formatDate, formatSize } from "../view";
import { FileIcon } from "./Icon";

const LIMIT = 500;

/** Bold the parts of `name` that match the query terms. */
function Highlight({ name, query }: { name: string; query: string }) {
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t && !/[\\/]/.test(t));
  if (!terms.length) return <>{name}</>;
  const lower = name.toLowerCase();
  const mark = new Array(name.length).fill(false);
  for (const t of terms) {
    for (let i = lower.indexOf(t); i >= 0; i = lower.indexOf(t, i + 1)) mark.fill(true, i, i + t.length);
  }
  const parts: [string, boolean][] = [];
  for (let i = 0; i < name.length; i++) {
    if (parts.length && parts[parts.length - 1][1] === mark[i]) parts[parts.length - 1][0] += name[i];
    else parts.push([name[i], mark[i]]);
  }
  return <>{parts.map(([t, m], i) => (m ? <mark key={i}>{t}</mark> : <span key={i}>{t}</span>))}</>;
}

export function SearchView() {
  const open = useStore((s) => s.searchOpen);
  const enabled = useStore((s) => s.settings.searchEnabled);
  const dateFormat = useStore((s) => s.settings.dateFormat);
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<"all" | "dir" | "file">("all");
  const [here, setHere] = useState(false);
  const [res, setRes] = useState<SearchResult | null>(null);
  const [sel, setSel] = useState(0);
  const [status, setStatus] = useState<{ indexed: number; building: boolean } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  const scope = here && open ? useStore.getState().tab().path : null;

  useEffect(() => {
    if (!open) return;
    inputRef.current?.select();
    // Show indexing progress while the index is being built.
    const tick = () => void api.searchStatus().then(setStatus);
    tick();
    const t = setInterval(tick, 700);
    return () => clearInterval(t);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const id = ++seq.current;
    const run = () =>
      void api.searchQuery(q, kind, scope, LIMIT).then((r) => {
        if (id === seq.current) {
          setRes(r);
          setSel(0);
        }
      });
    run();
    // While the index is still filling up, refresh the results now and then.
    const t = status?.building ? setInterval(run, 1500) : undefined;
    return () => clearInterval(t);
  }, [open, q, kind, scope, status?.building]);

  const hits = res?.hits ?? [];
  const virt = useVirtualizer({ count: hits.length, getScrollElement: () => listRef.current, estimateSize: () => 44, overscan: 10 });
  useEffect(() => {
    if (hits.length) virt.scrollToIndex(sel, { align: "auto" });
  }, [sel, hits.length, virt]);

  if (!open) return null;
  const close = () => useStore.getState().set({ searchOpen: false });

  /** Enter: show it in the active pane. ⌘Enter: open with its app. ⇧Enter: in a new tab. */
  const choose = (hit: SearchHit | undefined, how: "show" | "open" | "tab") => {
    if (!hit) return;
    close();
    const s = useStore.getState();
    if (how === "open") return void (hit.isDir ? s.navigate(s.activePane, hit.path) : api.openPath(hit.path));
    if (how === "tab") return s.newTab(s.activePane, hit.isDir ? hit.path : hit.parent);
    if (hit.isDir) void s.navigate(s.activePane, hit.path);
    else void s.navigate(s.activePane, hit.parent, { focus: hit.name });
  };

  const indexed = status?.indexed ?? res?.indexed ?? 0;
  return (
    <div className="overlay" onMouseDown={close}>
      <div className="search" onMouseDown={(e) => e.stopPropagation()}>
        <div className="search-top">
          <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
            <circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10.5 10.5l3.5 3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <input
            ref={inputRef}
            autoFocus
            value={q}
            spellCheck={false}
            placeholder="ファイル名・フォルダ名で検索（スペース区切りで AND、/ を含むとパスで検索）"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (composing(e)) return;
              const down = e.key === "ArrowDown" || (e.ctrlKey && e.key === "n");
              const up = e.key === "ArrowUp" || (e.ctrlKey && e.key === "p");
              if (down) { e.preventDefault(); setSel((x) => Math.min(x + 1, hits.length - 1)); }
              else if (up) { e.preventDefault(); setSel((x) => Math.max(x - 1, 0)); }
              else if (e.key === "Enter") choose(hits[sel], mod(e) ? "open" : e.shiftKey ? "tab" : "show");
              else if (e.key === "Escape") close();
              else if (e.key === "Tab") { e.preventDefault(); setKind((k) => (k === "all" ? "dir" : k === "dir" ? "file" : "all")); }
            }}
          />
        </div>
        <div className="search-bar">
          <div className="segments small">
            {([["all", "すべて"], ["dir", "フォルダ"], ["file", "ファイル"]] as const).map(([k, l]) => (
              <button key={k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>{l}</button>
            ))}
          </div>
          <label className="check small">
            <input type="checkbox" checked={here} onChange={(e) => setHere(e.target.checked)} />
            今のフォルダ以下だけ
          </label>
          <span className="search-stat">
            {!enabled
              ? "検索インデックスがオフです（設定 → 検索）"
              : status?.building
                ? <><span className="spin" /> インデックス作成中… {indexed.toLocaleString()} 件</>
                : <>{indexed.toLocaleString()} 件から{res && q.trim() ? ` ${res.total.toLocaleString()} 件ヒット · ${res.millis}ms` : "検索"}</>}
          </span>
        </div>
        <div className="search-list" ref={listRef}>
          {q.trim() && hits.length === 0 && <div className="palette-empty">見つかりませんでした</div>}
          {!q.trim() && (
            <div className="search-help">
              <div><kbd>Enter</kbd> その場所を開く <kbd>⇧Enter</kbd> 新しいタブで <kbd>{formatBinding("mod+enter")}</kbd> アプリで開く <kbd>Tab</kbd> 種類を切り替え</div>
              <div className="set-desc">対象フォルダや除外の設定は 設定 → 検索 で変えられます。開くには <kbd>{formatBinding(bindingsOf("search")[0] ?? "mod+f")}</kbd></div>
            </div>
          )}
          <div style={{ height: virt.getTotalSize(), position: "relative" }}>
            {virt.getVirtualItems().map((v) => {
              const h = hits[v.index];
              const entry = { name: h.name, path: h.path, isDir: h.isDir, isSymlink: false, hidden: false, size: h.size, modified: h.modified, ext: h.isDir ? "" : (h.name.split(".").pop() ?? "").toLowerCase() };
              return (
                <div
                  key={h.path}
                  className={`search-item${v.index === sel ? " on" : ""}`}
                  style={{ transform: `translateY(${v.start}px)`, height: 44 }}
                  onMouseMove={() => setSel(v.index)}
                  onClick={() => choose(h, "show")}
                  onDoubleClick={() => choose(h, "open")}
                >
                  <FileIcon entry={entry} />
                  <div className="search-main">
                    <div className="search-name"><Highlight name={h.name} query={q} /></div>
                    <div className="search-path">{h.parent}</div>
                  </div>
                  <div className="search-meta">
                    <span>{h.isDir ? "フォルダ" : formatSize(h.size)}</span>
                    <span>{formatDate(h.modified, dateFormat)}</span>
                  </div>
                </div>
              );
            })}
          </div>
          {res && res.total > LIMIT && <div className="search-more">上位 {LIMIT} 件を表示中。語を足して絞り込めます</div>}
        </div>
      </div>
    </div>
  );
}

