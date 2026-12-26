/** The dates and attributes of the selected items, to look at and change. */
import { useEffect, useRef, useState } from "react";
import { nameOf } from "../actions";
import { api, errText, type AttrChange, type Attrs, type AttrsChanged } from "../api";
import { dateInput, dateOfInput, takenMs } from "../fileDates";
import { composing, isMac, isWindows, mod } from "../platform";
import { useStore } from "../store";
import { recordUndo, undoButton } from "../undo";

type Flag = "readonly" | "hidden" | "system" | "archive";
const FLAGS: [Flag, string][] = [["readonly", isMac ? "ロック（変更・削除できないようにする）" : "読み取り専用"], ["hidden", "隠しファイル"], ...(isWindows ? ([["system", "システム"], ["archive", "アーカイブ（バックアップの対象）"]] as [Flag, string][]) : [])];
/** The value they share; undefined when they differ. */
const shared = <T,>(l: T[]) => (l.every((x) => x === l[0]) ? l[0] : undefined);

export function FileAttrs() {
  const target = useStore((s) => s.attrsOf);
  return target && <Editor key={target.paths.join("\n")} {...target} />;
}

function Editor({ paths, folders }: { paths: string[]; folders: boolean }) {
  const [was, setWas] = useState<Attrs[] | null>(null);
  const [how, setHow] = useState<"set" | "shift" | "taken">("set");
  const [modified, setModified] = useState("");
  const [created, setCreated] = useState("");
  const [shift, setShift] = useState({ back: false, d: "0", h: "0", m: "0" });
  const [flags, setFlags] = useState<Partial<Record<Flag, boolean>>>({});
  const [inside, setInside] = useState(false);
  /** Dates pictures and videos were taken; null: not known yet. */
  const [taken, setTaken] = useState<number[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const first = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api.attrsGet(paths).then(
      (l) => {
        setWas(l);
        setModified(dateInput(shared(l.map((a) => a.modified))));
        setCreated(dateInput(shared(l.map((a) => a.created))));
        setTimeout(() => first.current?.focus(), 0);
      },
      (e) => setErr(errText(e)),
    );
    void api.mediaInfo(paths).then((l) => setTaken(l.map((i) => takenMs(i.taken))), () => setTaken([]));
    box.current?.focus();
  }, []); // eslint-disable-line

  const close = () => !busy && useStore.getState().set({ attrsOf: null });
  const start = { modified: dateInput(was ? shared(was.map((a) => a.modified)) : undefined), created: dateInput(was ? shared(was.map((a) => a.created)) : undefined) };
  const by = (shift.back ? -1 : 1) * (Number(shift.d) * 86_400_000 + Number(shift.h) * 3_600_000 + Number(shift.m) * 60_000);
  const known = taken?.filter(Boolean).length ?? 0;
  const change: AttrChange = { ...flags };
  if (how === "set") {
    if (modified !== start.modified && dateOfInput(modified) !== null) change.modified = dateOfInput(modified)!;
    if (created !== start.created && dateOfInput(created) !== null) change.created = dateOfInput(created)!;
  } else if (how === "shift" && by) change.shift = by;
  const something = Object.keys(change).length > 0 || (how === "taken" && known > 0);

  const save = async () => {
    if (!something || busy || !was) return;
    setBusy(true);
    setErr("");
    const s = useStore.getState();
    const all: AttrsChanged = { before: [], failed: [] };
    const add = (r: AttrsChanged) => (all.before.push(...r.before), all.failed.push(...r.failed));
    try {
      if (how === "taken") add(await api.attrsPut(paths.flatMap((path, i) => (taken![i] ? [{ path, modified: taken![i], created: taken![i] }] : []))));
      if (Object.keys(change).length) add(await api.attrsChange(paths, { ...change, inside }));
    } catch (e) {
      all.failed.push(errText(e));
    }
    const n = new Set(all.before.map((a) => a.path)).size;
    // (The last change is taken back first.)
    const op = n ? recordUndo("日時・属性の変更", [{ t: "attrs", paths: [...new Set(all.before.map((a) => a.path))], items: all.before.reverse() }]) : undefined;
    s.panes.forEach((p) => void s.refresh(p.tabs[p.active].id));
    setBusy(false);
    if (all.failed.length && !n) return setErr(all.failed[0]);
    s.set({ attrsOf: null });
    if (all.failed.length) s.toast({ kind: "error", text: `${n} 項目を変更しました。${all.failed.length} 項目は変更できませんでした: ${all.failed[0]}`, action: op && undoButton(op) });
    else s.toast({ kind: "success", text: `${n} 項目の日時・属性を変更しました`, action: op && undoButton(op) });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (composing(e)) return;
    const at = e.target as HTMLElement;
    if (e.key === "Escape") return close();
    if (e.key === "Enter" && (mod(e) || at.tagName !== "BUTTON")) {
      e.preventDefault();
      return void save();
    }
    // ← → along the buttons that are one choice.
    const row = at.closest(".segments");
    if (row && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      const next = (e.key === "ArrowLeft" ? at.previousElementSibling : at.nextElementSibling) as HTMLButtonElement | null;
      next?.focus();
      next?.click();
      e.preventDefault();
    }
  };
  const nowDate = () => setModified(dateInput(Date.now()));
  const number = (k: "d" | "h" | "m", label: string) => (
    <label className="attr-num">
      <input className="text-input small sans" type="number" min={0} value={shift[k]} onFocus={(e) => e.target.select()} onChange={(e) => setShift({ ...shift, [k]: e.target.value })} />
      {label}
    </label>
  );
  return (
    <div className="overlay center" onMouseDown={close}>
      <div ref={box} className="dialog wide" tabIndex={-1} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <h3>日時・属性: {paths.length === 1 ? nameOf(paths[0]) : `${paths.length} 項目`}</h3>
        {err && <p className="err">{err}</p>}
        <div className="form-grid">
          <span>日時</span>
          <div className="segments small">
            <button className={how === "set" ? "on" : ""} onClick={() => setHow("set")}>指定する</button>
            <button className={how === "shift" ? "on" : ""} onClick={() => setHow("shift")}>まとめてずらす</button>
            {known > 0 && <button className={how === "taken" ? "on" : ""} onClick={() => setHow("taken")}>撮影日時に合わせる</button>}
          </div>
          {how === "set" && (
            <>
              <span>更新日時</span>
              <div className="attr-date">
                <input ref={first} className="text-input small sans" type="datetime-local" step={1} value={modified} onChange={(e) => setModified(e.target.value)} />
                <button className="btn small" onClick={nowDate}>今にする</button>
                {!start.modified && was && <span className="dialog-hint">項目ごとに違います</span>}
              </div>
              <span>作成日時</span>
              <div className="attr-date">
                <input className="text-input small sans" type="datetime-local" step={1} value={created} onChange={(e) => setCreated(e.target.value)} />
                <button className="btn small" onClick={() => setCreated(modified)}>更新日時と同じ</button>
                {!start.created && was && <span className="dialog-hint">項目ごとに違います</span>}
              </div>
            </>
          )}
          {how === "shift" && (
            <>
              <span>ずらす幅</span>
              <div className="attr-date">
                {number("d", "日")}
                {number("h", "時間")}
                {number("m", "分")}
                <div className="segments small">
                  <button className={shift.back ? "" : "on"} onClick={() => setShift({ ...shift, back: false })}>進める</button>
                  <button className={shift.back ? "on" : ""} onClick={() => setShift({ ...shift, back: true })}>戻す</button>
                </div>
              </div>
            </>
          )}
          <span>属性</span>
          <div className="attr-flags">
            {FLAGS.map(([k, label]) => {
              const old = was ? shared(was.map((a) => a[k])) : undefined;
              const v = flags[k] ?? old;
              return (
                <label key={k} className="check">
                  <input type="checkbox" checked={v ?? false} disabled={!was} ref={(el) => void (el && (el.indeterminate = !!was && v === undefined))} onChange={(e) => {
                    const { [k]: _, ...rest } = flags;
                    setFlags(e.target.checked === old ? rest : { ...rest, [k]: e.target.checked });
                  }} />
                  {label}
                </label>
              );
            })}
          </div>
          {folders && (
            <>
              <span>範囲</span>
              <label className="check">
                <input type="checkbox" checked={inside} disabled={how === "taken"} onChange={(e) => setInside(e.target.checked)} />
                フォルダの中のすべての項目も変える
              </label>
            </>
          )}
        </div>
        <p className="dialog-hint">
          {how === "taken" ? `撮影日時のわかる ${known} 項目の、更新日時と作成日時を変えます。${known < paths.length ? `ほかの ${paths.length - known} 項目の日時はそのままです。` : ""}` : how === "shift" ? "更新日時と作成日時の両方をずらします。カメラの時計がずれていたときなどに使えます。" : "変えたところだけが変わります。"}
          あとで元に戻せます。
        </p>
        <div className="dialog-buttons">
          <button className="btn" disabled={busy} onClick={close}>キャンセル</button>
          <button className="btn primary" disabled={busy || !something} onClick={() => void save()}>{busy ? "変更中…" : "変更する"}</button>
        </div>
      </div>
    </div>
  );
}
