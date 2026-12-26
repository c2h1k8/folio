/**
 * "The rest like this too?": watches renames done by hand in a list and offers the names the other
 * files would get (predict.ts). Shown as ghost names; Tab takes them, Esc drops them.
 */
import { predict, type Example, type Item } from "./predict";
import { useStore } from "./store";
import type { Entry, Tab } from "./types";
import { visibleEntries } from "./view";

const S = () => useStore.getState();

/** The renames going on in one list, and the list as it was before the first of them. */
interface Run {
  tabId: string;
  place: string;
  order: Item[];
  examples: Example[];
  /** Where each example's file is now → the example. */
  now: Map<string, Example>;
}
let run: Run | null = null;

const itemOf = (e: Entry): Item => ({ path: e.path, name: e.name, isDir: e.isDir });

/** Called before a rename: keeps the order of the list, which the new name may change. */
export function noteOrder(tabId: string, path: string) {
  const t = S().findTab(tabId);
  if (!t || !S().settings.predictRename) return void (run = null);
  if (run && run.tabId === tabId && run.place === t.path && (run.now.has(path) || run.order.some((i) => i.path === path))) return;
  run = { tabId, place: t.path, order: visibleEntries(t, S().settings).map(itemOf), examples: [], now: new Map() };
}

/** Called after a rename: `path` is now `to`, called `name`. */
export function learnRename(tabId: string, path: string, to: string, name: string) {
  const t = S().findTab(tabId);
  if (!run || !t || run.tabId !== tabId || run.place !== t.path) return;
  const again = run.now.get(path);
  if (again) {
    // Renamed a second time: only the final name counts.
    run.now.delete(path);
    again.to = name;
    run.now.set(to, again);
    run.examples = [...run.examples.filter((e) => e !== again), again];
  } else {
    const from = run.order.find((i) => i.path === path);
    if (!from) return;
    const ex = { from, to: name };
    run.examples.push(ex);
    run.now.set(to, ex);
  }
  const folderOf = (i: Item) => i.path.slice(0, i.path.length - i.name.length);
  const key = (i: Item, n: string) => folderOf(i) + n.normalize("NFC").toLowerCase();
  const names = new Set([...(t.listing?.entries ?? []), ...visibleEntries(t, S().settings)].map((e) => key(e, e.name)));
  const next = predict(run.examples, run.order, (i, n) => names.has(key(i, n)));
  S().patchTab(tabId, { suggest: next ? Object.fromEntries(next) : undefined });
}

/** Forget the examples and take the ghost names away. */
export function dropSuggestion(tabId: string) {
  if (run?.tabId === tabId) run = null;
  if (S().findTab(tabId)?.suggest) S().patchTab(tabId, { suggest: undefined });
}

/** What would be renamed: only items on the list now, so nothing changes that couldn't be seen. */
export function suggested(tab: Tab): { from: string; name: string; to: string }[] {
  const { suggest } = tab;
  const asList = !tab.view || tab.view === "list" || (tab.view === "columns" && tab.path.startsWith("folio://"));
  if (!suggest || !asList) return [];
  return visibleEntries(tab, S().settings).flatMap((e) => (suggest[e.path] ? [{ from: e.path, name: e.name, to: suggest[e.path] }] : []));
}
