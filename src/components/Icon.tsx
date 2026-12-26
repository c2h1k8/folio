import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { isSftp, localCopy } from "../sftp";
import { isMac } from "../platform";
import { useStore } from "../store";
import type { Entry } from "../types";

/** Base of the icon: protocol (icon://localhost/ on macOS, http://icon.localhost/ on Windows). */
let iconBase: string | null = null;
const PX = 36; // drawn at 18px, sharp on high-DPI screens

/** Files whose icon is their own (apps, executables, shortcuts), not their type's. */
function ownIcon(e: Entry): boolean {
  if (isMac) return e.isDir && e.ext === "app" && !e.path.startsWith("/Volumes/");
  return !e.isDir && ["exe", "lnk", "ico", "url"].includes(e.ext) && !e.path.startsWith("\\\\");
}

export function iconUrl(e: Entry, px = PX): string {
  iconBase ??= convertFileSrc("", "icon");
  if (ownIcon(e)) return `${iconBase}${px}/f/${encodeURIComponent(e.path)}`;
  if (e.isDir) return `${iconBase}${px}/d/`;
  return `${iconBase}${px}/e/${encodeURIComponent(e.ext)}`;
}

/** A content preview (photo, video frame, first PDF page…) made by the OS. */
export function thumbUrl(path: string, px = 256): string {
  iconBase ??= convertFileSrc("", "icon");
  return `${iconBase}${px}/t/${encodeURIComponent(path)}`;
}

/** Pictures on a server are fetched for thumbnails only up to this size. */
const REMOTE_THUMB_MAX = 20 * 1024 * 1024;

/**
 * The file to make a thumbnail from: the item itself, or for a server file a local copy
 * (null until fetched, or when it is too big or can't be read).
 */
export function useThumbSource(entry: Entry, wanted: boolean): string | null {
  const remote = isSftp(entry.path);
  const [local, setLocal] = useState<string | null>(null);
  useEffect(() => {
    setLocal(null);
    if (!remote || !wanted) return;
    let alive = true;
    localCopy(entry.path, entry.size, entry.modified, REMOTE_THUMB_MAX).then(
      (p) => alive && setLocal(p),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [entry.path, entry.size, entry.modified, remote, wanted]);
  if (!wanted) return null;
  return remote ? local : entry.path;
}

const KINDS: Record<string, string[]> = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "svg", "bmp", "tif", "tiff", "ico", "psd", "raw"],
  video: ["mp4", "mov", "mkv", "avi", "webm", "m4v", "wmv"],
  audio: ["mp3", "wav", "flac", "aac", "m4a", "ogg", "aiff"],
  archive: ["zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "dmg", "iso", "lzh"],
  code: ["js", "mjs", "ts", "tsx", "jsx", "rs", "py", "go", "java", "kt", "c", "h", "cpp", "hpp", "cs", "rb", "php", "swift", "json", "yml", "yaml", "toml", "html", "css", "scss", "sh", "zsh", "ps1", "bat", "sql", "lua", "vue", "svelte"],
  doc: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "rtf", "pages", "numbers", "key", "csv", "log"],
  app: ["app", "exe", "msi", "pkg", "appimage", "lnk"],
};
const BY_EXT = new Map(Object.entries(KINDS).flatMap(([k, exts]) => exts.map((e) => [e, k] as const)));

export function kindOf(e: Entry): string {
  if (e.isDir) return e.ext === "app" || e.name.endsWith(".app") ? "app" : "folder";
  return BY_EXT.get(e.ext) ?? "file";
}

export function FileIcon({ entry }: { entry: Entry }) {
  const style = useStore((s) => s.settings.iconStyle);
  const [failed, setFailed] = useState(false);
  if (style === "system" && !failed) {
    return (
      <span className="ficon sys" aria-hidden>
        <img src={iconUrl(entry)} width={18} height={18} draggable={false} decoding="async" onError={() => setFailed(true)} />
        {entry.isSymlink && <span className="ficon-link">↗</span>}
      </span>
    );
  }
  return <SimpleIcon entry={entry} />;
}

function SimpleIcon({ entry }: { entry: Entry }) {
  const kind = kindOf(entry);
  return (
    <span className={`ficon k-${kind}`} aria-hidden>
      {kind === "folder" ? (
        <svg viewBox="0 0 16 16" width="16" height="16">
          <path d="M1.5 4.2c0-.66.54-1.2 1.2-1.2h3.4l1.4 1.5h5.8c.66 0 1.2.54 1.2 1.2v6.6c0 .66-.54 1.2-1.2 1.2H2.7c-.66 0-1.2-.54-1.2-1.2z" fill="currentColor" fillOpacity=".22" stroke="currentColor" strokeWidth="1.1" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="16" height="16">
          <path d="M3.5 1.8h6l3 3v9.4H3.5z" fill="currentColor" fillOpacity=".14" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" />
          <path d="M9.5 1.8v3h3" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" />
        </svg>
      )}
      {entry.isSymlink && <span className="ficon-link">↗</span>}
    </span>
  );
}

/** `pane`: fills that pane's place in the layout. */
export function LayoutIcon({ layout, pane }: { layout: string; pane?: number }) {
  const r = { fill: "none", stroke: "currentColor", strokeWidth: 1.2, rx: 1.5 };
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden>
      {pane !== undefined && (
        <rect
          x={(layout === "cols" || layout === "quad") && pane % 2 ? 8 : 1.5}
          y={(layout === "rows" && pane === 1) || (layout === "quad" && pane > 1) ? 8 : 2.5}
          width={layout === "cols" || layout === "quad" ? 6.5 : 13}
          height={layout === "rows" || layout === "quad" ? 5.5 : 11}
          fill="currentColor"
        />
      )}
      <rect x="1.5" y="2.5" width="13" height="11" {...r} />
      {(layout === "cols" || layout === "quad") && <line x1="8" y1="2.5" x2="8" y2="13.5" stroke="currentColor" strokeWidth="1.2" />}
      {(layout === "rows" || layout === "quad") && <line x1="1.5" y1="8" x2="14.5" y2="8" stroke="currentColor" strokeWidth="1.2" />}
    </svg>
  );
}

/** Line icons for the sidebar (16px, drawn with currentColor). */
const PLACE_PATHS: Record<string, string> = {
  home: "M2.5 7.2 8 2.6l5.5 4.6M4 6v7.2h3v-4h2v4h3V6",
  desktop: "M2 3.2h12v8H2zM6 13.6h4M8 11.2v2.4",
  documents: "M4 1.8h5.2L12 4.6v9.6H4zM9 1.8v3h3M6 8h4M6 10.4h4",
  downloads: "M8 2v8M4.8 7 8 10.2 11.2 7M2.8 13.4h10.4",
  pictures: "M2 3h12v10H2zM2 11l3.6-3.6 3 3L11 8l3 3M10.6 5.8h.01",
  music: "M6 12.2V3.4l7-1.4v8.6M6 12.2a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0zM13 10.6a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0z",
  videos: "M2 3.5h9v9H2zM11 6.5l3-2v7l-3-2",
  volume: "M2 9.5 3.6 3.5h8.8L14 9.5v3H2zM2 9.5h12M11.5 11h.01",
  cloud: "M4.6 12.8a2.9 2.9 0 0 1-.4-5.8 4 4 0 0 1 7.7-.6 3.2 3.2 0 0 1-.3 6.4z",
  network: "M2 3h12v5H2zM8 8v3M2 13.5h12M8 11v2.5M11.5 5.5h.01",
  server: "M2.5 2.5h11v4.5h-11zM2.5 9h11v4.5h-11zM5 4.8h.01M5 11.2h.01",
  fav: "M8 1.9l1.8 3.8 4.1.5-3 2.9.8 4.1L8 11.2l-3.7 2 .8-4.1-3-2.9 4.1-.5z",
  search: "M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM10.3 10.3l3.4 3.4",
  shelf: "M2 9.5v4h12v-4M2 9.5 4 3h8l2 6.5M2 9.5h3.6l.9 1.6h3l.9-1.6H14",
  workspace: "M2 2.5h5v5H2zM9 2.5h5v5H9zM2 9.5h5v4H2zM9 9.5h5v4H9z",
  trash: "M2.5 4h11M6 4V2.5h4V4M3.8 4l.8 9.5h6.8l.8-9.5M6.5 6.5v4.5M9.5 6.5v4.5",
  folder: "M1.8 4.2c0-.6.5-1.1 1.1-1.1h3.3l1.3 1.4h5.6c.6 0 1.1.5 1.1 1.1v6.6c0 .6-.5 1.1-1.1 1.1H2.9c-.6 0-1.1-.5-1.1-1.1z",
};

export function PlaceIcon({ kind }: { kind: string }) {
  const d = PLACE_PATHS[kind] ?? PLACE_PATHS.folder;
  return (
    <svg className={`place-icon k-${kind}`} viewBox="0 0 16 16" width="16" height="16" aria-hidden>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
