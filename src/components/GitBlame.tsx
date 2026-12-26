/** Who wrote each line of a file, and when. */
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import { api, errText, type GitBlame, type GitWriter } from "../api";
import { formatDate } from "../view";
import { nameOf, type GitCtx } from "./GitParts";

export function Blame({ ctx, at, path, onCommit, onBefore }: {
  ctx: GitCtx;
  /** As of this commit ("": the file as it is now). */
  at: string;
  path: string;
  onCommit: (w: GitWriter) => void;
  onBefore: (id: string, path: string) => void;
}) {
  const { root } = ctx.git;
  const [data, setData] = useState<GitBlame | null>(null);
  const [note, setNote] = useState("");
  const [sel, setSel] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    setNote("");
    void api.gitBlame(root, at, path).then((d) => alive && setData(d), (e) => alive && (setData(null), setNote(errText(e))));
    return () => {
      alive = false;
    };
  }, [root, at, path, ctx.refs]);

  const lines = data?.lines ?? [];
  const now = lines[Math.min(sel, lines.length - 1)];
  const who = now && data!.commits[now[0]];
  const virt = useVirtualizer({ count: lines.length, getScrollElement: () => scroll.current, estimateSize: () => 20, overscan: 25 });
  const go = (to: number) => {
    const i = Math.max(0, Math.min(to, lines.length - 1));
    setSel(i);
    virt.scrollToIndex(i);
  };
  /** To where someone else's lines begin. */
  const jump = (d: 1 | -1) => {
    let i = sel;
    while (lines[i + d] && lines[i + d][0] === now[0]) i += d;
    if (lines[i + d]) go(i + d);
  };
  const before = () => who?.before && onBefore(...who.before);
  const show = () => who?.id && onCommit(who);

  ctx.keys.current = (e) => {
    if (!now) return false;
    if (e.key === "j" || e.key === "ArrowDown") go(sel + 1);
    else if (e.key === "k" || e.key === "ArrowUp") go(sel - 1);
    else if (e.key === "n") jump(1);
    else if (e.key === "p") jump(-1);
    else if (e.key === "PageDown") go(sel + 20);
    else if (e.key === "PageUp") go(sel - 20);
    else if (e.key === "g" || e.key === "Home") go(0);
    else if (e.key === "G" || e.key === "End") go(lines.length - 1);
    else if (e.key === "Enter" || e.key === "l") show();
    else if (e.key === "[") before();
    else return false;
    return true;
  };

  return (
    <>
      <div className="git-now">
        <b>{nameOf(path)}</b>
        <span>{at ? `${at.slice(0, 10)} の時点` : "今のファイル"}</span>
        <span className="git-verdict">{who && (who.id ? `${who.subject}（${who.author}、${formatDate(who.at)}）` : "まだコミットしていない行")}</span>
      </div>
      <div className="git-blame" ref={scroll}>
        {note && <div className="git-clean">{note}</div>}
        <div style={{ height: virt.getTotalSize(), position: "relative" }}>
          {virt.getVirtualItems().map((v) => {
            const [c, text] = lines[v.index];
            const w = data!.commits[c];
            const first = lines[v.index - 1]?.[0] !== c;
            return (
              <div key={v.index} ref={virt.measureElement} data-index={v.index} className={`blame-row${v.index === sel ? " on" : now && now[0] === c ? " kin" : ""}${first ? " first" : ""}`} style={{ transform: `translateY(${v.start}px)` }} onClick={() => setSel(v.index)} onDoubleClick={show}>
                <span className="blame-who" title={w.id && `${w.subject}\n${w.author} ・ ${formatDate(w.at)}`}>{first && (w.id ? <><b>{w.subject}</b><span>{w.author}</span>{formatDate(w.at).slice(0, 10)}</> : <b>まだコミットしていない</b>)}</span>
                <span className="diff-no">{v.index + 1}</span>
                <span className="blame-text">{text || " "}</span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="dialog-buttons">
        <span className="git-hint"><kbd>n</kbd> <kbd>p</kbd> 次 / 前のコミットの行へ</span>
        <span className="grow" />
        <button className="btn" disabled={!who?.before} title="このコミットのひとつ前の版で、行ごとの作者を見ます" onClick={before}>この行が変わる前の版 <kbd>[</kbd></button>
        <button className="btn" disabled={!who?.id} onClick={show}>この行を変えたコミット <kbd>Enter</kbd></button>
      </div>
    </>
  );
}
