import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";
import { ContextMenu, DialogView, DragGhost, Palette, Sidebar, StatusBar, TitleBar, Toasts } from "./components/Chrome";
import { openExternal } from "./actions";
import { api } from "./api";
import { listenExternalDrops } from "./dnd";
import { Pane } from "./components/Pane";
import { PreviewPanel } from "./components/Preview";
import { SearchView } from "./components/Search";
import { SettingsView } from "./components/Settings";
import { onKeyDown, onMenu } from "./keys";
import { applyAppearance } from "./settings";
import { flushAll, paneCount, useStore } from "./store";
import { autoUpdate } from "./updater";

export default function App() {
  const ready = useStore((s) => s.ready);
  const panes = useStore((s) => s.panes);
  const layout = useStore((s) => s.layout);
  const showSidebar = useStore((s) => s.settings.showSidebar);
  const showPreview = useStore((s) => s.settings.showPreview);

  useEffect(() => {
    void useStore
      .getState()
      .init()
      .then(() => {
        autoUpdate();
        void openExternal();
      });
    window.addEventListener("keydown", onKeyDown);
    const unlisten = [
      listen<{ id: string }>("fs-change", (e) => void useStore.getState().refresh(e.payload.id)),
      listen<string>("menu", (e) => onMenu(e.payload)),
      listenExternalDrops(),
      listen("open-paths", () => void openExternal()),
      // Save the session before the window goes away, so the next launch continues from here.
      getCurrentWindow().onCloseRequested(async (e) => {
        await flushAll();
        // Resident: closing the window keeps Folio in the menu bar / tray (quit from there or ⌘Q).
        if (useStore.getState().settings.resident) {
          e.preventDefault();
          await api.hideMain();
        }
      }),
    ];
    const timers = [
      // Folders the OS cannot watch (often network shares) are refreshed while visible.
      window.setInterval(() => refreshVisible((t) => t.polled && !t.offline), 4000),
      // Tabs whose folder became unreachable retry on their own and recover when it's back.
      window.setInterval(() => refreshVisible((t) => t.offline), 5000),
      // Newly plugged drives / mounted shares appear in the sidebar.
      window.setInterval(() => void useStore.getState().reloadPlaces(), 5000),
    ];
    const media = matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => applyAppearance(useStore.getState().settings);
    media.addEventListener("change", onScheme);
    const onHide = () => void flushAll();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unlisten.forEach((p) => void p.then((f) => f()));
      timers.forEach(clearInterval);
      media.removeEventListener("change", onScheme);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, []);

  return (
    <div className="app">
      <TitleBar />
      <div className="body">
        {showSidebar && <Sidebar />}
        <main className={`grid layout-${layout}`}>
          {ready && panes.slice(0, paneCount(layout)).map((p, i) => <Pane key={p.id} pane={p} index={i} />)}
        </main>
        {showPreview && ready && <PreviewPanel />}
      </div>
      <StatusBar />
      <Palette />
      <SearchView />
      <SettingsView />
      <DialogView />
      <ContextMenu />
      <Toasts />
      <DragGhost />
    </div>
  );
}

function refreshVisible(pred: (t: import("./types").Tab) => boolean) {
  const s = useStore.getState();
  s.panes.slice(0, paneCount(s.layout)).forEach((p) => {
    const t = p.tabs[p.active];
    if (pred(t) && !t.renaming) void s.refresh(t.id);
  });
}
