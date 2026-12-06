import { api } from "../api";
import { useStore } from "../store";
import { SearchPanel } from "./SearchPanel";

/** ⌘F inside the main window. */
export function SearchView() {
  const open = useStore((s) => s.searchOpen);
  const settings = useStore((s) => s.settings);
  const folder = useStore((s) => (s.ready ? s.tab().path : ""));
  if (!open) return null;
  const close = () => useStore.getState().set({ searchOpen: false });
  return (
    <div className="overlay" onMouseDown={close}>
      <SearchPanel
        settings={settings}
        folder={folder}
        actions={{
          close,
          open: (path) => {
            close();
            void api.openPath(path).catch((e) => useStore.getState().toast({ kind: "error", text: String(e) }));
          },
          reveal: (path, isDir) => {
            close();
            const s = useStore.getState();
            if (isDir) return void s.navigate(s.activePane, path);
            const parent = path.replace(/[\\/][^\\/]+$/, "") || "/";
            void s.navigate(s.activePane, parent, { focus: path.split(/[\\/]/).pop() });
          },
        }}
      />
    </div>
  );
}
