/** What has the files open that couldn't be moved, renamed or deleted (or were asked about). */
import { useEffect, useRef, useState } from "react";
import { api, errText, type FileUser } from "../api";
import { nameOf } from "../actions";
import { composing, isWindows } from "../platform";
import { useStore } from "../store";

export function InUse() {
  const q = useStore((s) => s.inUse);
  return q && <Users key={q.paths.join("\n")} {...q} />;
}

function Users({ paths, text, who, retry }: NonNullable<ReturnType<typeof useStore.getState>["inUse"]>) {
  const [list, setList] = useState<FileUser[] | null>(who ?? null);
  const [err, setErr] = useState("");
  const [sel, setSel] = useState(0);
  /** Asked to close, and since when. */
  const [asked, setAsked] = useState<Record<number, number>>({});
  const box = useRef<HTMLDivElement>(null);
  const covered = useStore((s) => !!s.dialog);
  useEffect(() => {
    if (!covered) box.current?.focus();
  }, [covered]);

  const look = useRef(async () => {});
  look.current = () => api.whoUses(paths).then((l) => (setList(l), setErr("")), (e) => setErr(errText(e)));
  // Programs get closed meanwhile: looked at again and again, one look at a time.
  useEffect(() => {
    let on = true;
    let t = 0;
    const again = () => void look.current().then(() => on && (t = window.setTimeout(again, 2000)));
    if (who) t = window.setTimeout(again, 2000);
    else again();
    return () => {
      on = false;
      clearTimeout(t);
    };
  }, []); // eslint-disable-line

  const now = list?.[Math.min(sel, list.length - 1)];
  const close = () => useStore.getState().set({ inUse: null });
  const go = () => {
    close();
    retry?.();
  };
  const stop = (u = now, force = false) => {
    if (!u || u.kind !== "app") return;
    const run = () => {
      setErr("");
      setAsked((a) => ({ ...a, [u.pid]: Date.now() }));
      void api.closeUser(paths, u.pid, force).then(() => look.current(), (e) => setErr(errText(e)));
    };
    if (!force) return run();
    useStore.getState().set({ dialog: { title: `「${u.name}」を強制的に終了しますか？`, message: "このアプリで保存していない内容は、すべて失われます。", confirmLabel: "強制的に終了", danger: true, onConfirm: run } });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (composing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "Escape") close();
    else if (e.key === "Enter") {
      if ((e.target as HTMLElement).tagName === "BUTTON") return;
      go();
    } else if (e.key === "j" || e.key === "ArrowDown") setSel(Math.min(sel + 1, (list?.length ?? 1) - 1));
    else if (e.key === "k" || e.key === "ArrowUp") setSel(Math.max(sel - 1, 0));
    else if (e.key === "x") stop();
    else if (e.key === "X") stop(now, true);
    else return;
    e.preventDefault();
  };
  const free = list && !list.length;
  const what = paths.length === 1 ? `「${nameOf(paths[0])}」` : `${paths.length} 項目`;
  return (
    <div className="overlay center" onMouseDown={close}>
      <div ref={box} className="dialog wide in-use" tabIndex={-1} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <h3>{free ? `${what}を使っているアプリはありません` : `${what}を使っているアプリ`}</h3>
        {text && !free && <p>{text}</p>}
        {free && !retry && isWindows && <p>フォルダを開いているだけのアプリ（ターミナルやエクスプローラなど）は、ここに出ないことがあります。</p>}
        {!list && !err && <p><span className="spin" /> 調べています…</p>}
        {err && <p className="err">{err}</p>}
        {!!list?.length && (
          <div className="in-use-list">
            {list.map((u, i) => (
              <div key={u.pid} className={`in-use-app${u === now ? " on" : ""}`} onClick={() => setSel(i)}>
                <b>{u.name || "名前のわからないアプリ"}</b>
                <span>{u.kind === "self" ? "Folio 自身（プレビューやコピーの途中かもしれません）" : u.kind === "system" ? "システムの一部のため、ここからは閉じられません" : asked[u.pid] ? "閉じるように頼みました。保存の確認が出ていないか見てください" : `プロセス ${u.pid}`}</span>
              </div>
            ))}
          </div>
        )}
        <div className="dialog-buttons">
          {!free && <button className="btn danger" disabled={now?.kind !== "app"} onClick={() => stop(now, true)}>強制的に終了… <kbd>⇧X</kbd></button>}
          {!free && <button className="btn" disabled={now?.kind !== "app"} onClick={() => stop()}>アプリを閉じる <kbd>x</kbd></button>}
          <span className="grow" />
          <button className="btn" onClick={close}>{retry ? "やめる" : "閉じる"} <kbd>Esc</kbd></button>
          {retry && <button className={`btn${free ? " primary" : ""}`} onClick={go}>もう一度試す <kbd>Enter</kbd></button>}
        </div>
      </div>
    </div>
  );
}
