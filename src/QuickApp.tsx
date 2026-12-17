import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";
import { api } from "./api";
import { SearchPanel } from "./components/SearchPanel";
import { Launcher } from "./components/Launcher";
import { applyAppearance, DEFAULT_SETTINGS, mergeSettings } from "./settings";
import type { Settings } from "./types";

/**
 * The quick search window: pops up over any app with the global shortcut, hides again
 * when it loses focus or Esc is pressed.
 */
export function QuickApp() {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [home, setHome] = useState("");
  const [focusKey, setFocusKey] = useState(0);
  const [mode, setMode] = useState<"launcher" | "files">("launcher");
  const [initial, setInitial] = useState("");

  const reload = async () => {
    const raw = await api.loadJson("settings").catch(() => null);
    const s = mergeSettings(raw ? JSON.parse(raw) : null);
    setSettings(s);
    applyAppearance(s);
  };

  useEffect(() => {
    document.documentElement.classList.add("quick-root");
    void reload();
    void api.homeDir().then(setHome);
    const win = getCurrentWindow();
    const subs = [
      listen("quick-show", () => {
        void reload();
        setMode("launcher");
        setInitial("");
        setFocusKey((k) => k + 1);
      }),
      win.onFocusChanged(({ payload: focused }) => {
        if (!focused) void api.hideQuick();
      }),
    ];
    return () => subs.forEach((p) => void p.then((f) => f()));
  }, []);

  const hide = () => void api.hideQuick();
  if (settings.launcher.enabled && mode === "launcher")
    return (
      <Launcher
        settings={settings}
        focusKey={focusKey}
        hide={hide}
        toFileSearch={(q) => {
          setInitial(q);
          setMode("files");
          setFocusKey((k) => k + 1);
        }}
      />
    );
  return (
    <SearchPanel
      initialQuery={initial}
      quick
      settings={settings}
      folder={home}
      focusKey={focusKey}
      actions={{
        close: hide,
        open: (path) => {
          hide();
          void api.openPath(path);
        },
        reveal: (path) => void api.openInMain([path]),
        openInPane: (q) => {
          const p = new URLSearchParams({ q: q.query, kind: q.kind });
          if (q.regex) p.set("regex", "1");
          if (q.caseSensitive) p.set("case", "1");
          if (q.literal) p.set("literal", "1");
          if (q.nameOnly) p.set("nameonly", "1");
          if (settings.migemo) p.set("migemo", "1");
          void api.openInMain([`folio://search?${p}`]);
        },
      }}
    />
  );
}
