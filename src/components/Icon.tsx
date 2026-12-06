import type { Entry } from "../types";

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

export function LayoutIcon({ layout }: { layout: string }) {
  const r = { fill: "none", stroke: "currentColor", strokeWidth: 1.2, rx: 1.5 };
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden>
      <rect x="1.5" y="2.5" width="13" height="11" {...r} />
      {(layout === "cols" || layout === "quad") && <line x1="8" y1="2.5" x2="8" y2="13.5" stroke="currentColor" strokeWidth="1.2" />}
      {(layout === "rows" || layout === "quad") && <line x1="1.5" y1="8" x2="14.5" y2="8" stroke="currentColor" strokeWidth="1.2" />}
    </svg>
  );
}
