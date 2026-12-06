import { useMemo, useState } from "react";
import * as A from "../actions";
import { formatBinding } from "../commands";
import { composing, mod } from "../platform";
import { useStore } from "../store";
import type { Entry } from "../types";

type Mode = "replace" | "template";
type Case = "keep" | "lower" | "upper";

const split = (name: string, isDir: boolean) => {
  const i = isDir ? -1 : name.lastIndexOf(".");
  return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, ""];
};
const pad = (n: number, w: number) => String(n).padStart(w, "0");
const ymd = (ms: number, fmt = "YYYYMMDD") => {
  const d = new Date(ms);
  return fmt
    .replace("YYYY", String(d.getFullYear()))
    .replace("MM", pad(d.getMonth() + 1, 2))
    .replace("DD", pad(d.getDate(), 2))
    .replace("hh", pad(d.getHours(), 2))
    .replace("mm", pad(d.getMinutes(), 2));
};

/** Rename many items: find & replace (regex too) or a template with numbering and dates. */
export function BatchRename() {
  const paths = useStore((s) => s.batchRename);
  const tab = useStore((s) => (s.ready ? s.tab() : null));
  const [mode, setMode] = useState<Mode>("replace");
  const [find, setFind] = useState("");
  const [repl, setRepl] = useState("");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [withExt, setWithExt] = useState(false);
  const [template, setTemplate] = useState("{name}_{n:3}{ext}");
  const [start, setStart] = useState(1);
  const [step, setStep] = useState(1);
  const [caseMode, setCaseMode] = useState<Case>("keep");

  const entries = useMemo(() => {
    const byPath = new Map(tab?.listing?.entries.map((e) => [e.path, e]));
    return (paths ?? []).map((p) => byPath.get(p)).filter(Boolean) as Entry[];
  }, [paths, tab?.listing]);

  const { rows, error } = useMemo(() => {
    let re: RegExp | null = null;
    let error = "";
    if (mode === "replace" && find) {
      try {
        re = new RegExp(regex ? find : find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "g" : "gi");
      } catch (e) {
        error = `正規表現が正しくありません: ${(e as Error).message}`;
      }
    }
    const rows = entries.map((e, i) => {
      const [stem, ext] = split(e.name, e.isDir);
      let next = e.name;
      if (mode === "replace") {
        if (re) next = withExt ? e.name.replace(re, repl) : stem.replace(re, repl) + ext;
      } else {
        const parent = e.path.split(/[\\/]/).slice(-2, -1)[0] ?? "";
        next = template.replace(/\{(\w+)(?::([^}]+))?\}/g, (all, key: string, arg?: string) => {
          switch (key) {
            case "name": return stem;
            case "ext": return ext;
            case "n": return pad(start + i * step, Number(arg) || 1);
            case "date": return ymd(e.modified, arg);
            case "parent": return parent;
            default: return all;
          }
        });
      }
      if (caseMode !== "keep") {
        const [s2, x2] = split(next, e.isDir);
        next = (caseMode === "lower" ? s2.toLowerCase() : s2.toUpperCase()) + x2;
      }
      return { entry: e, next };
    });
    return { rows, error };
  }, [entries, mode, find, repl, regex, caseSensitive, withExt, template, start, step, caseMode]);

  // Clashes: two items getting the same name, or a name taken by an item not being renamed.
  const clashes = useMemo(() => {
    const renaming = new Set(rows.map((r) => r.entry.name.toLowerCase()));
    const others = new Set((tab?.listing?.entries ?? []).map((e) => e.name.toLowerCase()).filter((n) => !renaming.has(n)));
    const seen = new Map<string, number>();
    rows.forEach((r) => seen.set(r.next.toLowerCase(), (seen.get(r.next.toLowerCase()) ?? 0) + 1));
    const bad = /[\\/:*?"<>|]/;
    return new Set(rows.filter((r) => !r.next || bad.test(r.next) || (seen.get(r.next.toLowerCase()) ?? 0) > 1 || others.has(r.next.toLowerCase())).map((r) => r.entry.path));
  }, [rows, tab?.listing]);

  if (!paths) return null;
  const changed = rows.filter((r) => r.next !== r.entry.name);
  const canApply = !error && !clashes.size && changed.length > 0;
  const close = () => useStore.getState().set({ batchRename: null });
  const apply = () => canApply && void A.applyBatchRename(changed.map((r) => ({ from: r.entry.path, to: r.next })));

  return (
    <div className="overlay center" onMouseDown={close}>
      <div
        className="dialog batch"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (composing(e)) return;
          if (e.key === "Escape") close();
          if (e.key === "Enter" && (mod(e) || (e.target as HTMLElement).tagName === "INPUT")) {
            e.preventDefault();
            apply();
          }
        }}
      >
        <h3>一括リネーム（{rows.length} 項目）</h3>
        <div className="segments small">
          <button className={mode === "replace" ? "on" : ""} onClick={() => setMode("replace")}>検索して置換</button>
          <button className={mode === "template" ? "on" : ""} onClick={() => setMode("template")}>名前を付け直す（連番・日付）</button>
        </div>
        {mode === "replace" ? (
          <div className="batch-fields">
            <label>
              <span>検索</span>
              <input className="text-input" autoFocus value={find} spellCheck={false} placeholder={regex ? "例: IMG_(\\d+)" : "置き換える文字"} onChange={(e) => setFind(e.target.value)} />
            </label>
            <label>
              <span>置換後</span>
              <input className="text-input" value={repl} spellCheck={false} placeholder={regex ? "例: 写真_$1（$1 = かっこの中）" : "空なら削除"} onChange={(e) => setRepl(e.target.value)} />
            </label>
            <div className="batch-opts">
              <label className="check small"><input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} />正規表現</label>
              <label className="check small"><input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.target.checked)} />大文字と小文字を区別</label>
              <label className="check small"><input type="checkbox" checked={withExt} onChange={(e) => setWithExt(e.target.checked)} />拡張子も対象</label>
            </div>
          </div>
        ) : (
          <div className="batch-fields">
            <label>
              <span>新しい名前</span>
              <input className="text-input" autoFocus value={template} spellCheck={false} onChange={(e) => setTemplate(e.target.value)} />
            </label>
            <div className="set-desc batch-tokens">
              {["{name}", "{ext}", "{n:3}", "{date}", "{date:YYYY-MM-DD}", "{parent}"].map((t) => (
                <button key={t} className="token" onClick={() => setTemplate((v) => (t !== "{ext}" && v.endsWith("{ext}") ? v.slice(0, -5) + t + "{ext}" : v + t))}>{t}</button>
              ))}
              <span>元の名前・拡張子・連番（3桁）・更新日・フォルダ名</span>
            </div>
            <div className="batch-opts">
              <label className="num">開始 <input className="text-input small" type="number" value={start} onChange={(e) => setStart(Number(e.target.value) || 0)} /></label>
              <label className="num">増分 <input className="text-input small" type="number" value={step} onChange={(e) => setStep(Number(e.target.value) || 1)} /></label>
            </div>
          </div>
        )}
        <div className="batch-opts">
          <span className="set-desc">大文字・小文字</span>
          <div className="segments small">
            {([["keep", "そのまま"], ["lower", "小文字"], ["upper", "大文字"]] as const).map(([k, l]) => (
              <button key={k} className={caseMode === k ? "on" : ""} onClick={() => setCaseMode(k)}>{l}</button>
            ))}
          </div>
        </div>
        <div className="batch-preview">
          {rows.map((r) => (
            <div key={r.entry.path} className={`batch-row${clashes.has(r.entry.path) ? " clash" : r.next !== r.entry.name ? " changed" : ""}`}>
              <span className="batch-old">{r.entry.name}</span>
              <span className="batch-arrow">→</span>
              <span className="batch-new">{r.next}</span>
            </div>
          ))}
        </div>
        <div className="dialog-buttons">
          <span className="set-desc batch-status">
            {error || (clashes.size ? `${clashes.size} 項目の名前が重なるか使えない文字を含みます` : `${changed.length} 項目を変更`)}
          </span>
          <button className="btn ghost" onClick={close}>キャンセル</button>
          <button className="btn primary" disabled={!canApply} onClick={apply}>
            変更する <kbd>{formatBinding("mod+enter")}</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}
