import type { Entry, Tab } from "./types";

export interface ViewOpts {
  showHidden: boolean;
  foldersFirst: boolean;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Extra filter matching (Migemo: romaji also finds Japanese names); null when off. */
let extraMatcher: ((query: string) => ((name: string) => boolean) | null) | null = null;
let matcherVersion = 0;
export function setFilterMatcher(m: typeof extraMatcher) {
  extraMatcher = m;
  matcherVersion++;
}

let sorted = new WeakMap<object, { key: string; result: Entry[] }>();
let filtered = new WeakMap<object, { key: string; result: Entry[] }>();
/** NFC + lowercase names, computed once per entry (normalize is slow on big folders). */
const folded = new WeakMap<Entry, string>();
const fold = (e: Entry) => {
  let f = folded.get(e);
  if (f === undefined) folded.set(e, (f = e.name.normalize("NFC").toLowerCase()));
  return f;
};

/**
 * Entries as shown in a tab: hidden files, filter and sort applied. Sorting is cached per
 * listing, so typing in the filter only filters (re-sorting tens of thousands of names with a
 * locale-aware collator on each keystroke is what made big folders lag).
 */
export function visibleEntries(tab: Tab, opts: ViewOpts): Entry[] {
  const { showHidden, foldersFirst } = opts;
  const listing = tab.listing;
  if (!listing) return [];
  const sortKey = `${showHidden}|${foldersFirst}|${tab.sort.key}|${tab.sort.asc}|${listing.entries.length}`;
  let base = sorted.get(listing);
  if (!base || base.key !== sortKey) {
    const dir = tab.sort.asc ? 1 : -1;
    const result = listing.entries
      .filter((e) => showHidden || !e.hidden)
      .sort((a, b) => {
        if (foldersFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        let c = 0;
        switch (tab.sort.key) {
          case "size": c = a.size - b.size; break;
          case "modified": c = a.modified - b.modified; break;
          case "created": c = a.created - b.created; break;
          case "ext": c = collator.compare(a.ext, b.ext); break;
        }
        // Duplicate view: files of one group stay together.
        return (c || (a.group ?? 0) - (b.group ?? 0) || collator.compare(a.name, b.name)) * dir;
      });
    base = { key: sortKey, result };
    sorted.set(listing, base);
    filtered.delete(listing);
  }
  if (!tab.filter) return base.result;
  const fkey = `${sortKey}|${tab.filter}|${matcherVersion}`;
  const hit = filtered.get(listing);
  if (hit && hit.key === fkey) return hit.result;
  // NFC: macOS keeps many Japanese names decomposed (か + ゛), while typed text is composed.
  const q = tab.filter.normalize("NFC").toLowerCase();
  const match = extraMatcher?.(tab.filter) ?? null;
  const result = base.result.filter((e) => fold(e).includes(q) || (match?.(e.name) ?? false));
  filtered.set(listing, { key: fkey, result });
  return result;
}

export function resetViewCache() {
  sorted = new WeakMap();
  filtered = new WeakMap();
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
const dtfShort = new Intl.DateTimeFormat(undefined, { year: "2-digit", month: "2-digit", day: "2-digit" });
const rtf = new Intl.RelativeTimeFormat("ja", { numeric: "auto" });
export function formatDate(ms: number, mode: "absolute" | "relative" | "short" = "absolute"): string {
  if (!ms) return "—";
  if (mode === "absolute") return dtf.format(ms);
  if (mode === "short") return dtfShort.format(ms);
  const diff = (ms - Date.now()) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [unit, sec] of units) if (Math.abs(diff) >= sec) return rtf.format(Math.round(diff / sec), unit);
  return "たった今";
}
