import type { Entry, Tab } from "./types";

export interface ViewOpts {
  showHidden: boolean;
  foldersFirst: boolean;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

let cache = new WeakMap<object, { key: string; result: Entry[] }>();

/** Entries as shown in a tab: hidden files, filter and sort applied. */
export function visibleEntries(tab: Tab, opts: ViewOpts): Entry[] {
  const { showHidden, foldersFirst } = opts;
  const listing = tab.listing;
  if (!listing) return [];
  const key = `${showHidden}|${foldersFirst}|${tab.filter}|${tab.sort.key}|${tab.sort.asc}`;
  const hit = cache.get(listing);
  if (hit && hit.key === key) return hit.result;

  // NFC: macOS keeps many Japanese names decomposed (か + ゛), while typed text is composed.
  const q = tab.filter.normalize("NFC").toLowerCase();
  const dir = tab.sort.asc ? 1 : -1;
  const result = listing.entries
    .filter((e) => (showHidden || !e.hidden) && (!q || e.name.normalize("NFC").toLowerCase().includes(q)))
    .sort((a, b) => {
      if (foldersFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      let c = 0;
      switch (tab.sort.key) {
        case "size": c = a.size - b.size; break;
        case "modified": c = a.modified - b.modified; break;
        case "ext": c = collator.compare(a.ext, b.ext); break;
      }
      return (c || collator.compare(a.name, b.name)) * dir;
    });
  cache.set(listing, { key, result });
  return result;
}

export function resetViewCache() {
  cache = new WeakMap();
}

export function formatSize(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n;
  let i = -1;
  do { v /= 1000; i++; } while (v >= 1000 && i < units.length - 1);
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const dtf = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const rtf = new Intl.RelativeTimeFormat("ja", { numeric: "auto" });
export function formatDate(ms: number, mode: "absolute" | "relative" = "absolute"): string {
  if (!ms) return "—";
  if (mode === "absolute") return dtf.format(ms);
  const diff = (ms - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [unit, sec] of units) if (Math.abs(diff) >= sec) return rtf.format(Math.round(diff / sec), unit);
  return "たった今";
}
