import { useEffect, useMemo, useState } from "react";
import * as A from "../actions";
import { formatBinding } from "../commands";
import { composing, mod } from "../platform";
import { useStore } from "../store";
import { mediaOf } from "../media";
import { loadMedia } from "../mediaLoad";
import { NEW_RULE, newNames, type RenameRule } from "../rename";
import type { Entry } from "../types";

/**
 * Rename many items: find & replace (regex too) or a template with numbering and dates,
 * or the names as text, a line each.
 */
export function BatchRename() {
  const paths = useStore((s) => s.batchRename);
  const tab = useStore((s) => (s.ready ? s.tab() : null));
  const [rule, setRule] = useState(NEW_RULE);
  const [text, setText] = useState("");
  /** The name being given to the settings above; null: not saving. */
  const [saving, setSaving] = useState<string | null>(null);
  const presets = useStore((s) => s.settings.renamePresets);
  const version = useStore((s) => s.mediaVersion);
  const put = (p: Partial<RenameRule>) => setRule((r) => ({ ...r, ...p }));
  const { mode, find, repl, regex, caseSensitive, withExt, template, start, step, caseMode } = rule;

  const entries = useMemo(() => {
    const byPath = new Map(tab?.listing?.entries.map((e) => [e.path, e]));
    return (paths ?? []).map((p) => byPath.get(p)).filter(Boolean) as Entry[];
  }, [paths, tab?.listing]);

  const usesTaken = mode === "template" && template.includes("{taken");
  useEffect(() => {
    if (usesTaken) void loadMedia(entries);
  }, [usesTaken, entries]);

  const { rows, error } = useMemo(() => {
    const { names, error } = newNames(entries.map((e) => ({ ...e, taken: mediaOf(e)?.taken || undefined })), rule, text);
    return { rows: entries.map((entry, i) => ({ entry, next: names[i] })), error };
  }, [entries, rule, text, version]); // eslint-disable-line
  const undated = usesTaken ? entries.filter((e) => !mediaOf(e)?.taken).length : 0;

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
          <button className={mode === "replace" ? "on" : ""} onClick={() => put({ mode: "replace" })}>検索して置換</button>
          <button className={mode === "template" ? "on" : ""} onClick={() => put({ mode: "template" })}>名前を付け直す（連番・日付）</button>
          <button
            className={mode === "text" ? "on" : ""}
            onClick={() => {
              // Goes on from what the other ways of renaming gave.
              if (mode !== "text") setText(rows.map((r) => r.next).join("\n"));
              put({ mode: "text" });
            }}
          >
            1 行ずつ編集
          </button>
        </div>
        {mode !== "text" && (presets.length > 0 || saving !== null || rule !== NEW_RULE) && (
          <div className="batch-presets">
            {presets.map((p) => (
              <span key={p.name} className="preset">
                <button title="この設定を使う" onClick={() => setRule({ ...NEW_RULE, ...p.rule })}>{p.name}</button>
                <button title="保存した設定を削除" onClick={() => useStore.getState().updateSettings((s) => ({ renamePresets: s.renamePresets.filter((x) => x.name !== p.name) }))}>×</button>
              </span>
            ))}
            {saving === null ? (
              <button className="btn small ghost" onClick={() => setSaving("")}>この設定を保存…</button>
            ) : (
              <input
                className="text-input small sans"
                autoFocus
                placeholder="設定の名前（Enter で保存）"
                value={saving}
                onChange={(e) => setSaving(e.target.value)}
                onBlur={() => setSaving(null)}
                onKeyDown={(e) => {
                  if (composing(e) || (e.key !== "Enter" && e.key !== "Escape")) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const name = saving.trim();
                  if (e.key === "Enter" && name) useStore.getState().updateSettings((s) => ({ renamePresets: [...s.renamePresets.filter((x) => x.name !== name), { name, rule }] }));
                  setSaving(null);
                }}
              />
            )}
          </div>
        )}
        {mode === "text" ? (
          <textarea className="text-input batch-text" autoFocus spellCheck={false} wrap="off" value={text} onChange={(e) => setText(e.target.value)} />
        ) : mode === "replace" ? (
          <div className="batch-fields">
            <label>
              <span>検索</span>
              <input className="text-input" autoFocus value={find} spellCheck={false} placeholder={regex ? "例: IMG_(\\d+)" : "置き換える文字"} onChange={(e) => put({ find: e.target.value })} />
            </label>
            <label>
              <span>置換後</span>
              <input className="text-input" value={repl} spellCheck={false} placeholder={regex ? "例: 写真_$1（$1 = かっこの中）" : "空なら削除"} onChange={(e) => put({ repl: e.target.value })} />
            </label>
            <div className="batch-opts">
              <label className="check small"><input type="checkbox" checked={regex} onChange={(e) => put({ regex: e.target.checked })} />正規表現</label>
              <label className="check small"><input type="checkbox" checked={caseSensitive} onChange={(e) => put({ caseSensitive: e.target.checked })} />大文字と小文字を区別</label>
              <label className="check small"><input type="checkbox" checked={withExt} onChange={(e) => put({ withExt: e.target.checked })} />拡張子も対象</label>
            </div>
          </div>
        ) : (
          <div className="batch-fields">
            <label>
              <span>新しい名前</span>
              <input className="text-input" autoFocus value={template} spellCheck={false} onChange={(e) => put({ template: e.target.value })} />
            </label>
            <div className="set-desc batch-tokens">
              {["{name}", "{ext}", "{n:3}", "{date}", "{date:YYYY-MM-DD}", "{taken:YYYY-MM-DD_hhmmss}", "{parent}"].map((t) => (
                <button key={t} className="token" onClick={() => put({ template: t !== "{ext}" && template.endsWith("{ext}") ? template.slice(0, -5) + t + "{ext}" : template + t })}>{t}</button>
              ))}
              <span>元の名前・拡張子・連番（3桁）・更新日・撮影日・フォルダ名{undated > 0 && `（撮影日のない ${undated} 項目は更新日を使います）`}</span>
            </div>
            <div className="batch-opts">
              <label className="num">開始 <input className="text-input small" type="number" value={start} onChange={(e) => put({ start: Number(e.target.value) || 0 })} /></label>
              <label className="num">増分 <input className="text-input small" type="number" value={step} onChange={(e) => put({ step: Number(e.target.value) || 1 })} /></label>
            </div>
          </div>
        )}
        {mode !== "text" && (
        <div className="batch-opts">
          <span className="set-desc">文字</span>
          <div className="segments small">
            {([["keep", "そのまま"], ["lower", "小文字"], ["upper", "大文字"], ["narrow", "全角英数を半角に"]] as const).map(([k, l]) => (
              <button key={k} className={caseMode === k ? "on" : ""} onClick={() => put({ caseMode: k })}>{l}</button>
            ))}
          </div>
        </div>
        )}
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
