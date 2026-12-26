import { api } from "./api";
import { isMediaKey, learn, missing } from "./media";
import { useStore } from "./store";
import type { Entry } from "./types";
import { visibleEntries } from "./view";

const asked = new Set<string>();
const CHUNK = 64;

/** Reads what isn't known yet about these files, a part at a time, and shows it as it comes. */
export async function loadMedia(entries: Entry[]) {
  const want = missing(entries).filter((e) => !asked.has(`${e.path}|${e.modified}`));
  want.forEach((e) => asked.add(`${e.path}|${e.modified}`));
  try {
    for (let i = 0; i < want.length; i += CHUNK) {
      const part = want.slice(i, i + CHUNK);
      const infos = await api.mediaInfo(part.map((e) => e.path));
      const s = useStore.getState();
      // Sorted by one of these facts, items move as they become known: the cursor stays on its item.
      const at = s.panes.map((p) => p.tabs[p.active]).filter((t) => isMediaKey(t.sort.key)).map((t) => ({ id: t.id, path: visibleEntries(t, s.settings)[t.cursor]?.path }));
      part.forEach((e, j) => infos[j] && learn(e, infos[j]));
      for (const { id, path } of at) {
        const t = s.findTab(id);
        const cursor = t && path ? visibleEntries(t, s.settings).findIndex((e) => e.path === path) : -1;
        if (cursor >= 0) s.patchTab(id, { cursor, anchor: cursor });
      }
      s.set({ mediaVersion: useStore.getState().mediaVersion + 1 });
    }
  } finally {
    want.forEach((e) => asked.delete(`${e.path}|${e.modified}`));
  }
}
