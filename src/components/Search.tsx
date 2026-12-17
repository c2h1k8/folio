import { api } from "../api";
import { useStore } from "../store";
import { SearchPanel } from "./SearchPanel";
import * as O from "../organize";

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
          openInPane: (q) => O.openSearchInPane(q),
          save: (q) =>
            useStore.getState().set({
              dialog: {
                title: "検索を保存",
                message: `「${q.query}」をサイドバーに保存します`,
                input: { value: q.query, placeholder: "名前" },
                confirmLabel: "保存",
                onConfirm: (name) => name.trim() && O.saveSearch({ name: name.trim(), query: q.query, kind: q.kind as "all", regex: q.regex, literal: q.literal, nameOnly: q.nameOnly }),
              },
            }),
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
