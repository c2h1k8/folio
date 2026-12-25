/**
 * Folders you go to often and recently ("frecency", like zoxide / z): every visit counts, and
 * recent visits count more. Kept in visits.json in the config folder, separate from the settings.
 */
import { api } from "./api";
import { pathKey } from "./platform";

interface Visit {
  /** Number of visits. */
  n: number;
  /** Last visit, ms since the epoch. */
  t: number;
}

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const MAX = 600;
const KEEP = 500;

let visits: Record<string, Visit> = {};
let timer: number | undefined;

export async function loadVisits() {
  try {
    const raw = await api.loadJson("visits");
    const v = raw ? JSON.parse(raw) : {};
    visits = v && typeof v === "object" ? v : {};
  } catch {
    visits = {};
  }
}

function persist() {
  clearTimeout(timer);
  timer = window.setTimeout(() => void api.saveJson("visits", JSON.stringify(visits)).catch(() => {}), 1500);
}

export function score(v: Visit, now = Date.now()) {
  const age = now - v.t;
  const w = age < HOUR ? 4 : age < DAY ? 2 : age < 7 * DAY ? 1 : age < 30 * DAY ? 0.5 : 0.25;
  return v.n * w;
}

/** Folders that can't be jumped back to: virtual views and the inside of zip files. */
const skip = (path: string) => path.startsWith("folio://") || /\.zip([\\/]|$)/i.test(path);

export function recordVisit(path: string) {
  if (skip(path)) return;
  const v = visits[path];
  visits[path] = { n: (v?.n ?? 0) + 1, t: Date.now() };
  const keys = Object.keys(visits);
  if (keys.length > MAX) {
    const now = Date.now();
    const keep = keys.sort((a, b) => score(visits[b], now) - score(visits[a], now)).slice(0, KEEP);
    visits = Object.fromEntries(keep.map((k) => [k, visits[k]]));
  }
  persist();
}

export function forgetVisit(path: string) {
  delete visits[path];
  persist();
}

export function clearVisits() {
  visits = {};
  persist();
}

/** Visited folders, best first. */
export function frecent(): { path: string; score: number }[] {
  const now = Date.now();
  const seen = new Set<string>();
  return Object.entries(visits)
    .map(([path, v]) => ({ path, score: score(v, now) }))
    .sort((a, b) => b.score - a.score)
    .filter(({ path }) => !seen.has(pathKey(path)) && !!seen.add(pathKey(path)));
}
