/** Checksums (SHA-256 / MD5) of the selected files, checked against one on the clipboard. */
import { useEffect, useRef, useState } from "react";
import { api, errText, type FileHash } from "../api";
import { useStore } from "../store";
import { formatSize } from "../view";

const nameOf = (p: string) => p.split(/[\\/]/).pop() || p;
/** A checksum pasted from a web page: hex only, any case, spaces and "sha256:" dropped. */
const cleanHash = (t: string) => t.trim().replace(/^(sha-?256|md5)\s*[:=]\s*/i, "").replace(/\s+/g, "").toLowerCase();

export function HashView() {
  const paths = useStore((s) => s.hashes);
  const [res, setRes] = useState<FileHash[] | null>(null);
  const [err, setErr] = useState("");
  /** Online-only files among them: asked about before they are downloaded. */
  const [ask, setAsk] = useState<{ count: number; bytes: number } | null>(null);
  const go = useRef<() => void>(() => {});
  const [clip, setClip] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!paths) return;
    let alive = true;
    setRes(null);
    setErr("");
    ref.current?.focus();
    setAsk(null);
    go.current = () => {
      setAsk(null);
      void api.fileHashes(paths).then((r) => alive && setRes(r), (e) => alive && setErr(errText(e)));
    };
    void api.cloudOnline(paths).then(
      (o) => alive && (o.paths.length ? setAsk({ count: o.paths.length, bytes: o.bytes }) : go.current()),
      (e) => alive && setErr(errText(e)),
    );
    // A checksum on the clipboard (from a download page) is compared with the results.
    void navigator.clipboard.readText().then((t) => alive && setClip(/^[0-9a-f]{32}$|^[0-9a-f]{64}$/.test(cleanHash(t)) ? cleanHash(t) : ""), () => {});
    return () => {
      alive = false;
    };
  }, [paths]);

  if (!paths) return null;
  const close = () => useStore.getState().set({ hashes: null });
  const copy = (v: string) => void navigator.clipboard.writeText(v).then(() => useStore.getState().toast({ kind: "info", text: "コピーしました" }));
  const clipMatch = res?.find((r) => r.sha256 === clip || r.md5 === clip);
  // Two or more files: are they the same?
  const allSame = res && res.length > 1 && res.every((r) => r.sha256 === res[0].sha256);

  return (
    <div className="overlay center" onMouseDown={close}>
      <div
        ref={ref}
        className="dialog wide hash"
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape" || e.key === "Enter") {
            e.stopPropagation();
            if (ask && e.key === "Enter") {
              e.preventDefault();
              go.current();
            } else close();
          }
        }}
      >
        <h3>ハッシュ値（{paths.length} ファイル）</h3>
        {err && <p className="err">{err}</p>}
        {ask && <p>オンラインのみのファイルが {ask.count} 個あります。計算するには {formatSize(ask.bytes)} をダウンロードします。</p>}
        {!res && !err && !ask && (
          <p className="hash-busy">
            <span className="spin" /> 計算中…
          </p>
        )}
        {res && (
          <div className="hash-list">
            {res.map((r) => (
              <div key={r.path} className={`hash-file${clipMatch === r ? " match" : ""}`}>
                <div className="hash-name" title={r.path}>
                  {nameOf(r.path)} <span className="hash-size">{formatSize(r.size)}</span>
                </div>
                {(["sha256", "md5"] as const).map((k) => (
                  <div key={k} className={`hash-row${clip && r[k] === clip ? " match" : ""}`}>
                    <span className="hash-algo">{k === "sha256" ? "SHA-256" : "MD5"}</span>
                    <code className="hash-value">{r[k]}</code>
                    <button className="btn small" onClick={() => copy(r[k])}>コピー</button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
        {res && (
          <div className="hash-verdict">
            {clip ? (
              clipMatch ? (
                <span className="ok">✓ クリップボードのハッシュ値と一致: {nameOf(clipMatch.path)}</span>
              ) : (
                <span className="ng">✗ クリップボードのハッシュ値と一致するファイルはありません</span>
              )
            ) : (
              <span className="dim">配布ページのハッシュ値をコピーしてから開くと、一致するか確かめられます</span>
            )}
            {res.length > 1 && <span className={allSame ? "ok" : "dim"}>{allSame ? "✓ すべて同じ内容です" : "内容の違うファイルがあります"}</span>}
          </div>
        )}
        <div className="dialog-buttons">
          <button className={ask ? "btn" : "btn primary"} onClick={close}>{ask ? "キャンセル" : "閉じる"}</button>
          {ask && <button className="btn primary" onClick={() => go.current()}>ダウンロードして計算</button>}
        </div>
      </div>
    </div>
  );
}
