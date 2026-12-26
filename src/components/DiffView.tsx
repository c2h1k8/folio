/** Two files side by side: text with what differs marked, pictures next to each other. */
import { convertFileSrc } from "@tauri-apps/api/core";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState } from "react";
import { dirOf } from "../actions";
import { api, errText } from "../api";
import type { FileSide } from "../compareFiles";
import { diffRows, diffWords, type Row } from "../diff";
import { useStore } from "../store";
import { formatDate, formatSize } from "../view";

const IMAGE = /^(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/;
/** Unchanged lines kept around each change when only the changes are shown. */
const AROUND = 3;
type Shown = Row | { gap: number };

export function DiffView() {
  const pair = useStore((s) => s.fileDiff);
  return pair && <Diff key={pair[0].read + pair[1].read} pair={pair} />;
}

function Diff({ pair }: { pair: [FileSide, FileSide] }) {
  const [texts, setTexts] = useState<[string[], string[]] | null>(null);
  const [state, setState] = useState<"busy" | "text" | "image" | "other">("busy");
  const [same, setSame] = useState<boolean | null>(null);
  const [err, setErr] = useState("");
  const [space, setSpace] = useState(false);
  const [only, setOnly] = useState(false);
  const [at, setAt] = useState(-1);
  const box = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const image = pair.every((p) => IMAGE.test(p.entry.ext) && p.entry.ext !== "svg");

  useEffect(() => {
    box.current?.focus();
    let alive = true;
    const paths = pair.map((p) => p.read);
    void api.fileHashes(paths).then((h) => alive && setSame(h[0].sha256 === h[1].sha256), () => {});
    if (image) setState("image");
    else
      void Promise.all(paths.map(api.readText)).then(
        ([a, b]) => {
          if (!alive) return;
          if (a === null || b === null) return setState("other");
          const lines = (t: string) => t.split(/\r\n|\r|\n/);
          setTexts([lines(a), lines(b)]);
          setState("text");
        },
        (e) => alive && (setErr(errText(e)), setState("other")),
      );
    return () => {
      alive = false;
    };
  }, [pair, image]);

  const rows = useMemo(() => (texts ? diffRows(texts[0], texts[1], space) : []), [texts, space]);
  // Long files with few changes start with just the changes.
  useEffect(() => setOnly(rows.length > 300 && rows.some((r) => !r.same)), [texts]); // eslint-disable-line
  const shown = useMemo<Shown[]>(() => {
    if (!only) return rows;
    const keep = new Uint8Array(rows.length);
    rows.forEach((r, i) => !r.same && keep.fill(1, Math.max(0, i - AROUND), i + AROUND + 1));
    const out: Shown[] = [];
    for (let i = 0; i < rows.length; ) {
      if (keep[i]) out.push(rows[i++]);
      else {
        const from = i;
        while (i < rows.length && !keep[i]) i++;
        out.push({ gap: i - from });
      }
    }
    return out;
  }, [rows, only]);
  /** Where each run of changed lines starts. */
  const changes = useMemo(() => shown.flatMap((r, i) => (!("gap" in r) && !r.same && (i === 0 || "gap" in shown[i - 1] || (shown[i - 1] as Row).same) ? [i] : [])), [shown]);
  const virt = useVirtualizer({ count: shown.length, getScrollElement: () => scroll.current, estimateSize: () => 20, overscan: 20 });
  useEffect(() => {
    setAt(changes.length ? 0 : -1);
    if (changes.length) virt.scrollToIndex(changes[0], { align: "center" });
  }, [changes, virt]);

  const close = () => useStore.getState().set({ fileDiff: null });
  const step = (d: 1 | -1) => {
    if (!changes.length) return;
    const n = (at + d + changes.length) % changes.length;
    setAt(n);
    virt.scrollToIndex(changes[n], { align: "center" });
  };
  const verdict =
    state === "busy"
      ? "読み込み中…"
      : same
        ? "2 つのファイルはまったく同じです"
        : state === "text"
          ? changes.length
            ? `違うところ ${at + 1} / ${changes.length}`
            : space
              ? "空白のほかに違いはありません"
              : "文字は同じです。改行コードか文字コードが違います"
          : same === false
            ? "中身が違います"
            : "確認中…";

  return (
    <div className="overlay center" onMouseDown={close}>
      <div
        ref={box}
        className="dialog diff"
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.metaKey || e.ctrlKey || e.altKey) return;
          if (e.key === "Escape") close();
          else if (e.key === "n" || e.key === "j" || e.key === "ArrowDown") step(1);
          else if (e.key === "p" || e.key === "k" || e.key === "ArrowUp") step(-1);
          else if (e.key === "w") setSpace(!space);
          else if (e.key === "o") setOnly(!only);
          else return;
          e.preventDefault();
        }}
      >
        <div className="diff-heads">
          {pair.map((p, i) => {
            const o = pair[1 - i].entry;
            return (
              <div key={i} className="diff-head">
                <b title={p.entry.path}>{p.entry.name}</b>
                <span className="diff-dir" title={p.entry.path}>{dirOf(p.entry.path)}</span>
                <span>
                  {formatSize(p.entry.size)} ・ {formatDate(p.entry.modified)}
                  {p.entry.modified > o.modified && <em>新しい</em>}
                </span>
              </div>
            );
          })}
        </div>
        {state === "text" ? (
          <div ref={scroll} className="diff-body">
            <div style={{ height: virt.getTotalSize(), position: "relative" }}>
              {virt.getVirtualItems().map((v) => {
                const r = shown[v.index];
                const on = at >= 0 && v.index >= changes[at] && !("gap" in r) && !r.same && !shown.slice(changes[at], v.index).some((x) => "gap" in x || x.same);
                return (
                  <div key={v.index} ref={virt.measureElement} data-index={v.index} className={`diff-row${on ? " on" : ""}`} style={{ transform: `translateY(${v.start}px)` }}>
                    {"gap" in r ? <button className="diff-gap" onClick={() => setOnly(false)}>同じ {r.gap} 行</button> : <Line row={r} texts={texts!} />}
                  </div>
                );
              })}
            </div>
          </div>
        ) : state === "image" ? (
          <div className="diff-images">
            {pair.map((p, i) => <Picture key={i} src={convertFileSrc(p.read)} />)}
          </div>
        ) : (
          <div className="diff-none">{state === "busy" ? <span className="spin" /> : err || "文字として読めないファイルです。同じ中身かどうかだけを確かめました"}</div>
        )}
        <div className="dialog-buttons">
          <span className="set-desc batch-status">{verdict}</span>
          {state === "text" && (
            <>
              <label className="check small"><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} />違うところだけ <kbd>o</kbd></label>
              <label className="check small"><input type="checkbox" checked={space} onChange={(e) => setSpace(e.target.checked)} />空白の違いを無視 <kbd>w</kbd></label>
              <button className="btn" disabled={!changes.length} onClick={() => step(-1)}>前へ <kbd>p</kbd></button>
              <button className="btn" disabled={!changes.length} onClick={() => step(1)}>次へ <kbd>n</kbd></button>
            </>
          )}
          <button className="btn" onClick={close}>閉じる <kbd>Esc</kbd></button>
        </div>
      </div>
    </div>
  );
}

function Line({ row, texts }: { row: Row; texts: [string[], string[]] }) {
  const a = row.a === null ? null : texts[0][row.a];
  const b = row.b === null ? null : texts[1][row.b];
  const words = !row.same && a !== null && b !== null ? diffWords(a, b) : null;
  const side = (n: number | null, t: string | null, w: [string, boolean][] | undefined, cls: string) => (
    <>
      <span className="diff-no">{n === null ? "" : n + 1}</span>
      <span className={`diff-text${t === null ? " none" : row.same ? "" : ` ${cls}`}`}>{w ? w.map(([s, d], i) => (d ? <mark key={i}>{s}</mark> : s)) : t || " "}</span>
    </>
  );
  return (
    <>
      {side(row.a, a, words?.[0], "del")}
      {side(row.b, b, words?.[1], "add")}
    </>
  );
}

function Picture({ src }: { src: string }) {
  const [size, setSize] = useState("");
  return (
    <figure>
      <img src={src} draggable={false} onLoad={(e) => setSize(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight} px`)} />
      <figcaption>{size}</figcaption>
    </figure>
  );
}
