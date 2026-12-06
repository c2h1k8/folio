/** The terminal panel under the panes: open / close, follow the folder on screen. */
import { create } from "zustand";
import { useStore } from "./store";

interface TermState {
  open: boolean;
  height: number;
  /** Set when the panel should `cd` to a folder; the panel clears it. */
  cdTo: string | null;
  /** A command to type into the shell (launcher ">", script commands). */
  run: string | null;
  focusNonce: number;
}

export const useTerminal = create<TermState>(() => ({
  open: false,
  height: Number(localStorage.getItem("folio.termHeight")) || 260,
  cdTo: null,
  run: null,
  focusNonce: 0,
}));

/** Runs a command in the terminal panel (opening it). */
export function runInTerminal(cmd: string) {
  const s = useStore.getState();
  if (!s.settings.terminal) return s.toast({ kind: "info", text: "ターミナルは 設定 → 機能 でオフになっています" });
  useTerminal.setState((t) => ({ open: true, run: cmd, focusNonce: t.focusNonce + 1 }));
}

const realFolder = () => {
  const p = useStore.getState().tab().path;
  return p.startsWith("folio://") || /\.zip([\\/]|$)/i.test(p) ? null : p;
};

export function toggleTerminal() {
  const s = useStore.getState();
  if (!s.settings.terminal) return s.toast({ kind: "info", text: "ターミナルは 設定 → 機能 でオフになっています" });
  const open = !useTerminal.getState().open;
  useTerminal.setState((t) => ({ open, focusNonce: open ? t.focusNonce + 1 : t.focusNonce }));
  if (!open) document.querySelector<HTMLElement>(".pane.active .flist-scroll")?.focus();
}

/** Opens the terminal (if needed) in the folder on screen. */
export function terminalHere() {
  const s = useStore.getState();
  if (!s.settings.terminal) return s.toast({ kind: "info", text: "ターミナルは 設定 → 機能 でオフになっています" });
  const dir = realFolder();
  if (!dir) return s.toast({ kind: "info", text: "このフォルダではターミナルを開けません" });
  useTerminal.setState((t) => ({ open: true, cdTo: dir, focusNonce: t.focusNonce + 1 }));
}

export const terminalCwd = () => realFolder() ?? useStore.getState().home;

/** Quotes a path for the shell (POSIX shells; PowerShell on Windows). */
export function shellQuote(p: string, windows: boolean) {
  return windows ? `'${p.replace(/'/g, "''")}'` : `'${p.replace(/'/g, `'\\''`)}'`;
}
