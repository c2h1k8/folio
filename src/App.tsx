import { watchServers } from "./sftp";
import { watchShelves } from "./shelf";
import { DiffView } from "./components/DiffView";
import { GitRepos } from "./components/GitRepos";
import { GitView } from "./components/GitView";
import { watchNews } from "./news";
import { loadHistory } from "./undo";
import { HistoryView, OriginView } from "./components/History";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";
import { ContextMenu, DialogView, DragGhost, Palette, Sidebar, StatusBar, TitleBar, Toasts } from "./components/Chrome";
import { openExternal, watchClipboard } from "./actions";
import { api } from "./api";
import { listenExternalDrops } from "./dnd";
import { Pane } from "./components/Pane";
import { PreviewModal, PreviewPanel } from "./components/Preview";
import { KeySheet } from "./components/KeySheet";
import { ConflictDialog, JobsPanel } from "./components/Jobs";
import { BatchRename } from "./components/BatchRename";
import { SearchView } from "./components/Search";
import { SettingsView } from "./components/Settings";
import { onCapture, onRest } from "./focus";
import { onKeyDown, onMenu } from "./keys";
import { installGestures } from "./gestures";
import { setupMigemo } from "./organize";
import { TerminalPanel } from "./components/TerminalPanel";
import { FolderPicker } from "./components/FolderPicker";
import { ImageBatch } from "./components/ImageBatch";
import { PhotoOrganize, RulesConfirm } from "./components/Organize";
import { startAutoRules } from "./rules";
import { applyAppearance, applyMaterial } from "./settings";
import { HashView } from "./components/HashView";
import { FileAttrs } from "./components/FileAttrs";
import { InUse } from "./components/InUse";
import { ZipLock } from "./components/ZipLock";
import { flushAll, onFolderChanged, paneCount, setWindowShown, useStore, windowShown } from "./store";
import { autoUpdate } from "./updater";

export default function App() {
  const ready = useStore((s) => s.ready);
  const panes = useStore((s) => s.panes);
  const layout = useStore((s) => s.layout);
  const showSidebar = useStore((s) => s.settings.showSidebar);
  const showPreview = useStore((s) => s.settings.showPreview);
  const migemo = useStore((s) => s.settings.migemo);
  const rulesInterval = useStore((s) => s.settings.rulesInterval);
  const terminalOn = useStore((s) => s.settings.terminal);
  const clipOn = useStore((s) => s.settings.launcher.enabled && s.settings.launcher.clipboard);
  const theme = useStore((s) => s.settings.theme);
  const translucent = useStore((s) => s.settings.translucent);
  useEffect(() => {
    if (ready) applyMaterial(useStore.getState().settings);
  }, [ready, theme, translucent]);
  useEffect(() => void api.clipSetEnabled(clipOn), [clipOn]);
  useEffect(() => setupMigemo(), [migemo]);
  useEffect(() => startAutoRules(rulesInterval), [rulesInterval]);

  useEffect(() => {
    void loadHistory();
    void useStore
      .getState()
      .init()
      .then(() => {
        void watchNews();
        autoUpdate();
        void openExternal();
        watchServers();
        if (import.meta.env.DEV) void import("./devDriver").then((d) => d.startDevDriver());
      });
    window.addEventListener("keydown", onCapture, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keydown", onRest);
    installGestures();
    const unlisten = [
      listen<string>("winmgmt-error", (e) => useStore.getState().toast({ kind: "error", text: e.payload })),
      listen<{ id: string }>("fs-change", (e) => onFolderChanged(e.payload.id)),
      listen("main-shown", () => setWindowShown(true)),
      listen<string>("menu", (e) => onMenu(e.payload)),
      listenExternalDrops(),
      watchClipboard(),
      watchShelves(),
      listen("open-paths", () => void openExternal()),
      // Save the session before the window goes away, so the next launch continues from here.
      getCurrentWindow().onCloseRequested(async (e) => {
        await flushAll();
        // Resident: closing the window keeps Folio in the menu bar / tray (quit from there or ⌘Q).
        if (useStore.getState().settings.resident) {
          e.preventDefault();
          setWindowShown(false);
          await api.hideMain();
        }
      }),
    ];
    const timers = [
      // Folders the OS cannot watch (often network shares) are refreshed while visible.
      // (All of these pause while the window is hidden in the menu bar / tray.)
      window.setInterval(() => windowShown() && refreshVisible((t) => t.polled && !t.offline), 4000),
      // Tabs whose folder became unreachable retry on their own and recover when it's back.
      window.setInterval(() => windowShown() && refreshVisible((t) => t.offline), 5000),
      // Newly plugged drives / mounted shares appear in the sidebar.
      window.setInterval(() => windowShown() && void useStore.getState().reloadPlaces(), 5000),
    ];
    const media = matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => {
      applyAppearance(useStore.getState().settings);
      applyMaterial(useStore.getState().settings);
    };
    media.addEventListener("change", onScheme);
    const onHide = () => {
      if (document.hidden) void flushAll();
      else setWindowShown(true);
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("keydown", onCapture, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keydown", onRest);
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
        <div className="main-col">
          <main className={`grid layout-${layout}`}>
            {ready && panes.slice(0, paneCount(layout)).map((p, i) => <Pane key={p.id} pane={p} index={i} />)}
          </main>
          {terminalOn && <TerminalPanel />}
        </div>
        {showPreview && ready && <PreviewPanel />}
      </div>
      <StatusBar />
      <Palette />
      <KeySheet />
      <SearchView />
      <SettingsView />
      <GitView />
        <GitRepos />
      <DialogView />
      <FolderPicker />
      <ImageBatch />
      <PhotoOrganize />
      <RulesConfirm />
      <ContextMenu />
      <BatchRename />
      <HashView />
      <InUse />
      <FileAttrs />
      <ZipLock />
      <HistoryView />
      <DiffView />
      <OriginView />
      <PreviewModal />
      <JobsPanel />
      <ConflictDialog />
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
