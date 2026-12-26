import * as A from "./actions";
import { useJobs } from "./jobs";
import { bindingsOf, chordOf, allCommands, runCommand } from "./commands";
import { dialogInFront } from "./focus";
import { composing } from "./platform";
import { useStore } from "./store";
import { dropSuggestion, suggested, suggestedMove } from "./suggest";
import type { Settings } from "./types";

const S = () => useStore.getState();

/** binding ("g g") → command id, rebuilt whenever the user's keymap changes. */
let table = new Map<string, string>();
let prefixes = new Set<string>();
let builtFor: Settings["keymap"] | null = null;
let builtOf: unknown = null;

function rebuild() {
  const keymap = S().settings.keymap;
  const commands = allCommands();
  if (keymap === builtFor && commands === builtOf) return;
  builtFor = keymap;
  builtOf = commands;
  table = new Map();
  prefixes = new Set();
  for (const c of allCommands()) {
    for (const b of bindingsOf(c.id)) {
      if (!table.has(b)) table.set(b, c.id);
      const chords = b.split(" ");
      for (let i = 1; i < chords.length; i++) prefixes.add(chords.slice(0, i).join(" "));
    }
  }
}

/** Command id currently bound to a binding (used by the settings screen to show conflicts). */
export function commandFor(binding: string): string | undefined {
  rebuild();
  return table.get(binding);
}

let pending: string[] = [];
let pendingTimer: number | undefined;
function setPending(chords: string[]) {
  pending = chords;
  clearTimeout(pendingTimer);
  S().set({ pendingKeys: chords.join(" ") });
  if (chords.length) pendingTimer = window.setTimeout(() => setPending([]), 1200);
}

export function onKeyDown(e: KeyboardEvent) {
  const s = S();
  // Left alone (in a dialog, with Shift…), WebView2 would reload the whole app.
  if (e.key === "F5") e.preventDefault();
  if (!s.ready || composing(e)) return;
  // Dialogs and text fields handle their own keys.
  if (dialogInFront()) return;
  if (s.paletteOpen || s.settingsOpen || s.dialog || s.groupEditor || s.folderPicker || s.imageBatch || s.hashes || s.inUse || s.attrsOf || s.zipLock || s.historyOpen || s.fileDiff || s.gitView || s.gitRepos || s.originOf || s.searchOpen || s.batchRename || useJobs.getState().conflicts.length) return;
  if ((e.target as HTMLElement).closest("input, textarea, select")) return;
  if (s.previewModal && e.key === "Escape") {
    e.preventDefault();
    s.set({ previewModal: false });
    return;
  }

  // Thumbnail grid: ← → move between items (in the list they go to the parent / into a folder).
  const t = s.tab();
  if (t.view === "grid" && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    e.preventDefault();
    A.setCursor(t.cursor + (e.key === "ArrowLeft" ? -1 : 1), e.shiftKey);
    return;
  }

  const chord = chordOf(e);
  if (!chord) return;
  // Ghost names on show: Tab takes them, Esc drops them (before their usual meaning).
  if (!pending.length && !s.menu && !s.previewModal && ((chord === "tab" && suggested(t).length) || (chord === "escape" && (suggested(t).length || suggestedMove(t))))) {
    e.preventDefault();
    e.stopPropagation();
    if (chord === "tab") void A.acceptSuggestion(t.id);
    else dropSuggestion(t.id);
    return;
  }
  // The menu takes ↑ ↓ Enter Esc itself; any other key closes it and does what it always does.
  if (s.menu) s.set({ menu: null });
  if (e.key === "ContextMenu") swallowNativeMenu();
  rebuild();

  // Esc half way through a sequence only takes the sequence back (marks and the filter stay).
  if (pending.length && chord === "escape") {
    setPending([]);
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  const tryRun = (seq: string[]): boolean => {
    const key = seq.join(" ");
    const id = table.get(key);
    if (id) {
      setPending([]);
      if (S().previewModal) runInPreview(id);
      else runCommand(id);
      return true;
    }
    if (prefixes.has(key)) {
      setPending(seq);
      return true;
    }
    return false;
  };

  let handled = tryRun([...pending, chord]);
  if (!handled && pending.length) {
    // The sequence went nowhere: start over with this key on its own.
    setPending([]);
    handled = tryRun([chord]);
  }
  if (handled) {
    e.preventDefault();
    e.stopPropagation();
  }
}

/** The menu key also makes the web view send its own contextmenu event as it's let go: ignore that one. */
function swallowNativeMenu() {
  const stop = (ev: Event) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };
  const done = () => {
    window.removeEventListener("keyup", done, true);
    setTimeout(() => window.removeEventListener("contextmenu", stop, true), 100);
  };
  window.addEventListener("contextmenu", stop, true);
  window.addEventListener("keyup", done, true);
}

/** Commands that keep the large preview open: it follows the cursor, as Quick Look does. */
const IN_PREVIEW = new Set(["down", "up", "extend-down", "extend-up", "top", "bottom", "pagedown", "pageup", "halfdown", "halfup", "mark", "preview-down", "preview-up", "preview-play"]);

/** While the large preview is open, only cursor moves, open and close do anything. */
function runInPreview(id: string) {
  if (IN_PREVIEW.has(id)) return runCommand(id);
  if (id === "quicklook" || id === "preview-modal") return S().set({ previewModal: false });
  if (id === "open") {
    S().set({ previewModal: false });
    runCommand(id);
  }
}

/** Menu bar items (macOS) run the same commands as their shortcuts. */
export function onMenu(id: string) {
  const s = S();
  if (s.settingsOpen && id !== "settings") s.set({ settingsOpen: null });
  if (s.previewModal) {
    s.set({ previewModal: false });
    if (id === "quicklook" || id === "preview-modal") return;
  }
  runCommand(id);
}
