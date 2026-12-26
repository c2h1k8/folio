/** Convert / shrink the selected images in one go. */
import { useEffect, useState } from "react";
import { api, errText } from "../api";
import { composing } from "../platform";
import { useStore } from "../store";
import { focusOnce } from "../focus";

const SIZES: [number, string][] = [
  [0, "そのまま"],
  [3840, "3840 px"],
  [2560, "2560 px"],
  [1920, "1920 px"],
  [1280, "1280 px"],
  [800, "800 px"],
];

export function ImageBatch() {
  const paths = useStore((s) => s.imageBatch);
  const [format, setFormat] = useState("jpeg");
  const [size, setSize] = useState(1920);
  const [quality, setQuality] = useState(85);
  const [subfolder, setSubfolder] = useState(true);
  const [busy, setBusy] = useState(false);
  useEffect(() => setBusy(false), [paths]);
  if (!paths) return null;
  const close = () => !busy && useStore.getState().set({ imageBatch: null });
  const run = async () => {
    setBusy(true);
    const s = useStore.getState();
    try {
      const res = await api.imageBatch(paths, { format, maxWidth: size, maxHeight: size, quality, subfolder, suffix: "_変換" });
      const ok = res.filter((r) => r.output).length;
      const bad = res.filter((r) => r.error);
      s.toast({ kind: bad.length ? "error" : "success", text: `${ok} 枚を変換しました${bad.length ? `（${bad.length} 枚は失敗: ${bad[0].error}）` : ""}${subfolder ? "（「変換済み」フォルダ）" : ""}` });
      s.panes.forEach((p) => void s.refresh(p.tabs[p.active].id));
    } catch (e) {
      s.toast({ kind: "error", text: errText(e) });
    }
    useStore.getState().set({ imageBatch: null });
  };
  return (
    <div className="overlay center" onMouseDown={close}>
      <div
        className="dialog wide"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (composing(e)) return;
          if (e.key === "Escape") close();
          if (e.key === "Enter" && !busy) void run();
        }}
        tabIndex={-1}
        ref={focusOnce}
      >
        <h3>{paths.length} 枚の画像を変換</h3>
        <div className="form-grid">
          <span>形式</span>
          <div className="segments small">
            {[["jpeg", "JPEG"], ["png", "PNG"], ["webp", "WebP"], ["same", "元のまま"]].map(([v, l]) => (
              <button key={v} className={format === v ? "on" : ""} onClick={() => setFormat(v)}>{l}</button>
            ))}
          </div>
          <span>長い辺の最大</span>
          <div className="segments small">
            {SIZES.map(([v, l]) => (
              <button key={v} className={size === v ? "on" : ""} onClick={() => setSize(v)}>{l}</button>
            ))}
          </div>
          {format === "jpeg" && (
            <>
              <span>画質</span>
              <span className="range">
                <input type="range" min={40} max={100} value={quality} onChange={(e) => setQuality(Number(e.target.value))} />
                {quality}
              </span>
            </>
          )}
          <span>保存先</span>
          <label className="check">
            <input type="checkbox" checked={subfolder} onChange={(e) => setSubfolder(e.target.checked)} />
            「変換済み」フォルダに入れる（オフなら同じフォルダに「_変換」を付けて保存）
          </label>
        </div>
        <p className="dialog-hint">元の画像はそのまま残ります。小さい画像は拡大しません。{navigator.userAgent.includes("Mac") ? "HEIC も読み込めます。" : ""}</p>
        <div className="dialog-buttons">
          <button className="btn" disabled={busy} onClick={close}>キャンセル</button>
          <button className="btn primary" disabled={busy} onClick={() => void run()}>{busy ? "変換中…" : "変換"}</button>
        </div>
      </div>
    </div>
  );
}
