/** Two texts side by side with what differs marked, for comparing files and for Git changes. */
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState } from "react";
import { diffRows, diffWords, type Row } from "../diff";

/** Unchanged lines kept around each change when only the changes are shown. */
const AROUND = 3;
type Shown = Row | { gap: number };

export const splitLines = (t: string) => t.split(/\r\n|\r|\n/);

export function useTextDiff(texts: [string[], string[]] | null, alwaysOnly = false, picking = false) {
  const [space, setSpace] = useState(false);
  const [only, setOnly] = useState(false);
  const [at, setAt] = useState(-1);
  const scroll = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => (texts ? diffRows(texts[0], texts[1], space) : []), [texts, space]);
  // Long files with few changes start with just the changes.
  useEffect(() => setOnly((alwaysOnly || rows.length > 300) && rows.some((r) => !r.same)), [texts]); // eslint-disable-line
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

  /** Lines being chosen: from – to, the cursor at `to`. */
  const [range, setRange] = useState<[number, number] | null>(null);
  const isDiff = (i: number) => !!shown[i] && !("gap" in shown[i]) && !(shown[i] as Row).same;
  /** All of the change that starts here. */
  const choose = (n: number) => {
    if (changes[n] === undefined) return setRange(null);
    let to = changes[n];
    while (isDiff(to + 1)) to++;
    setAt(n);
    setRange([changes[n], to]);
    virt.scrollToIndex(changes[n], { align: "center" });
  };
  // Some lines were staged: on with what comes next.
  const goOn = useRef(-1);
  useEffect(() => {
    if (goOn.current >= 0 && changes.length) choose(Math.min(goOn.current, changes.length - 1));
    else setRange(null);
    goOn.current = -1;
  }, [changes]); // eslint-disable-line
  const chosen = range ? (shown.slice(Math.min(...range), Math.max(...range) + 1).filter((r) => !("gap" in r) && !r.same) as Row[]) : [];
  const pickLine = (i: number, extend: boolean) => {
    if (!isDiff(i)) return;
    setRange([extend && range ? range[0] : i, i]);
    setAt(changes.filter((c) => c <= i).length - 1);
    virt.scrollToIndex(i);
  };
  const pick = {
    on: !!range,
    rows,
    chosen,
    enter: () => choose(Math.max(0, at)),
    leave: () => setRange(null),
    /** The texts are about to change under it. */
    keep: () => (goOn.current = at),
    key: (e: { key: string; shiftKey: boolean }) => {
      if (!range) return false;
      const d = { j: 1, J: 1, ArrowDown: 1, k: -1, K: -1, ArrowUp: -1 }[e.key];
      if (d) {
        let i = range[1] + d;
        while (i >= 0 && i < shown.length && !isDiff(i)) i += d;
        pickLine(i, e.shiftKey);
      } else if (e.key === "n") choose((at + 1) % changes.length);
      else if (e.key === "p") choose((at - 1 + changes.length) % changes.length);
      else if (e.key === "Escape" || e.key === "h" || e.key === "ArrowLeft") setRange(null);
      else return false;
      return true;
    },
  };

  const step = (d: 1 | -1) => {
    if (!changes.length) return;
    const n = (at + d + changes.length) % changes.length;
    setAt(n);
    virt.scrollToIndex(changes[n], { align: "center" });
  };
  /** "" when the two texts are the same. */
  const verdict = changes.length ? `違うところ ${at + 1} / ${changes.length}` : space ? "空白のほかに違いはありません" : "";
  /** The keys of the comparison; false when it is none of them. */
  const key = (k: string, arrows = true) => {
    if (k === "n" || (arrows && (k === "j" || k === "ArrowDown"))) step(1);
    else if (k === "p" || (arrows && (k === "k" || k === "ArrowUp"))) step(-1);
    else if (k === "w") setSpace(!space);
    else if (k === "o") setOnly(!only);
    else return false;
    return true;
  };
  const buttons = (
      <span className="diff-buttons">
        <label className="check small"><input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} />違うところだけ <kbd>o</kbd></label>
        <label className="check small"><input type="checkbox" checked={space} onChange={(e) => setSpace(e.target.checked)} />空白の違いを無視 <kbd>w</kbd></label>
        <button className="btn" disabled={!changes.length} onClick={() => step(-1)}>前へ <kbd>p</kbd></button>
        <button className="btn" disabled={!changes.length} onClick={() => step(1)}>次へ <kbd>n</kbd></button>
      </span>
  );
  const body = (
    <div ref={scroll} className="diff-body">
      <div style={{ height: virt.getTotalSize(), position: "relative" }}>
        {virt.getVirtualItems().map((v) => {
          const r = shown[v.index];
          const on = at >= 0 && v.index >= changes[at] && !("gap" in r) && !r.same && !shown.slice(changes[at], v.index).some((x) => "gap" in x || x.same);
          return (
            <div key={v.index} ref={virt.measureElement} data-index={v.index} className={`diff-row${on && !range ? " on" : ""}${range && chosen.includes(r as Row) ? " picked" : ""}${range?.[1] === v.index ? " cursor" : ""}`} onClick={picking && !("gap" in r) && !r.same ? (e) => getSelection()?.isCollapsed !== false && pickLine(v.index, e.shiftKey) : undefined} style={{ transform: `translateY(${v.start}px)` }}>
              {"gap" in r ? <button className="diff-gap" onClick={() => setOnly(false)}>同じ {r.gap} 行</button> : <Line row={r} texts={texts!} />}
            </div>
          );
        })}
      </div>
    </div>
  );
  return { body, buttons, key, verdict, pick };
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
