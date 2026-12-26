/** Commits put in order before they are sent: moved, joined, renamed, left out (rebase -i). */
import { useEffect, useRef, useState } from "react";
import { api, errText } from "../api";
import { leaderOf, messageOf, todoFor, type How, type TodoItem } from "../gitTodo";
import { composing, isMac, mod } from "../platform";
import type { GitCtx } from "./GitParts";

const HOW: [How, string, string][] = [
  ["pick", "p", "そのまま"],
  ["squash", "s", "下とまとめる"],
  ["fixup", "f", "下とまとめる（メッセージは捨てる）"],
  ["edit", "e", "ここで止まって直す"],
  ["drop", "d", "取り除く"],
];

export function Rewrite({ ctx, base, from, onDone, onRun }: { ctx: GitCtx; /** Everything after it ("": all). */ base: string; /** The oldest of them. */ from: string; onDone: () => void; onRun: (items: ReturnType<typeof todoFor>) => void }) {
  const { git, busy } = ctx;
  const [items, setItems] = useState<TodoItem[]>([]);
  const [sel, setSel] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => void api.gitMessages(git.root, base ? `${base}..HEAD` : "HEAD").then((l) => {
    if (l.some(([id]) => id === from)) return setItems(l.map(([id, message]) => ({ id, message, how: "pick" })));
    ctx.setErr("今のブランチにないコミットです。そのブランチに切り替えてから行ってください");
    onDone();
  }, (e) => ctx.setErr(errText(e))), []); // eslint-disable-line
  useEffect(() => list.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" }), [sel, items]);

  const now = items[sel];
  const lead = now ? leaderOf(items, sel) : -1;
  const change = (i: number, more: Partial<TodoItem>) => setItems(items.map((t, j) => (j === i ? { ...t, ...more } : t)));
  const lost = items.some((_, i) => leaderOf(items, i) < 0);
  const touched = items.some((t) => t.how !== "pick" || (t.text !== undefined && t.text.trim() !== t.message.trim()));
  const [moved, setMoved] = useState(false);
  const empty = items.some((t, i) => t.text !== undefined && leaderOf(items, i) === i && t.how !== "drop" && !t.text.trim());
  const ready = !busy && !lost && !empty && (touched || moved);
  const sent = git.upstream ? Math.max(0, items.length - git.ahead) : 0;

  const move = (d: 1 | -1) => {
    const to = sel + d;
    if (!items[to]) return;
    const next = [...items];
    [next[sel], next[to]] = [next[to], next[sel]];
    setItems(next);
    setMoved(true);
    setSel(to);
  };
  const run = () => ready && onRun(todoFor(items));

  ctx.keys.current = (e) => {
    if (composing(e)) return false;
    if (e.key === "Enter" && mod(e)) return run(), true;
    if (e.target === field.current) {
      if (e.key !== "Escape") return false;
      return ctx.focus(), true;
    }
    if (!now) return false;
    const how = HOW.find(([, k]) => k === e.key);
    if (how) change(sel, { how: how[0] });
    else if (e.key === "j" || e.key === "ArrowDown") e.shiftKey ? move(1) : setSel(Math.min(sel + 1, items.length - 1));
    else if (e.key === "k" || e.key === "ArrowUp") e.shiftKey ? move(-1) : setSel(Math.max(sel - 1, 0));
    else if (e.key === "J") move(1);
    else if (e.key === "K") move(-1);
    else if (e.key === "Enter" || e.key === "c") field.current?.focus();
    else if (e.key === "Escape") onDone();
    else return false;
    return true;
  };

  return (
    <>
      <div className="git-now">
        <b>コミットを整理</b>
        <span>上が新しいコミットです。実行するまで何も変わりません</span>
      </div>
      <div className="git-todo">
        <div className="git-list" ref={list}>
          {items.map((t, i) => (
            <div key={t.id} className={`todo-row${i === sel ? " on" : ""}${t.how === "drop" ? " drop" : t.how === "squash" || t.how === "fixup" ? " into" : ""}`} onClick={() => setSel(i)}>
              <select className="text-input" tabIndex={-1} value={t.how} onChange={(e) => { change(i, { how: e.target.value as How }); ctx.focus(); }}>
                {HOW.map(([v, , l]) => <option key={v} value={v}>{l}</option>)}
              </select>
              <span className="git-subject">{(t.text ?? t.message).split("\n")[0]}</span>
              <span className="git-date">{t.id.slice(0, 7)}</span>
            </div>
          ))}
        </div>
        <div className="git-side">
          <span className="git-hint">{lead < 0 ? "一番下のコミットは、まとめる相手がありません" : now?.how === "drop" ? "このコミットの変更は、履歴からもファイルからもなくなります" : lead !== sel ? `「${items[lead].message.split("\n")[0]}」とまとめた後のメッセージ` : "メッセージ（Enter で直す）"}</span>
          <textarea ref={field} className="text-input" disabled={lead < 0 || now?.how === "drop"} value={lead < 0 ? "" : messageOf(items, lead)} onChange={(e) => change(lead, { text: e.target.value })} />
          {sent > 0 && <span className="git-hint">⚠ Push 済みのコミットが {sent} 件含まれています。整理すると別のコミットになり、Push するには「強制 Push」が必要です。</span>}
        </div>
      </div>
      <div className="dialog-buttons">
        <span className="git-hint">{HOW.map(([v, k, l]) => <span key={v}><kbd>{k}</kbd> {l.replace(/（.*/, v === "fixup" ? "・捨てる" : "")}　</span>)}<kbd>⇧J</kbd> <kbd>⇧K</kbd> 並べ替え</span>
        <span className="grow" />
        <button className="btn" onClick={onDone}>やめる <kbd>Esc</kbd></button>
        <button className="btn primary" disabled={!ready} onClick={run}>実行 <kbd>{isMac ? "⌘" : "Ctrl+"}Enter</kbd></button>
      </div>
    </>
  );
}
