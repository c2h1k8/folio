/** 今日 / 昨日 / 今週… above the items of a list sorted by a date. */
import { dateLabel, type Head } from "./dateLabels";
import { mediaOf, mediaVersion } from "./media";
import type { Entry, Tab } from "./types";
import { depthOf } from "./view";

const NONE: Head[] = [];
let cache = new WeakMap<Entry[], { key: string; heads: Head[] }>();

/** The headings of a tab's items as shown (none unless it is sorted by a date). */
export function headsOf(entries: Entry[], tab: Tab, opts: { dateHeads: boolean; foldersFirst: boolean }, now = Date.now()): Head[] {
  const by = tab.sort.key;
  if (!opts.dateHeads || tab.usage || (by !== "modified" && by !== "created" && by !== "taken")) return NONE;
  const key = `${by}|${opts.foldersFirst}|${new Date(now).toDateString()}|${by === "taken" ? mediaVersion() : 0}`;
  const hit = cache.get(entries);
  if (hit?.key === key) return hit.heads;
  const heads: Head[] = [];
  // (Files in groups of their own: duplicates.)
  if (!entries.some((e) => e.group)) {
    entries.forEach((e, i) => {
      // What is in a folder opened in place stays with that folder.
      if (depthOf(e) > 0) return;
      const label = opts.foldersFirst && e.isDir ? "フォルダ" : dateLabel(by === "taken" ? (mediaOf(e)?.taken ?? 0) : e[by], now);
      if (heads[heads.length - 1]?.label !== label) heads.push({ at: i, end: i, label });
    });
    heads.forEach((h, i) => (h.end = heads[i + 1]?.at ?? entries.length));
  }
  const list = heads.length === 1 && heads[0].label === "フォルダ" ? NONE : heads;
  cache.set(entries, { key, heads: list });
  return list;
}
