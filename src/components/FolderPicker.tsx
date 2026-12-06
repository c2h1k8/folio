/** Choose a folder to copy / move to: other panes, favourites, recent folders, or a typed path. */
import { useEffect, useMemo, useRef, useState } from "react";
import { composing } from "../platform";
import { paneCount, useStore } from "../store";

interface Item {
  path: string;
  label: string;
  kind: string;
}

const nameOf = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const real = (p: string) => !p.startsWith("folio://") && !/\.zip([\\/]|$)/i.test(p);

export function FolderPicker() {
  const picker = useStore((s) => s.folderPicker);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setQ("");
    setSel(0);
  }, [picker]);

  const items = useMemo<Item[]>(() => {
    if (!picker) return [];
    const s = useStore.getState();
    const out: Item[] = [];
    const seen = new Set<string>();
    const add = (path: string, kind: string) => {
      if (!real(path) || seen.has(path)) return;
      seen.add(path);
      out.push({ path, label: nameOf(path), kind });
    };
    s.panes.slice(0, paneCount(s.layout)).forEach((p, i) => i !== s.activePane && add(p.tabs[p.active].path, `ペイン ${i + 1}`));
    s.settings.favorites.forEach((f) => add(f.path, "お気に入り"));
    s.panes.forEach((p) => p.tabs.forEach((t) => add(t.path, "タブ")));
    s.panes.forEach((p) => p.tabs.forEach((t) => [...t.history].reverse().forEach((h) => add(h, "最近"))));
    const typed = q.trim();
    const looksLikePath = /^([/~]|[a-z]:[\\/]|\\\\)/i.test(typed);
    const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = looksLikePath ? [] : out.filter((it) => words.every((w) => it.path.toLowerCase().includes(w)));
    if (looksLikePath) return [{ path: typed.replace(/^~(?=$|[\\/])/, s.home), label: "このパスへ", kind: "入力" }];
    return hits.slice(0, 60);
  }, [picker, q]);

  useEffect(() => {
    listRef.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  if (!picker) return null;
  const close = () => useStore.getState().set({ folderPicker: null });
  const choose = (i: number) => {
    const it = items[i];
    if (!it) return;
    close();
    picker.onPick(it.path);
  };
  return (
    <div className="overlay" onMouseDown={close}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <div className="picker-title">{picker.title}</div>
        <input
          autoFocus
          className="palette-input"
          placeholder="フォルダ名で絞り込み、またはパス（/ や ~/ 、C:\）を入力"
          value={q}
          spellCheck={false}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (composing(e)) return;
            if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
              e.preventDefault();
              setSel((x) => Math.min(x + 1, items.length - 1));
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
              e.preventDefault();
              setSel((x) => Math.max(x - 1, 0));
            } else if (e.key === "Enter") choose(sel);
            else if (e.key === "Escape") close();
          }}
        />
        <div className="palette-list" ref={listRef}>
          {items.map((it, i) => (
            <div key={it.path} className={`palette-item${i === sel ? " on" : ""}`} onMouseMove={() => setSel(i)} onClick={() => choose(i)}>
              <span className="palette-title">
                {it.label}
                <span className="palette-sub">{it.path}</span>
              </span>
              <kbd>{it.kind}</kbd>
            </div>
          ))}
          {items.length === 0 && <div className="palette-empty">該当するフォルダはありません。パスを入力することもできます</div>}
        </div>
      </div>
    </div>
  );
}
