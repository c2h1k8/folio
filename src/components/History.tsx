/** Two dialogs: the operations that can be taken back, and where a file came from. */
import { useEffect, useRef, useState } from "react";
import * as A from "../actions";
import { api, errText, type FileEvent, type Origin } from "../api";
import { useStore } from "../store";
import { describe, redoLast, undoOp, useHistory } from "../undo";
import { formatDate } from "../view";

const nameOf = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

export function HistoryView() {
  const open = useStore((s) => s.historyOpen);
  const { stack, undone } = useHistory();
  const [at, setAt] = useState(0);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const list = [...stack].reverse();
  const cur = Math.min(at, list.length - 1);
  useEffect(() => {
    if (!open) return;
    setAt(0);
    ref.current?.focus();
  }, [open]);
  useEffect(() => void ref.current?.querySelector(".history-row.on")?.scrollIntoView({ block: "nearest" }), [cur, open]);
  if (!open) return null;
  const close = () => useStore.getState().set({ historyOpen: false });
  const run = async (f: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    await f();
    setBusy(false);
    ref.current?.focus();
  };
  return (
    <div className="overlay center" onMouseDown={close}>
      <div
        ref={ref}
        className="dialog wide history"
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") close();
          else if (e.key === "ArrowDown" || e.key === "j") setAt(Math.min(cur + 1, list.length - 1));
          else if (e.key === "ArrowUp" || e.key === "k") setAt(Math.max(cur - 1, 0));
          else if (e.key === "Enter" && list[cur] && e.target === e.currentTarget) void run(() => undoOp(list[cur].id));
          else return;
          e.preventDefault();
        }}
      >
        <h3>操作の履歴</h3>
        {undone.length > 0 && (
          <div className="history-redo">
            <span>元に戻した操作: {undone.at(-1)!.label}（{describe(undone.at(-1)!)}）</span>
            <button className="btn small" disabled={busy} onClick={() => void run(redoLast)}>やり直す</button>
          </div>
        )}
        {list.length ? (
          <div className="history-list">
            {list.map((op, i) => (
              <div key={op.id} className={`history-row${i === cur ? " on" : ""}`} onMouseDown={() => setAt(i)}>
                <span className="history-label">{op.label}</span>
                <span className="history-what" title={describe(op)}>{describe(op)}</span>
                <span className="history-at">{formatDate(op.at, "relative")}</span>
                <button className="btn small" disabled={busy} title={formatDate(op.at)} onClick={() => void run(() => undoOp(op.id))}>元に戻す</button>
              </div>
            ))}
          </div>
        ) : (
          <p>まだ操作はありません。移動・コピー・名前の変更・ゴミ箱などがここに残り、Folio を開き直しても元に戻せます。</p>
        )}
        <div className="dialog-buttons">
          <button className="btn" onClick={close}>閉じる <kbd>Esc</kbd></button>
        </div>
      </div>
    </div>
  );
}

const WEB = "web";
/** A step in words: what happened, and the place it came from. */
function wordsOf(e: FileEvent): [what: string, from: string, path: string | null] {
  if (e.kind === "create") return [e.from, "", null];
  if (e.kind === "copy") return ["コピー", e.from, e.from];
  const same = A.dirOf(e.from) === A.dirOf(e.to);
  return same ? ["名前の変更", `元の名前: ${nameOf(e.from)}`, null] : ["移動", e.from, e.from];
}

/** Where the file came from, newest first (in the preview panel and in the dialog). */
export function OriginList({ path, quiet = false }: { path: string; quiet?: boolean }) {
  const [origin, setOrigin] = useState<Origin | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    setOrigin(null);
    setErr("");
    const t = setTimeout(() => void api.origin(path).then((o) => alive && setOrigin(o), (e) => alive && setErr(errText(e))), quiet ? 150 : 0);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [path, quiet]);
  if (err) return quiet ? null : <p className="err">{err}</p>;
  if (!origin) return null;
  const { steps, copies, url, page } = origin;
  if (!steps.length && !copies.length && !url) return quiet ? null : <p>記録はありません。Folio で行った移動・コピー・名前の変更と、ダウンロード元が残ります。</p>;
  const go = (p: string) => {
    const s = useStore.getState();
    s.set({ originOf: null });
    void s.navigate(s.activePane, A.dirOf(p), { focus: nameOf(p) });
  };
  const web = page ?? url;
  return (
    <ol className="origin">
      {steps.map((e, i) => {
        const [what, from, to] = wordsOf(e);
        return (
          <li key={i} className={`o-${e.kind}`}>
            <span className="o-what">{what}<time title={formatDate(e.at)}>{formatDate(e.at, "relative")}</time></span>
            {from && (to && !/^sftp:/i.test(to) ? <button className="o-from" title={`${to}\nクリックでこのフォルダを開く`} onClick={() => go(to)}>{from}</button> : <span className="o-from">{from}</span>)}
          </li>
        );
      })}
      {url && (
        <li className={`o-${WEB}`}>
          <span className="o-what">ダウンロード</span>
          <button className="o-from" title={`${url}${page ? `\nリンクのあったページ: ${page}` : ""}\nクリックでブラウザで開く`} onClick={() => void api.openUrl(web!)}>{hostOf(web!)}</button>
        </li>
      )}
      {copies.map((c) => (
        <li key={c} className="o-made">
          <span className="o-what">このファイルのコピー</span>
          <button className="o-from" title={`${c}\nクリックでこのフォルダを開く`} onClick={() => go(c)}>{c}</button>
        </li>
      ))}
    </ol>
  );
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function OriginView() {
  const path = useStore((s) => s.originOf);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => void (path && ref.current?.focus()), [path]);
  if (!path) return null;
  const close = () => useStore.getState().set({ originOf: null });
  return (
    <div className="overlay center" onMouseDown={close}>
      <div
        ref={ref}
        className="dialog wide"
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape" || (e.key === "Enter" && e.target === e.currentTarget)) close();
        }}
      >
        <h3>「{nameOf(path)}」の来歴</h3>
        <OriginList path={path} />
        <div className="dialog-buttons">
          <button className="btn" onClick={close}>閉じる <kbd>Esc</kbd></button>
        </div>
      </div>
    </div>
  );
}
