/** Two files side by side: text with what differs marked, pictures next to each other. */
import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { dirOf } from "../actions";
import { api, errText } from "../api";
import type { FileSide } from "../compareFiles";
import { DOC } from "./DocPreview";
import { useStore } from "../store";
import { formatDate, formatSize } from "../view";
import { splitLines, useTextDiff } from "./TextDiff";

const IMAGE = /^(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/;

export function DiffView() {
  const pair = useStore((s) => s.fileDiff);
  return pair && <Diff key={pair[0].read + pair[1].read} pair={pair} />;
}

function Diff({ pair }: { pair: [FileSide, FileSide] }) {
  const [texts, setTexts] = useState<[string[], string[]] | null>(null);
  const [state, setState] = useState<"busy" | "text" | "image" | "other">("busy");
  const [same, setSame] = useState<boolean | null>(null);
  const [err, setErr] = useState("");
  const diff = useTextDiff(texts);
  const box = useRef<HTMLDivElement>(null);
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
          setTexts([splitLines(a), splitLines(b)]);
          setState("text");
        },
        (e) => alive && (setErr(errText(e)), setState("other")),
      );
    return () => {
      alive = false;
    };
  }, [pair, image]);

  const close = () => useStore.getState().set({ fileDiff: null });
  const verdict =
    state === "busy"
      ? "読み込み中…"
      : same
        ? "2 つのファイルはまったく同じです"
        : state === "text"
          ? diff.verdict || (pair.some((p) => DOC.has(p.entry.ext)) ? "文字は同じです。書式や図などが違います" : "文字は同じです。改行コードか文字コードが違います")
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
          else if (!diff.key(e.key)) return;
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
          diff.body
        ) : state === "image" ? (
          <div className="diff-images">
            {pair.map((p, i) => <Picture key={i} src={convertFileSrc(p.read)} />)}
          </div>
        ) : (
          <div className="diff-none">{state === "busy" ? <span className="spin" /> : err || "文字として読めないファイルです。同じ中身かどうかだけを確かめました"}</div>
        )}
        <div className="dialog-buttons">
          <span className="set-desc batch-status">{verdict}</span>
          {state === "text" && diff.buttons}
          <button className="btn" onClick={close}>閉じる <kbd>Esc</kbd></button>
        </div>
      </div>
    </div>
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
