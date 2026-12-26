/**
 * Development build only: lets screenshots of each screen be taken without sending keystrokes.
 * Steps are read from devdrive.json in the dev build's config folder, run, and the file is
 * cleared; devdone.json is written afterwards. While devlock.json exists, keyboard shortcuts are
 * ignored, so typing meant for another app can't act on files.
 */
import { api } from "./api";
import { commandById } from "./commands";
import { useStore } from "./store";
import type { Settings } from "./types";
import { visibleEntries } from "./view";

let devLocked = false;

interface Step {
  /** A command id from commands.ts. */
  run?: string;
  /** Store fields to set (e.g. { settingsOpen: "appearance" }). */
  set?: Record<string, unknown>;
  settings?: Partial<Settings>;
  layout?: "single" | "cols" | "rows" | "quad";
  pane?: number;
  nav?: string;
  /** Put the cursor on the entry with this name. */
  cursor?: string;
  wait?: number;
  /** Confirm the dialog on screen with this text in its field. */
  confirm?: string;
  /** Run this code in the page (an async function body), e.g. to dispatch mouse events. */
  js?: string;
  /** Cancel every running copy / move job. */
  cancelJobs?: boolean;
  /** Append the active tab's path and cursor item to devstate.json after this step. */
  dump?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runStep(st: Step) {
  const s = useStore.getState();
  if (st.pane !== undefined) s.setActivePane(st.pane);
  if (st.layout) s.setLayout(st.layout);
  if (st.settings) s.updateSettings(st.settings);
  if (st.nav) await s.navigate(st.pane ?? useStore.getState().activePane, st.nav);
  if (st.cursor) {
    const t = useStore.getState().tab();
    const i = visibleEntries(t, useStore.getState().settings).findIndex((e) => e.name === st.cursor);
    if (i >= 0) useStore.getState().patchTab(t.id, { cursor: i, anchor: i });
  }
  if (st.set) useStore.getState().set(st.set as never);
  if (st.run) commandById(st.run)?.run();
  if (st.confirm !== undefined) {
    const d = useStore.getState().dialog;
    useStore.getState().set({ dialog: null });
    d?.onConfirm(st.confirm, d.checkbox?.checked ?? false);
  }
  if (st.js) {
    try {
      await new Function(`return (async () => { ${st.js} })()`)();
    } catch (e) {
      console.error("[devdrive] js", e);
    }
  }
  if (st.cancelJobs) {
    const { useJobs } = await import("./jobs");
    for (const id of Object.keys(useJobs.getState().jobs)) await api.jobControl(Number(id), "cancel");
  }
  await sleep(st.wait ?? 150);
  if (st.dump) {
    // Where the active tab is and what is under the cursor, for checks without screenshots.
    const t = useStore.getState().tab();
    const at = visibleEntries(t, useStore.getState().settings)[t.cursor]?.path ?? null;
    const prev = JSON.parse((await api.loadJson("devstate").catch(() => null)) || "[]");
    await api.saveJson("devstate", JSON.stringify([...prev, { path: t.path, cursor: at, history: t.history, histIndex: t.histIndex }]));
  }
}

export async function startDevDriver() {
  if (!import.meta.env.DEV) return;
  devLocked = !!(await api.loadJson("devlock").catch(() => null));
  if (!devLocked) return;
  // Swallow every key before anything in the page sees it.
  window.addEventListener("keydown", (e) => { if (!e.isTrusted) return; e.preventDefault(); e.stopImmediatePropagation(); }, true);
  window.addEventListener("keyup", (e) => { if (!e.isTrusted) return; e.preventDefault(); e.stopImmediatePropagation(); }, true);
  setInterval(async () => {
    const raw = await api.loadJson("devdrive").catch(() => null);
    let steps: Step[] | null = null;
    try {
      steps = raw ? JSON.parse(raw) : null;
    } catch {
      steps = null;
    }
    if (!Array.isArray(steps)) return;
    await api.saveJson("devdrive", "null");
    for (const st of steps) await runStep(st);
    await api.saveJson("devdone", JSON.stringify(Date.now()));
  }, 500);
}
