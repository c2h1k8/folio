import { useEffect, useState } from "react";
import { api, type Choice, type JobConflict } from "../api";
import { useJobs } from "../jobs";
import { composing } from "../platform";
import { formatDate, formatSize } from "../view";
import { focusOnce } from "../focus";

const name = (p: string) => p.split(/[\\/]/).pop() ?? p;

function eta(bytesLeft: number, rate: number) {
  if (rate <= 0) return "";
  const s = Math.round(bytesLeft / rate);
  if (s < 60) return `残り ${s} 秒`;
  if (s < 3600) return `残り ${Math.round(s / 60)} 分`;
  return `残り ${(s / 3600).toFixed(1)} 時間`;
}

/** Running copy / move jobs, bottom right. Short jobs never show (the panel appears after 0.5 s). */
export function JobsPanel() {
  const jobs = Object.values(useJobs((s) => s.jobs));
  if (!jobs.length) return null;
  return (
    <div className="jobs">
      {jobs.map((j) => {
        const p = j.progress;
        const pct = p && p.totalBytes ? Math.min(100, (p.doneBytes / p.totalBytes) * 100) : p?.totalFiles ? Math.min(100, (p.doneFiles / p.totalFiles) * 100) : 0;
        return (
          <div key={j.id} className="job">
            <div className="job-head">
              <span className="job-label">{j.label}</span>
              <span className="job-btns">
                <button className="icon-btn" title={p?.paused ? "再開" : "一時停止"} onClick={() => void api.jobControl(j.id, p?.paused ? "resume" : "pause")}>
                  {p?.paused ? "▶" : "❚❚"}
                </button>
                <button className="icon-btn" title="中止" onClick={() => void api.jobControl(j.id, "cancel")}>✕</button>
              </span>
            </div>
            <div className={`job-bar${!p || p.scanning ? " busy" : ""}`}>
              <div style={{ width: `${pct}%` }} />
            </div>
            <div className="job-meta">
              {!p || p.scanning ? (
                p?.doneFiles ? `確認中… ${p.doneFiles.toLocaleString()} 項目` : "準備中…"
              ) : !p.totalBytes && !p.doneBytes ? (
                <span>{p.doneFiles.toLocaleString()} / {p.totalFiles.toLocaleString()}</span>
              ) : (
                <>
                  <span>{formatSize(p.doneBytes)} / {formatSize(p.totalBytes)} · {p.doneFiles}/{p.totalFiles} 項目</span>
                  <span>{p.paused ? "一時停止中" : `${formatSize(p.bytesPerSec)}/秒 ${eta(p.totalBytes - p.doneBytes, p.bytesPerSec)}`}</span>
                </>
              )}
            </div>
            {p?.current && <div className="job-current" title={p.current}>{name(p.current)}</div>}
          </div>
        );
      })}
    </div>
  );
}

/** "An item with the same name already exists": asked one clash at a time. */
export function ConflictDialog() {
  const c = useJobs((s) => s.conflicts[0]);
  const [all, setAll] = useState(false);
  useEffect(() => setAll(false), [c?.id]);
  if (!c) return null;
  const answer = (choice: Choice) => {
    void api.jobResolve(c.id, choice, all);
    useJobs.setState((s) => ({ conflicts: s.conflicts.slice(1) }));
  };
  const newer = c.fromModified > c.toModified ? "from" : c.fromModified < c.toModified ? "to" : null;
  return (
    <div className="overlay center">
      <div
        className="dialog conflict"
        onKeyDown={(e) => {
          if (composing(e)) return;
          const k = e.key.toLowerCase();
          if (k === "r") answer("replace");
          else if (k === "s") answer("skip");
          else if (k === "b" || e.key === "Enter") answer("keepBoth");
          else if (k === "n") answer("newer");
          else if (e.key === "Escape") void api.jobControl(c.id, "cancel").then(() => useJobs.setState((s) => ({ conflicts: s.conflicts.filter((x) => x.id !== c.id) })));
        }}
        tabIndex={-1}
        ref={focusOnce}
      >
        <h3>「{name(c.to)}」はすでにあります</h3>
        <div className="conflict-cmp">
          <Side label="コピーするもの" c={c} side="from" newer={newer === "from"} />
          <Side label="コピー先にあるもの" c={c} side="to" newer={newer === "to"} />
        </div>
        <label className="check small">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          以降の同じ名前すべてに適用
        </label>
        <div className="dialog-buttons">
          <button className="btn ghost" onClick={() => void api.jobControl(c.id, "cancel")}>中止 <kbd>Esc</kbd></button>
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={() => answer("skip")}>スキップ <kbd>S</kbd></button>
          {!c.isDir && <button className="btn" onClick={() => answer("newer")}>新しい方を残す <kbd>N</kbd></button>}
          <button className="btn" onClick={() => answer("replace")}>{c.isDir ? "結合" : "置き換える"} <kbd>R</kbd></button>
          <button className="btn primary" onClick={() => answer("keepBoth")}>両方残す <kbd>B</kbd></button>
        </div>
      </div>
    </div>
  );
}

function Side({ label, c, side, newer }: { label: string; c: JobConflict; side: "from" | "to"; newer: boolean }) {
  const size = side === "from" ? c.fromSize : c.toSize;
  const mod = side === "from" ? c.fromModified : c.toModified;
  return (
    <div className="conflict-side">
      <div className="set-desc">{label}</div>
      <div className="conflict-path" title={side === "from" ? c.from : c.to}>{side === "from" ? c.from : c.to}</div>
      <div className="conflict-meta">
        {!c.isDir && <span>{formatSize(size)}</span>}
        <span>{formatDate(mod)}</span>
        {newer && <span className="conflict-newer">新しい</span>}
      </div>
    </div>
  );
}
