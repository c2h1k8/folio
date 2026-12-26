/** The terminal panel under the panes: open / close, follow the folder on screen. */
import { create } from "zustand";
import { api } from "./api";
import { isMac } from "./platform";
import { useStore } from "./store";

interface TermState {
  open: boolean;
  height: number;
  /** Set when the panel should `cd` to a folder; the panel clears it. */
  cdTo: string | null;
  /** A command to type into the shell (launcher ">", script commands). */
  run: string | null;
  /** Hide the panel when the shell `run` was typed into exits (launcher ">>"). */
  closeOnExit: boolean;
  /** Bumped to start a new shell (after one exited). */
  gen: number;
  /** The shell has exited: the next open / run starts a new one. */
  exited: boolean;
  focusNonce: number;
  /** The last thing typed was Enter: what is printed now comes from a command. */
  ran: boolean;
}

export const useTerminal = create<TermState>(() => ({
  open: false,
  height: Number(localStorage.getItem("folio.termHeight")) || 260,
  cdTo: null,
  run: null,
  closeOnExit: false,
  gen: 0,
  exited: false,
  focusNonce: 0,
  ran: false,
}));

/** A new shell in place of one that exited. */
const revive = (t: TermState) => (t.exited ? { gen: t.gen + 1, exited: false } : {});

/**
 * Runs a command in the terminal chosen in the settings: the panel (opening it), or a new
 * Command Prompt / PowerShell / Terminal window. With `close`, the shell ends after the command
 * (the panel hides, the window closes).
 */
export function runInTerminal(cmd: string, close = false) {
  const s = useStore.getState();
  const target = s.settings.shellTarget;
  if (target !== "internal") {
    void api.runInShellWindow(cmd, terminalCwd(), target, !close).catch((e) => s.toast({ kind: "error", text: String(e) }));
    return;
  }
  if (!s.settings.terminal) return s.toast({ kind: "info", text: "ターミナルは 設定 → 機能 でオフになっています" });
  const win = !isMac && navigator.userAgent.includes("Windows");
  // The panel's shell is cmd on Windows, the login shell elsewhere.
  const line = close ? (win ? `${cmd} & exit` : `${cmd}; exit`) : cmd;
  useTerminal.setState((t) => ({ ...revive(t), open: true, run: line, closeOnExit: close, focusNonce: t.focusNonce + 1 }));
}

const realFolder = () => {
  const p = useStore.getState().tab().path;
  return p.startsWith("folio://") || /\.zip([\\/]|$)/i.test(p) ? null : p;
};

/** Higher or lower, by `by` pixels. */
export function resizeTerminal(by: number) {
  useTerminal.setState((t) => ({ height: Math.max(120, Math.min(window.innerHeight - 200, t.height + by)) }));
  localStorage.setItem("folio.termHeight", String(useTerminal.getState().height));
}

/** From the list into the terminal (opened when it isn't), and back. */
export function switchTerminal() {
  if (document.activeElement?.closest(".term-panel")) return document.querySelector<HTMLElement>(".pane.active .flist-scroll")?.focus();
  if (!useTerminal.getState().open) return toggleTerminal();
  useTerminal.setState((t) => ({ focusNonce: t.focusNonce + 1 }));
}

export function toggleTerminal() {
  const s = useStore.getState();
  if (!s.settings.terminal) return s.toast({ kind: "info", text: "ターミナルは 設定 → 機能 でオフになっています" });
  const open = !useTerminal.getState().open;
  useTerminal.setState((t) => ({ ...(open ? revive(t) : {}), open, focusNonce: open ? t.focusNonce + 1 : t.focusNonce }));
  if (!open) document.querySelector<HTMLElement>(".pane.active .flist-scroll")?.focus();
}

/** Opens the terminal (if needed) in a folder: the one on screen, unless told. */
export function terminalHere(dir = realFolder()) {
  const s = useStore.getState();
  if (!s.settings.terminal) return s.toast({ kind: "info", text: "ターミナルは 設定 → 機能 でオフになっています" });
  if (!dir) return s.toast({ kind: "info", text: "このフォルダではターミナルを開けません" });
  useTerminal.setState((t) => ({ ...revive(t), open: true, cdTo: dir, focusNonce: t.focusNonce + 1 }));
}

export const terminalCwd = () => realFolder() ?? useStore.getState().home;

/**
 * The command that goes to a folder. On Windows it depends on the shell: the panel runs the
 * Command Prompt, where `cd` needs /d to change drives and can't go to \\server\share (pushd can).
 */
export function cdCommand(p: string, shell: string) {
  if (isMac || !navigator.userAgent.includes("Windows")) return `cd '${p.replace(/'/g, `'\\''`)}'`;
  if (shell === "powershell") return `Set-Location -LiteralPath '${p.replace(/'/g, "''")}'`;
  return p.startsWith("\\\\") ? `pushd "${p}"` : `cd /d "${p}"`;
}
