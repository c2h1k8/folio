/** Compressing with a password: which one, and how it is locked. */
import { useState } from "react";
import { composing } from "../platform";
import { useStore } from "../store";

const HOW = "folio.zipStrong";

export function ZipLock() {
  const z = useStore((s) => s.zipLock);
  return z && <Lock {...z} />;
}

function Lock({ name: first, onConfirm }: NonNullable<ReturnType<typeof useStore.getState>["zipLock"]>) {
  const [name, setName] = useState(first);
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [show, setShow] = useState(false);
  const [strong, setStrong] = useState(() => localStorage.getItem(HOW) !== "0");
  const close = () => useStore.getState().set({ zipLock: null });
  const ready = !!name.trim() && !!password && (show || again === password);
  const ok = () => {
    if (!ready) return;
    localStorage.setItem(HOW, strong ? "1" : "0");
    close();
    onConfirm(name.trim(), password, strong);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (composing(e)) return;
    if (e.key === "Escape") close();
    if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") {
      e.preventDefault();
      ok();
    }
  };
  return (
    <div className="overlay center" onMouseDown={close}>
      <div className="dialog wide" onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <h3>パスワード付き zip に圧縮</h3>
        <div className="form-grid">
          <span>名前</span>
          <input className="text-input small sans" value={name} spellCheck={false} onChange={(e) => setName(e.target.value)} />
          <span>パスワード</span>
          <input className="text-input small sans" autoFocus type={show ? "text" : "password"} value={password} spellCheck={false} onChange={(e) => setPassword(e.target.value)} />
          {!show && (
            <>
              <span>もう一度</span>
              <input className="text-input small sans" type="password" value={again} onChange={(e) => setAgain(e.target.value)} />
            </>
          )}
          <span />
          <label className="check">
            <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
            パスワードを表示する
          </label>
          <span>方式</span>
          <div className="attr-flags">
            <label className="check">
              <input type="radio" name="zip-how" checked={strong} onChange={() => setStrong(true)} />
              AES-256（安全。開くには 7-Zip などが必要なことがあります）
            </label>
            <label className="check">
              <input type="radio" name="zip-how" checked={!strong} onChange={() => setStrong(false)} />
              従来の方式（エクスプローラでも開けますが、破られやすい）
            </label>
          </div>
        </div>
        <p className={!show && again && again !== password ? "err" : "dialog-hint"}>
          {!show && again && again !== password ? "2 つのパスワードが違います" : "パスワードを忘れると開けなくなります。中のファイルの名前は、パスワードがなくても見えます。"}
        </p>
        <div className="dialog-buttons">
          <button className="btn" onClick={close}>キャンセル</button>
          <button className="btn primary" disabled={!ready} onClick={ok}>圧縮する</button>
        </div>
      </div>
    </div>
  );
}
