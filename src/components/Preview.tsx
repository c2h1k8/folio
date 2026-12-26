import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { api, type Preview as PreviewData } from "../api";
import { useStore } from "../store";
import { isSftp, localCopy } from "../sftp";
import type { Entry } from "../types";
import { factsOf, formatDuration, takenAt } from "../media";
import * as A from "../actions";
import { isMac } from "../platform";
import { formatDate, formatSize, visibleEntries } from "../view";
import { DocPreview, OFFICE } from "./DocPreview";
import { FileIcon, kindOf } from "./Icon";
import { OriginList } from "./History";

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic", "tif", "tiff"]);
const VIDEO = new Set(["mp4", "mov", "m4v", "webm"]);
const AUDIO = new Set(["mp3", "wav", "m4a", "aac", "ogg", "flac"]);
const MARKDOWN = new Set(["md", "markdown", "mdown", "mkd"]);

type Rich = typeof import("../richPreview");
let rich: Promise<Rich> | null = null;
/** The colouring / Markdown code is loaded the first time it is needed. */
const loadRich = () => (rich ??= import("../richPreview"));

/** Shows the item under the cursor of the active pane. */
export function PreviewPanel() {
  const entry = useStore((s) => {
    if (!s.ready) return undefined;
    const t = s.tab();
    return visibleEntries(t, s.settings)[t.cursor];
  });
  const dateFormat = useStore((s) => s.settings.dateFormat);
  return (
    <aside className="preview">
      {entry ? <PreviewBody key={entry.path} entry={entry} dateFormat={dateFormat} /> : <div className="preview-empty">項目を選択するとここに表示されます</div>}
    </aside>
  );
}

/** The large preview (⌘Y / Ctrl+Y): the item under the cursor, following it as it moves. */
export function PreviewModal() {
  const open = useStore((s) => s.previewModal);
  const entry = useStore((s) => {
    if (!s.ready || !s.previewModal) return undefined;
    const t = s.tab();
    return visibleEntries(t, s.settings)[t.cursor];
  });
  const dateFormat = useStore((s) => s.settings.dateFormat);
  if (!open || !entry) return null;
  const close = () => useStore.getState().set({ previewModal: false });
  return (
    <div className="overlay center" onMouseDown={close}>
      <div className="preview preview-modal" onMouseDown={(e) => e.stopPropagation()}>
        <button className="preview-close" onClick={close} title="閉じる（Esc）">×</button>
        <PreviewBody key={entry.path} entry={entry} dateFormat={dateFormat} large />
      </div>
    </div>
  );
}

/** The largest server file fetched for the preview. */
const REMOTE_MAX = 50 * 1024 * 1024;

function PreviewBody({ entry, dateFormat, large = false }: { entry: Entry; dateFormat: "absolute" | "relative"; large?: boolean }) {
  const [data, setData] = useState<PreviewData | null>(null);
  const [failed, setFailed] = useState(false);
  const [dims, setDims] = useState<string | null>(null);
  const ext = entry.ext;
  // (Not inside a zip: there is no file to read there.)
  const office = OFFICE.has(ext) && !entry.isDir && !entry.name.startsWith("~$") && !/\.zip[\\/]/i.test(entry.path);
  const mediaKind = IMAGE.has(ext) || VIDEO.has(ext) || AUDIO.has(ext) || ext === "pdf" || office;
  // A server file is shown from a local copy (fetched once, up to REMOTE_MAX).
  const remote = isSftp(entry.path);
  const [local, setLocal] = useState<string | null>(remote ? null : entry.path);
  const [tooBig, setTooBig] = useState(false);
  // An online-only file (OneDrive, Google Drive…) is downloaded only when asked to.
  const [fetching, setFetching] = useState<"no" | "busy" | "done" | "failed">("no");
  // Google Drive's own drive on Windows doesn't tell which files are here.
  const unsure = useStore((s) => s.places.some((p) => p.kind === "cloud" && /^[A-Z]:\\$/i.test(p.path) && entry.path.startsWith(p.path)));
  const held = !!entry.online && fetching !== "done";
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const download = () => {
    setFetching("busy");
    void api.cloudFetch(entry.path).then(
      () => {
        if (alive.current) setFetching("done");
        // The list still has it as online only.
        const s = useStore.getState();
        if (s.ready) void s.refresh(s.tab().id);
      },
      () => alive.current && setFetching("failed"),
    );
  };
  useEffect(() => {
    if (!remote || !mediaKind) return;
    let alive = true;
    const t = setTimeout(
      () =>
        void localCopy(entry.path, entry.size, entry.modified, REMOTE_MAX).then(
          (p) => alive && setLocal(p),
          (e) => alive && (String(e).includes("TOO_BIG") ? setTooBig(true) : setFailed(true)),
        ),
      200,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [entry.path, remote, mediaKind, entry.size, entry.modified]);
  const media = mediaKind && local !== null;
  // A .pdf is shown in a frame only when it really is one (null while checking): the file server
  // falls back to HTML for contents it doesn't know, so a page named .pdf would run in Folio.
  const [pdfOk, setPdfOk] = useState<boolean | null>(null);
  useEffect(() => {
    if (ext !== "pdf" || !local || held) return;
    let alive = true;
    void api.isPdf(local).then((ok) => alive && setPdfOk(ok), () => alive && setPdfOk(false));
    return () => {
      alive = false;
    };
  }, [local, ext, held]);

  useEffect(() => {
    if (mediaKind || held) return;
    // Small delay so holding j/k doesn't read every file on the way.
    const read = isSftp(entry.path) ? api.sftpPreview : api.readPreview;
    const t = setTimeout(() => void read(entry.path).then(setData).catch(() => setFailed(true)), 120);
    return () => clearTimeout(t);
  }, [entry.path, mediaKind, held]);

  // About the photo, video or song: camera, length, title…
  const [facts, setFacts] = useState<Awaited<ReturnType<typeof api.mediaFacts>> | null>(null);
  const hasFacts = !!local && !held && !entry.isDir && !/\.zip[\\/]/i.test(entry.path) && factsOf(ext);
  useEffect(() => {
    if (!hasFacts || !local) return;
    let alive = true;
    const t = setTimeout(() => void api.mediaFacts(local).then((f) => alive && setFacts(f), () => {}), 120);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [local, hasFacts]);

  const src = media && local ? convertFileSrc(local) : "";
  let body: React.ReactNode;
  if (held)
    body = (
      <div className="preview-icon">
        <FileIcon entry={entry} />
        <p className="preview-note">
          {fetching === "busy" ? "ダウンロード中…" : fetching === "failed" ? "ダウンロードできませんでした" : unsure ? "オンラインのみの可能性があるファイルです" : "オンラインのみのファイルです"}
        </p>
        {fetching !== "busy" && <button className="btn small preview-fetch" onClick={download}>{fetching === "failed" ? "もう一度" : "ダウンロードして表示"}</button>}
      </div>
    );
  else if (mediaKind && !local)
    body = (
      <div className="preview-icon">
        <FileIcon entry={entry} />
        <p className="preview-note">{tooBig ? "大きいファイルはサーバから読み込みません（開くと確認できます）" : failed ? "サーバから読み込めませんでした" : "サーバから読み込み中…"}</p>
      </div>
    );
  else if (office && local) body = <DocPreview entry={entry} path={local} />;
  else if (IMAGE.has(ext) && !failed)
    body = (
      <img
        className="preview-img"
        src={src}
        alt=""
        draggable={false}
        onError={() => setFailed(true)}
        onLoad={(e) => e.currentTarget.naturalWidth && setDims(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)}
      />
    );
  else if (VIDEO.has(ext)) body = <video className="preview-img" src={src} controls muted={!large} />;
  else if (AUDIO.has(ext))
    body = (
      <div className="preview-song">
        {facts?.cover ? <img src={facts.cover} alt="" draggable={false} /> : <FileIcon entry={entry} />}
        <audio src={src} controls />
      </div>
    );
  else if (ext === "pdf" && pdfOk) body = <iframe className="preview-pdf" src={src} title={entry.name} />;
  else if (ext === "pdf")
    body = (
      <div className="preview-icon">
        <FileIcon entry={entry} />
        {pdfOk === false && <p className="preview-note">PDF として読めないファイルです</p>}
      </div>
    );
  else if (data?.kind === "text") body = <TextPreview entry={entry} text={data.text ?? ""} truncated={data.truncated} />;
  else if (data?.kind === "dir" && data.items?.length)
    body = (
      <ul className="preview-items">
        {data.items.map((it) => (
          <li key={it.name} className={it.isDir ? "dir" : ""}>{it.name}</li>
        ))}
        {(data.count ?? 0) > data.items.length && <li className="more">ほか {(data.count ?? 0) - data.items.length} 項目</li>}
      </ul>
    );
  else
    body = (
      <div className="preview-icon">
        <FileIcon entry={entry} />
      </div>
    );

  const rows: [string, string][] = [
    ["種類", entry.isDir ? "フォルダ" : entry.ext ? `${entry.ext.toUpperCase()} ファイル` : "ファイル"],
    ...(entry.isDir ? (data?.count !== undefined ? [["項目数", `${data.count} 項目`] as [string, string]] : []) : [["サイズ", formatSize(entry.size)] as [string, string]]),
    ...(facts?.info.width ? [["大きさ", `${facts.info.width} × ${facts.info.height} px`] as [string, string]] : dims ? [["大きさ", `${dims} px`] as [string, string]] : []),
    ...(facts?.info.duration ? [["長さ", formatDuration(facts.info.duration)] as [string, string]] : []),
    ...(facts?.info.taken ? [["撮影日", formatDate(takenAt(facts.info.taken), dateFormat)] as [string, string]] : []),
    ...(facts?.rows ?? []),
    ["更新日", formatDate(entry.modified, dateFormat)],
    ...(entry.created ? [["作成日", formatDate(entry.created, dateFormat)] as [string, string]] : []),
    ["場所", entry.path],
  ];
  const real = !entry.path.startsWith("folio://") && !/\.zip[\\/]/i.test(entry.path);
  const map = facts?.place && (
    <button className="btn small" title={facts.place.map((n) => n.toFixed(5)).join(", ")} onClick={() => void api.openUrl(`https://www.google.com/maps?q=${facts.place!.join(",")}`)}>撮影場所を地図で見る</button>
  );
  const textual = (office && !!local && !held) || data?.kind === "text" || (data?.kind === "dir" && !!data.items?.length);
  if (large)
    // Name and details on top, the contents below in the rest of the window.
    return (
      <>
        <header className="preview-head">
          <div className="preview-name">{entry.name}</div>
          <div className="preview-facts">
            {rows.filter(([k]) => k !== "場所" && k !== "種類").map(([k, v]) => (
              <span key={k} title={k}>{v}</span>
            ))}
            {map}
          </div>
        </header>
        <div className={`preview-media k-${kindOf(entry)}${textual ? " textual" : ""}`}>{body}</div>
      </>
    );
  return (
    <>
      <div className={`preview-media k-${kindOf(entry)}${textual ? " textual" : ""}`}>{body}</div>
      <div className="preview-name">{entry.name}</div>
      <div className="preview-actions">
        <button className="btn small" onClick={() => void A.openEntry(entry)}>開く</button>
        <button className="btn small" onClick={() => useStore.getState().set({ previewModal: true })}>大きく表示</button>
        {real && <button className="btn small" onClick={() => void A.copyPathOf(entry.path)}>パスをコピー</button>}
        {real && !remote && <button className="btn small" onClick={() => void A.revealItem(entry.path)}>{isMac ? "Finder で表示" : "エクスプローラで表示"}</button>}
        {map}
      </div>
      <dl className="preview-meta">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {!remote && !entry.path.startsWith("folio://") && !/\.zip[\\/]/i.test(entry.path) && <OriginList path={entry.path} quiet />}
    </>
  );
}

/** Text files: Markdown rendered, CSV / TSV as a table, code coloured, anything else as is. */
function TextPreview({ entry, text, truncated }: { entry: Entry; text: string; truncated: boolean }) {
  const ext = entry.ext;
  const [html, setHtml] = useState<string | null>(null);
  const [mdSource, setMdSource] = useState(false);
  const md = MARKDOWN.has(ext) && !mdSource;

  useEffect(() => {
    let alive = true;
    setHtml(null);
    void loadRich().then((r) => {
      if (!alive) return;
      if (md) setHtml(r.renderMarkdown(text, entry.path));
      else {
        const lang = r.languageOf(ext);
        if (lang) setHtml(r.highlight(text, lang));
      }
    });
    return () => {
      alive = false;
    };
  }, [text, ext, md, entry.path]);

  const more = truncated && <div className="preview-more">…（先頭のみ表示）</div>;
  if (ext === "csv" || ext === "tsv") return <><CsvTable text={text} tab={ext === "tsv"} />{more}</>;
  if (md && html !== null)
    return (
      <>
        <div
          className="preview-md"
          onClick={(e) => {
            const a = (e.target as HTMLElement).closest("a");
            if (!a) return;
            e.preventDefault();
            const href = a.getAttribute("href") ?? "";
            if (/^https?:\/\//i.test(href)) void api.openUrl(href);
          }}
          dangerouslySetInnerHTML={{ __html: html }}
        />
        <button className="btn small ghost preview-toggle" onClick={() => setMdSource(true)}>ソースを表示</button>
        {more}
      </>
    );
  return (
    <>
      {html !== null ? <pre className="preview-text hl" dangerouslySetInnerHTML={{ __html: html }} /> : <pre className="preview-text">{text}</pre>}
      {MARKDOWN.has(ext) && <button className="btn small ghost preview-toggle" onClick={() => setMdSource(false)}>表示に戻す</button>}
      {more}
    </>
  );
}

/** A small CSV / TSV reader: quoted fields with commas, quotes and line breaks inside. */
export function parseCsv(text: string, sep: string, maxRows = 200): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length && rows.length < maxRows; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === sep) { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if ((field || row.length) && rows.length < maxRows) rows.push([...row, field]);
  return rows;
}

function CsvTable({ text, tab }: { text: string; tab: boolean }) {
  const rows = parseCsv(text.replace(/^\uFEFF/, ""), tab ? "\t" : ",");
  if (!rows.length) return null;
  const [head, ...body] = rows;
  const cols = Math.min(30, Math.max(...rows.map((r) => r.length)));
  return (
    <div className="preview-table">
      <table>
        <thead>
          <tr>{Array.from({ length: cols }, (_, i) => <th key={i}>{head[i] ?? ""}</th>)}</tr>
        </thead>
        <tbody>
          {body.map((r, i) => (
            <tr key={i}>{Array.from({ length: cols }, (_, j) => <td key={j}>{r[j] ?? ""}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

