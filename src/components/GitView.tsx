/** g s: what changed in the Git repository, with the differences; stage, commit, push and pull. */
import { useCallback, useEffect, useRef, useState } from "react";
import { dirOf } from "../actions";
import { api, errText, type GitChange, type GitChanges } from "../api";
import { composing, isMac, isWindows, join, mod } from "../platform";
import { useStore } from "../store";
import { recordUndo, undoButton, type Step } from "../undo";
import { splitLines, useTextDiff } from "./TextDiff";

type Item = { file: GitChange; staged: boolean };
const keyOf = (i: Item) => `${i.staged ? "s" : "w"}:${i.file.path}`;
const MARK: Record<string, [string, string]> = {
  M: ["mod", "変更"], T: ["mod", "種類の変更"], A: ["add", "追加"], C: ["add", "コピー"], D: ["del", "削除"], R: ["mod", "名前の変更"], "?": ["new", "新しいファイル"], U: ["conflict", "競合（両方で変更）"],
};
const nameOf = (p: string) => p.replace(/\/$/, "").split("/").pop()!;

export async function openGit() {
  const s = useStore.getState();
  const { path } = s.tab();
  if (path.includes("://") || /\.zip([\\/]|$)/i.test(path)) return void s.toast({ kind: "info", text: "このフォルダでは Git を使えません" });
  try {
    s.set({ gitView: await api.gitChanges(path) });
  } catch (e) {
    s.toast({ kind: "info", text: errText(e) });
  }
}

/** The marks in the panes, after something was staged or committed (no file changed, so nothing tells them). */
function refreshMarks() {
  const s = useStore.getState();
  if (!s.settings.gitStatus) return;
  for (const p of s.panes) {
    const { id, path } = p.tabs[p.active];
    if (!path.includes("://")) void api.gitStatus(path).then((git) => useStore.getState().patchTab(id, { git }), () => {});
  }
}

export function GitView() {
  const start = useStore((s) => s.gitView);
  return start && <Git key={start.root} start={start} />;
}

function Git({ start }: { start: GitChanges }) {
  const [git, setGit] = useState(start);
  const items: Item[] = [
    ...git.files.filter((f) => f.index).map((file) => ({ file, staged: true })),
    ...git.files.filter((f) => f.work).map((file) => ({ file, staged: false })),
  ];
  const staged = items.filter((i) => i.staged).length;
  const [sel, setSel] = useState(0);
  const now: Item | undefined = items[Math.min(sel, items.length - 1)];
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [asking, setAsking] = useState<Item | null>(null);
  const [message, setMessage] = useState("");
  const [texts, setTexts] = useState<[string[], string[]] | null>(null);
  const [note, setNote] = useState("");
  const diff = useTextDiff(texts, true);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);

  const close = useCallback(() => {
    useStore.getState().set({ gitView: null });
    refreshMarks();
  }, []);
  useEffect(() => box.current?.focus(), []);
  useEffect(() => list.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" }), [sel, git]);

  // The differences of the chosen file, read again when anything changed.
  const key = now && keyOf(now);
  useEffect(() => {
    if (!now) return setTexts(null);
    let alive = true;
    const t = setTimeout(
      () =>
        void api.gitSides(git.root, now.file, now.staged).then(
          ([a, b]) => {
            if (!alive) return;
            const readable = a !== null && b !== null;
            setNote(readable ? "" : "文字として読めないファイルです");
            setTexts(readable ? [splitLines(a), splitLines(b)] : null);
          },
          (e) => alive && (setTexts(null), setNote(errText(e))),
        ),
      60,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key, git]); // eslint-disable-line

  /** Does something, then shows how things stand (also when it failed half way). */
  const run = async (what: string, f?: () => Promise<unknown>) => {
    if (busy) return false;
    setBusy(what);
    setErr("");
    let ok = true;
    try {
      await f?.();
    } catch (e) {
      setErr(errText(e));
      ok = false;
    }
    try {
      setGit(await api.gitChanges(git.root));
    } catch (e) {
      setErr(errText(e));
      ok = false;
    }
    setBusy("");
    return ok;
  };

  const paths = (l: Item[]) => l.flatMap((i) => (i.staged && i.file.old ? [i.file.path, i.file.old] : [i.file.path]));
  /** The keyboard goes on where it is: to the next file, as the staged one moves away. */
  const stage = (l: Item[], on: boolean) => {
    if (!l.length) return;
    const next = items.slice(sel + 1).find((i) => i.staged !== on && !l.includes(i)) ?? items.find((i) => i.staged !== on && !l.includes(i));
    void run(on ? "ステージしています" : "ステージから外しています", () => api.gitStage(git.root, paths(l), on)).then((ok) => ok && next && setGoto(keyOf(next)));
  };
  const [goto, setGoto] = useState("");
  useEffect(() => {
    const i = items.findIndex((x) => keyOf(x) === goto);
    if (goto && i >= 0) setSel(i);
    if (goto) setGoto("");
  }, [goto]); // eslint-disable-line

  const native = (p: string) => join(git.root, isWindows ? p.replace(/\//g, "\\") : p);
  const discard = (i: Item) => {
    setAsking(null);
    const { path, work } = i.file;
    const full = native(path.replace(/\/$/, ""));
    void run("元に戻しています", async () => {
      const steps: Step[] = [];
      if (work !== "D") steps.push({ t: "trash", paths: [full], trashed: await api.trashPaths([full]) });
      try {
        if (work !== "?") {
          await api.gitRestore(git.root, [path]);
          steps.push({ t: "create", paths: [full] });
        }
      } finally {
        const op = steps.length ? recordUndo("Git の変更を取り消す", steps) : null;
        if (op) useStore.getState().toast({ kind: "success", text: `「${nameOf(path)}」の変更を取り消しました${work === "D" ? "" : "（取り消す前のファイルはゴミ箱にあります）"}`, action: undoButton(op) });
      }
    });
  };
  const commit = () => {
    if (!message.trim() || !staged) return;
    void run("コミットしています", () => api.gitCommit(git.root, message.trim())).then((ok) => {
      if (!ok) return;
      setMessage("");
      box.current?.focus();
      useStore.getState().toast({ kind: "success", text: "コミットしました" });
    });
  };
  const sync = (push: boolean) =>
    void run(push ? "送信しています" : "取り込んでいます", () => api.gitSync(git.root, push, git.upstream)).then((ok) => ok && useStore.getState().toast({ kind: "success", text: push ? "送信しました（push）" : "取り込みました（pull）" }));
  const show = () => {
    if (!now || now.file.work === "D" || (now.staged && now.file.index === "D")) return;
    close();
    const s = useStore.getState();
    const full = native(now.file.path.replace(/\/$/, ""));
    void s.navigate(s.activePane, dirOf(full), { focus: nameOf(now.file.path) });
  };
  const ask = () => {
    if (!now) return;
    if (now.staged) return setErr("ステージ済みの変更は、先に Space でステージから外してください");
    if (now.file.work === "U") return setErr("競合しているファイルは、エディタで直してからステージしてください");
    setAsking(now);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (composing(e)) return;
    if (e.target === field.current) {
      if (e.key === "Escape") box.current?.focus();
      else if (e.key === "Enter" && mod(e)) commit();
      else return;
      return e.preventDefault();
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (asking) {
      if (e.key === "Enter") discard(asking);
      else if (e.key === "Escape") setAsking(null);
      return e.preventDefault();
    }
    // (Enter and Space on a button press that button.)
    if ((e.key === "Enter" || e.key === " ") && (e.target as HTMLElement).closest("button, input")) return;
    if (e.key === "Escape") close();
    else if (e.key === "j" || e.key === "ArrowDown") setSel(Math.min(sel + 1, items.length - 1));
    else if (e.key === "k" || e.key === "ArrowUp") setSel(Math.max(Math.min(sel, items.length - 1) - 1, 0));
    else if (e.key === " ") now && stage([now], !now.staged);
    else if (e.key === "a") staged < items.length ? stage(items.filter((i) => !i.staged), true) : stage(items, false);
    else if (e.key === "c") field.current?.focus();
    else if (e.key === "x") ask();
    else if (e.key === "Enter") show();
    else if (e.key === "r") void run("読み直しています");
    else if (e.key === "P") sync(true);
    else if (e.key === "F") sync(false);
    else if (!diff.key(e.key, false)) return;
    e.preventDefault();
  };

  const group = (on: boolean) => {
    const l = items.filter((i) => i.staged === on);
    if (!l.length) return null;
    return (
      <>
        <div className="git-group">
          <span>{on ? "ステージ済み" : "変更"} {l.length}</span>
          <button className="btn small ghost" disabled={!!busy} onClick={() => stage(l, !on)}>{on ? "すべて外す" : "すべてステージ"}</button>
        </div>
        {l.map((i) => {
          const mark = i.staged ? i.file.index : i.file.work;
          const dir = i.file.path.replace(/\/$/, "").split("/").slice(0, -1).join("/");
          return (
            <div key={keyOf(i)} className={`git-file${i === now ? " on" : ""}`} title={`${i.file.old ? `${i.file.old} → ` : ""}${i.file.path}（${MARK[mark]?.[1] ?? mark}）`} onClick={() => setSel(items.indexOf(i))} onDoubleClick={show}>
              <input type="checkbox" tabIndex={-1} checked={on} disabled={!!busy} title={on ? "ステージから外す" : "ステージする"} onClick={(e) => e.stopPropagation()} onChange={() => stage([i], !on)} />
              <span className={`git-mark git-${MARK[mark]?.[0] ?? "mod"}`}>{mark}</span>
              <span className="git-name">{nameOf(i.file.path)}</span>
              <span className="git-dir">{dir}</span>
            </div>
          );
        })}
      </>
    );
  };

  return (
    <div className="overlay center" onMouseDown={close}>
      <div ref={box} className="dialog diff git" tabIndex={-1} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <div className="git-head">
          <b>{git.branch}</b>
          {git.ahead > 0 && <span className="git-ab" title="まだ送信していないコミット">↑{git.ahead}</span>}
          {git.behind > 0 && <span className="git-ab" title="まだ取り込んでいないコミット（前回の確認時点）">↓{git.behind}</span>}
          <span className="git-root">{git.root}</span>
          <button className="btn small" disabled={!!busy || !git.upstream} title={git.upstream ? "サーバーの新しいコミットを取り込みます（pull）" : "このブランチはまだサーバーにありません"} onClick={() => sync(false)}>取り込む <kbd>⇧F</kbd></button>
          <button className="btn small" disabled={!!busy || (git.upstream && !git.ahead)} title={git.upstream ? "コミットをサーバーへ送ります（push）" : "このブランチをサーバーに作って送ります（push）"} onClick={() => sync(true)}>送信 <kbd>⇧P</kbd></button>
        </div>
        <div className="git-body">
          <div className="git-side">
            <div className="git-list" ref={list}>
              {group(true)}
              {group(false)}
              {!items.length && <div className="git-clean">変更はありません</div>}
            </div>
            <textarea ref={field} className="text-input" rows={3} value={message} placeholder="コミットメッセージ（c）" onChange={(e) => setMessage(e.target.value)} />
            <button className="btn primary" disabled={!!busy || !staged || !message.trim()} title={staged ? "" : "コミットするファイルを、先に Space でステージしてください"} onClick={commit}>
              {staged ? `${staged} 件をコミット` : "コミット"} <kbd>{isMac ? "⌘" : "Ctrl+"}Enter</kbd>
            </button>
          </div>
          <div className="git-diff">
            {now && <div className="git-now"><b>{nameOf(now.file.path)}</b><span>{now.staged ? "前回のコミット → ステージ済み" : now.file.work === "?" ? "新しいファイル" : "ステージ済み（なければ前回のコミット）→ 今のファイル"}</span></div>}
            {texts ? diff.body : <div className="diff-none">{note}</div>}
          </div>
        </div>
        {err && <pre className="git-err">{err}</pre>}
        <div className="dialog-buttons">
          {asking ? (
            <>
              <span className="set-desc batch-status">
                {asking.file.work === "?" ? `「${nameOf(asking.file.path)}」をゴミ箱に入れますか？` : `「${nameOf(asking.file.path)}」の変更を取り消しますか？${asking.file.work === "D" ? "" : "今のファイルはゴミ箱に残ります"}`}
              </span>
              <button className="btn danger" onClick={() => discard(asking)}>{asking.file.work === "?" ? "ゴミ箱に入れる" : "取り消す"} <kbd>Enter</kbd></button>
              <button className="btn" onClick={() => setAsking(null)}>やめる <kbd>Esc</kbd></button>
            </>
          ) : (
            <>
              <span className="set-desc batch-status">{busy ? <><span className="spin" /> {busy}…</> : texts ? diff.verdict || "文字は同じです" : ""}</span>
              {texts && diff.buttons}
              <button className="btn" disabled={!now || !!busy} onClick={() => now && stage([now], !now.staged)}>{now?.staged ? "外す" : "ステージ"} <kbd>Space</kbd></button>
              <button className="btn" disabled={!now || now.staged || !!busy} onClick={ask}>変更を取り消す <kbd>x</kbd></button>
              <button className="btn" onClick={close}>閉じる <kbd>Esc</kbd></button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
