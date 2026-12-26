import { isMediaKey, mediaValue, mediaVersion } from "./media";
import type { Entry, SortKey, Tab } from "./types";

export interface ViewOpts {
  showHidden: boolean;
  foldersFirst: boolean;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Extra filter matching (Migemo: romaji also finds Japanese names), on composed names; null when off. */
let extraMatcher: ((query: string) => RegExp | null) | null = null;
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

/** Sorted (and hidden files dropped) the way the tab sorts. */
function sortEntries(entries: Entry[], tab: Tab, opts: ViewOpts): Entry[] {
  const { showHidden, foldersFirst } = opts;
  const dir = tab.sort.asc ? 1 : -1;
  return entries
    .filter((e) => showHidden || !e.hidden)
    .sort((a, b) => {
      if (foldersFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      // Search results in name order: the items whose own name matched come first, either way round.
      if (tab.sort.key === "name" && (a.rank ?? 0) !== (b.rank ?? 0)) return (a.rank ?? 0) - (b.rank ?? 0);
      let c = 0;
      switch (tab.sort.key) {
        case "size": c = a.size - b.size; break;
        case "modified": c = a.modified - b.modified; break;
        case "created": c = a.created - b.created; break;
        case "ext": c = collator.compare(a.ext, b.ext); break;
        case "taken":
        case "dims":
        case "duration": {
          const [x, y] = [mediaValue(a, tab.sort.key), mediaValue(b, tab.sort.key)];
          // Files without it stay at the end, either way round.
          if (!x !== !y) return x ? -1 : 1;
          c = x - y;
        }
      }
      // Duplicate view: files of one group stay together.
      return (c || (a.group ?? 0) - (b.group ?? 0) || collator.compare(a.name, b.name)) * dir;
    });
}

function filterEntries(entries: Entry[], filter: string): Entry[] {
  // NFC: macOS keeps many Japanese names decomposed (か + ゛), while typed text is composed.
  const q = filter.normalize("NFC").toLowerCase();
  const match = extraMatcher?.(filter) ?? null;
  return entries.filter((e) => fold(e).includes(q) || (match?.test(e.name.normalize("NFC")) ?? false));
}

/** Which parts of a (composed) name the filter matched, in order and apart from each other. */
export function matchRanges(name: string, filter: string): [number, number][] {
  const q = filter.normalize("NFC").toLowerCase();
  const hay = name.toLowerCase();
  const out: [number, number][] = [];
  // (A few letters change length in lower case; positions would be off.)
  if (q && hay.length === name.length) for (let i = hay.indexOf(q); i >= 0; i = hay.indexOf(q, i + q.length)) out.push([i, i + q.length]);
  if (out.length) return out;
  const re = extraMatcher?.(filter);
  if (re) for (const m of name.matchAll(new RegExp(re.source, "gi"))) if (m[0]) out.push([m.index, m.index + m[0].length]);
  return out;
}

/** (The facts about photos and videos come in later: the order changes with them.) */
const orderKey = (k: SortKey) => (isMediaKey(k) ? `${k}${mediaVersion()}` : k);

/** Folders opened in place in the list (▸): how deep an entry is shown (0 = the folder itself). */
const depths = new WeakMap<Entry, number>();
export const depthOf = (e: Entry) => depths.get(e) ?? 0;
let expandedCache = new WeakMap<object, { key: string; top: Entry[]; result: Entry[] }>();

/**
 * Entries as shown in a tab: hidden files, filter and sort applied. Sorting is cached per
 * listing, so typing in the filter only filters (re-sorting tens of thousands of names with a
 * locale-aware collator on each keystroke is what made big folders lag). Folders opened in place
 * have their contents right below them, sorted and filtered the same way.
 */
export function visibleEntries(tab: Tab, opts: ViewOpts): Entry[] {
  const top = topEntries(tab, opts);
  const open = tab.expanded;
  if (!open || (tab.view && tab.view !== "list") || !Object.keys(open).length) return top;
  const key = `${opts.showHidden}|${opts.foldersFirst}|${orderKey(tab.sort.key)}|${tab.sort.asc}|${tab.filter}|${matcherVersion}`;
  const hit = expandedCache.get(open);
  if (hit && hit.key === key && hit.top === top) return hit.result;
  const result: Entry[] = [];
  const walk = (list: Entry[], depth: number) => {
    for (const e of list) {
      depths.set(e, depth);
      result.push(e);
      const kids = e.isDir ? open[e.path] : undefined;
      if (kids) {
        const sortedKids = sortEntries(kids, tab, opts);
        walk(tab.filter ? filterEntries(sortedKids, tab.filter) : sortedKids, depth + 1);
      }
    }
  };
  walk(top, 0);
  expandedCache.set(open, { key, top, result });
  return result;
}

function topEntries(tab: Tab, opts: ViewOpts): Entry[] {
  const { showHidden, foldersFirst } = opts;
  const listing = tab.listing;
  if (!listing) return [];
  const sortKey = `${showHidden}|${foldersFirst}|${orderKey(tab.sort.key)}|${tab.sort.asc}|${listing.entries.length}`;
  let base = sorted.get(listing);
  if (!base || base.key !== sortKey) {
    base = { key: sortKey, result: sortEntries(listing.entries, tab, opts) };
    sorted.set(listing, base);
    filtered.delete(listing);
  }
  if (!tab.filter) return base.result;
  const fkey = `${sortKey}|${tab.filter}|${matcherVersion}`;
  const hit = filtered.get(listing);
  if (hit && hit.key === fkey) return hit.result;
  const result = filterEntries(base.result, tab.filter);
  filtered.set(listing, { key: fkey, result });
  return result;
}

export function resetViewCache() {
  sorted = new WeakMap();
  filtered = new WeakMap();
  expandedCache = new WeakMap();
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
