/** The text in an Office or OpenDocument file: sheets as tables, slides and text as they read. */
import { useEffect, useState } from "react";
import { api, errText, type DocumentText } from "../api";
import type { Entry } from "../types";
import { FileIcon } from "./Icon";

/** Shown by this preview (PDFs are shown as they look). */
export const OFFICE = new Set(["docx", "docm", "xlsx", "xlsm", "xlsb", "xls", "pptx", "pptm", "odt", "ods", "odp"]);
/** Files whose text Folio can read (document.rs). */
export const DOC = new Set([...OFFICE, "pdf"]);

/** 0 → "A", 27 → "AB". */
const column = (n: number): string => (n < 26 ? "" : column(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26));
const isNumber = (t: string) => /^-?[\d,]+(\.\d+)?%?$/.test(t);

export function DocPreview({ entry, path }: { entry: Entry; path: string }) {
  const [doc, setDoc] = useState<DocumentText | null>(null);
  const [err, setErr] = useState("");
  const [sheet, setSheet] = useState(0);
  useEffect(() => {
    let alive = true;
    // Small delay so holding j/k doesn't read every file on the way.
    const t = setTimeout(() => void api.readDocument(path).then((d) => alive && setDoc(d), (e) => alive && setErr(errText(e))), 120);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [path]);

  const empty = doc && !doc.parts.some((p) => p.cells?.length || p.lines.some((l) => l.trim()));
  if (!doc || empty)
    return (
      <div className="preview-icon">
        <FileIcon entry={entry} />
        <p className="preview-note">{err || (empty ? "文字は入っていません" : "読み込み中…")}</p>
      </div>
    );
  if (doc.kind === "sheets") {
    const p = doc.parts[Math.min(sheet, doc.parts.length - 1)];
    const width = Math.max(0, ...(p.cells ?? []).map((r) => r.length));
    return (
      <div className="doc-sheets">
        {doc.parts.length > 1 && (
          <div className="doc-tabs">
            {doc.parts.map((s, i) => <button key={i} className={s === p ? "on" : ""} onClick={() => setSheet(i)}>{s.name}</button>)}
          </div>
        )}
        <div className="doc-table">
          {width ? (
            <table>
              <thead><tr><th />{Array.from({ length: width }, (_, c) => <th key={c}>{column(p.at[1] + c)}</th>)}</tr></thead>
              <tbody>
                {p.cells!.map((row, r) => (
                  <tr key={r}><th>{p.at[0] + r + 1}</th>{row.map((c, i) => <td key={i} className={isNumber(c) ? "num" : ""} title={c.length > 24 ? c : undefined}>{c}</td>)}</tr>
                ))}
              </tbody>
            </table>
          ) : <p className="preview-note">空のシートです</p>}
        </div>
      </div>
    );
  }
  return (
    <div className="doc-text">
      {doc.parts.map((p, i) => (
        <section key={i} className={doc.kind === "slides" ? "slide" : ""}>
          {p.name && <h4>{p.name}</h4>}
          {p.lines.map((l, j) => <p key={j}>{l || "\u00a0"}</p>)}
        </section>
      ))}
    </div>
  );
}
