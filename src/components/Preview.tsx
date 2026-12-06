import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { api, type Preview as PreviewData } from "../api";
import { useStore } from "../store";
import type { Entry } from "../types";
import { formatDate, formatSize, visibleEntries } from "../view";
import { FileIcon, kindOf } from "./Icon";

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic", "tif", "tiff"]);
const VIDEO = new Set(["mp4", "mov", "m4v", "webm"]);
const AUDIO = new Set(["mp3", "wav", "m4a", "aac", "ogg", "flac"]);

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

function PreviewBody({ entry, dateFormat }: { entry: Entry; dateFormat: "absolute" | "relative" }) {
  const [data, setData] = useState<PreviewData | null>(null);
  const [failed, setFailed] = useState(false);
  const ext = entry.ext;
  const media = IMAGE.has(ext) || VIDEO.has(ext) || AUDIO.has(ext) || ext === "pdf";

  useEffect(() => {
    if (media) return;
    // Small delay so holding j/k doesn't read every file on the way.
    const t = setTimeout(() => void api.readPreview(entry.path).then(setData).catch(() => setFailed(true)), 120);
    return () => clearTimeout(t);
  }, [entry.path, media]);

  const src = media ? convertFileSrc(entry.path) : "";
  let body: React.ReactNode;
  if (IMAGE.has(ext) && !failed) body = <img className="preview-img" src={src} alt="" draggable={false} onError={() => setFailed(true)} />;
  else if (VIDEO.has(ext)) body = <video className="preview-img" src={src} controls muted />;
  else if (AUDIO.has(ext)) body = <audio src={src} controls />;
  else if (ext === "pdf") body = <iframe className="preview-pdf" src={src} title={entry.name} />;
  else if (data?.kind === "text")
    body = (
      <pre className="preview-text">
        {data.text}
        {data.truncated && "\n…（先頭のみ表示）"}
      </pre>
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
    ["更新日", formatDate(entry.modified, dateFormat)],
    ["場所", entry.path],
  ];
  return (
    <>
      <div className={`preview-media k-${kindOf(entry)}`}>{body}</div>
      <div className="preview-name">{entry.name}</div>
      <dl className="preview-meta">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
