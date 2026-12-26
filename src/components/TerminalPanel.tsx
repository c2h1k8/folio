/** xterm.js connected to a pty in the backend. Loaded the first time it is opened. */
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { api } from "../api";
import { bindingsOf, chordOf } from "../commands";
import { isMac } from "../platform";
import { useStore } from "../store";
import { cdCommand, terminalCwd, switchTerminal, toggleTerminal, useTerminal } from "../terminal";

let counter = 0;

export function TerminalPanel() {
  const { open, height, cdTo, run, focusNonce, gen } = useTerminal();
  // Under the Git view it stands at the bottom of that (the same shell, so what runs goes on when it closes).
  const git = useStore((s) => s.gitView?.root);
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (open) setStarted(true);
  }, [open]);
  if (!started) return null;
  return (
    <div className={`term-panel${git ? " in-git" : ""}`} style={{ height, display: open ? undefined : "none" }}>
      <Resizer />
      <div className="term-head">
        <span>ターミナル</span>
        <span className="term-hint">{!git && `${isMac ? "⇧T" : "Shift+T"} で今のフォルダへ移動 ・ `}{isMac ? "⌃`" : "Ctrl+`"} で閉じる</span>
        <button className="icon-btn" title="閉じる" onClick={toggleTerminal}>×</button>
      </div>
      <XTerm key={gen} cdTo={cdTo} run={run} focusNonce={focusNonce} visible={open} wide={!!git} />
    </div>
  );
}

function Resizer() {
  return (
    <div
      className="term-resizer"
      onMouseDown={(e) => {
        e.preventDefault();
        const startY = e.clientY;
        const startH = useTerminal.getState().height;
        const move = (ev: MouseEvent) => {
          const h = Math.max(120, Math.min(window.innerHeight - 200, startH + startY - ev.clientY));
          useTerminal.setState({ height: h });
        };
        const up = () => {
          window.removeEventListener("mousemove", move);
          window.removeEventListener("mouseup", up);
          localStorage.setItem("folio.termHeight", String(useTerminal.getState().height));
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
      }}
    />
  );
}

function XTerm({ cdTo, run, focusNonce, visible, wide }: { cdTo: string | null; run: string | null; focusNonce: number; visible: boolean; wide: boolean }) {
  const [ready, setReady] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<{ t: Terminal; fit: FitAddon; id: string } | null>(null);
  const height = useTerminal((s) => s.height);

  useEffect(() => {
    let disposed = false;
    const id = `term-${++counter}`;
    const offs: Promise<() => void>[] = [];
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      if (disposed || !host.current) return;
      const t = new Terminal({
        fontFamily: isMac ? "Menlo, 'SF Mono', monospace" : "'Cascadia Mono', Consolas, 'MS Gothic', monospace",
        fontSize: useStore.getState().settings.fontSize - 0.5,
        cursorBlink: true,
        allowProposedApi: true,
        macOptionIsMeta: true,
        scrollback: 5000,
        theme: themeNow(),
      });
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.open(host.current);
      fit.fit();
      term.current = { t, fit, id };
      offs.push(listen<{ id: string; data: string }>("term-data", (e) => e.payload.id === id && t.write(e.payload.data)));
      offs.push(
        listen<string>("term-exit", (e) => {
          if (e.payload !== id) return;
          // Started by ">>": hide the panel and have a new shell ready for next time.
          if (useTerminal.getState().closeOnExit) {
            const wasOpen = useTerminal.getState().open;
            useTerminal.setState((s) => ({ open: false, closeOnExit: false, gen: s.gen + 1 }));
            if (wasOpen) document.querySelector<HTMLElement>(".pane.active .flist-scroll")?.focus();
            return;
          }
          useTerminal.setState({ exited: true });
          t.write("\r\n\x1b[2m[終了しました。閉じて開き直すと新しいシェルになります]\x1b[0m\r\n");
        }),
      );
      // Its shortcut (Ctrl+J, Ctrl+`) closes the panel even while typing in it.
      t.attachCustomKeyEventHandler((ev) => {
        if (ev.type === "keydown" && bindingsOf("terminal-panel").includes(chordOf(ev) ?? "")) {
          ev.preventDefault();
          toggleTerminal();
          return false;
        }
        if (ev.type === "keydown" && bindingsOf("terminal-switch").includes(chordOf(ev) ?? "")) {
          ev.preventDefault();
          switchTerminal();
          return false;
        }
        return true;
      });
      t.onData((d) => {
        // Something was run: what it prints may tell of changes (the Git view reads again then).
        useTerminal.setState({ ran: d.includes("\r") });
        void api.termWrite(id, d).catch(() => {});
      });
      t.onResize(({ cols, rows }) => void api.termResize(id, cols, rows));
      await api.termOpen(id, useTerminal.getState().cdTo ?? terminalCwd(), t.cols, t.rows);
      useTerminal.setState({ cdTo: null });
      setReady(true);
      t.focus();
    })();
    return () => {
      disposed = true;
      offs.forEach((p) => void p.then((f) => f()));
      if (term.current) {
        void api.termClose(term.current.id);
        term.current.t.dispose();
        term.current = null;
      }
    };
  }, []);

  // Fit to the panel when it is shown or resized.
  useEffect(() => {
    if (!visible) return;
    const r = requestAnimationFrame(() => term.current?.fit.fit());
    return () => cancelAnimationFrame(r);
  }, [visible, height, wide]);
  useEffect(() => {
    const onResize = () => visible && term.current?.fit.fit();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [visible]);

  useEffect(() => {
    if (visible) requestAnimationFrame(() => term.current?.t.focus());
  }, [focusNonce, visible]);

  useEffect(() => {
    const cur = term.current;
    if (!run || !cur || !ready) return;
    // Give a new shell a moment to print its prompt.
    const t = setTimeout(() => void api.termWrite(cur.id, `${run}\r`), 250);
    useTerminal.setState({ run: null });
    return () => clearTimeout(t);
  }, [run, ready]);

  useEffect(() => {
    const cur = term.current;
    if (!cdTo || !cur) return;
    void api.termWrite(cur.id, `${cdCommand(cdTo, "internal")}\r`);
    useTerminal.setState({ cdTo: null });
  }, [cdTo]);

  // The look follows the settings while it is open.
  const look = useStore(({ settings: x }) => [x.theme, x.darkPalette, x.lightPalette, x.accent, x.fontSize].join());
  useEffect(() => {
    if (!term.current) return;
    term.current.t.options.theme = themeNow();
    term.current.t.options.fontSize = useStore.getState().settings.fontSize - 0.5;
    if (visible) term.current.fit.fit();
  }, [look]); // eslint-disable-line

  return <div ref={host} className="term-host" onKeyDown={(e) => e.stopPropagation()} />;
}

/** The colours of the theme in use. */
function themeNow() {
  const css = getComputedStyle(document.documentElement);
  const of = (name: string, or: string) => css.getPropertyValue(name).trim() || or;
  return { background: of("--bg", "#16181d"), foreground: of("--text", "#e6e6e6"), cursor: of("--accent", "#f5a03c"), selectionBackground: "rgba(245,160,60,.3)" };
}
