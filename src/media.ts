/** Facts about photos, videos and sound for the list's columns, read once per file and kept. */
import type { Entry, SortKey } from "./types";

export interface MediaInfo {
  taken: number;
  width: number;
  height: number;
  /** ms */
  duration: number;
}
const PICTURE = new Set(["jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif"]);
const VIDEO = new Set(["mp4", "mov", "m4v", "mkv", "webm"]);
const AUDIO = new Set(["mp3", "flac", "wav", "ogg", "opus", "aac", "aiff", "aif", "wma", "m4a"]);
export type MediaKey = "taken" | "dims" | "duration";
export const MEDIA_KEYS: MediaKey[] = ["taken", "dims", "duration"];
export const isMediaKey = (k: SortKey): k is MediaKey => (MEDIA_KEYS as string[]).includes(k);

const real = (e: Entry) => !e.isDir && !e.online && !/^(sftp|folio):\/\//i.test(e.path) && !/\.zip[\\/]/i.test(e.path);
/** Whether a file has this kind of fact at all. */
export const hasFact = (e: Entry, k: MediaKey) => real(e) && (k === "duration" ? VIDEO.has(e.ext) || AUDIO.has(e.ext) : PICTURE.has(e.ext) || VIDEO.has(e.ext));

const known = new Map<string, { modified: number; info: MediaInfo }>();
let version = 0;
/** Goes up when more is known: part of the keys of cached orders. */
export const mediaVersion = () => version;

export function mediaOf(e: Entry): MediaInfo | undefined {
  const k = known.get(e.path);
  return k?.modified === e.modified ? k.info : undefined;
}

export function mediaValue(e: Entry, k: MediaKey): number {
  const i = mediaOf(e);
  return !i ? 0 : k === "dims" ? i.width * i.height : i[k];
}

/** The files among these whose facts aren't known yet. */
export const missing = (entries: Entry[]) => entries.filter((e) => (hasFact(e, "taken") || hasFact(e, "duration")) && !mediaOf(e));

/** Photos say it in local time, videos in seconds since 1970 (UTC). */
export const takenAt = (t: string | null) => (!t ? 0 : t.startsWith("@") ? Number(t.slice(1)) * 1000 : new Date(t.replace(" ", "T")).getTime() || 0);
/** Kinds of file the preview says more about. */
export const factsOf = (ext: string) => PICTURE.has(ext) || VIDEO.has(ext) || AUDIO.has(ext);

export function learn(e: Entry, raw: { taken: string | null; width: number; height: number; duration: number }) {
  const taken = takenAt(raw.taken);
  if (known.size > 50_000) known.clear();
  known.set(e.path, { modified: e.modified, info: { ...raw, taken } });
  version++;
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}
