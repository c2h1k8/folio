/**
 * The sidebar's folder tree (like Explorer's left side): the home folder, the cloud folders and
 * each volume, opened down to the folder on screen. (Cloud folders are roots of their own: on macOS
 * they are deep inside ~/Library, which would fill the sidebar.) Only folders are shown; their contents are read when opened.
 */
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { composing } from "../platform";
import { dragJustEnded } from "../dnd";
import { samePath, useStore } from "../store";
import type { MenuItemDef } from "../types";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const isInside = (p: string, dir: string) => {
  const d = dir.replace(/[\\/]+$/, "");
  return p.length > d.length && p.toLowerCase().startsWith(d.toLowerCase()) && /[\\/]/.test(p[d.length]);
};
const nameOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

type Kids = { name: string; path: string }[];

export function FolderTree({ activePath, onOpen }: { activePath: string; onOpen: (path: string) => void }) {
  const home = useStore((s) => s.home);
  const places = useStore((s) => s.places);
  const showHidden = useStore((s) => s.settings.showHidden);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [kids, setKids] = useState<Record<string, Kids | null>>({});
  const box = useRef<HTMLDivElement>(null);
  /** Opened to follow the folder on screen (not by hand): closed again when you leave them. */
  const auto = useRef<Set<string>>(new Set());

  const roots: { name: string; path: string }[] = [];
  for (const r of [{ name: nameOf(home) || home, path: home }, ...places.filter((p) => p.kind === "cloud" || p.kind === "volume").map((p) => ({ name: p.name, path: p.path }))])
    if (r.path && !roots.some((x) => samePath(x.path, r.path))) roots.push(r);

  const load = (path: string) => {
    setKids((k) => (path in k ? k : { ...k, [path]: null }));
    void api.listDir(path).then(
      (l) => {
        const list = l.entries
          .filter((e) => e.isDir && (showHidden || !e.hidden))
          .sort((a, b) => collator.compare(a.name, b.name))
          .map((e) => ({ name: e.name, path: e.path }));
        setKids((k) => ({ ...k, [path]: list }));
      },
      () => setKids((k) => ({ ...k, [path]: [] })),
    );
  };

  const toggle = (path: string) => {
    auto.current.delete(path); // opened or closed by hand: left as the user set it
    const next = new Set(open);
    if (next.has(path)) next.delete(path);
    else {
      next.add(path);
      load(path); // read again each time it is opened, so new folders show up
    }
    setOpen(next);
  };

  // Open the tree down to the folder on screen (the deepest root holding it).
  useEffect(() => {
    if (!activePath || activePath.startsWith("folio://")) return;
    const root = roots
      .filter((r) => samePath(r.path, activePath) || isInside(activePath, r.path))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!root) return;
    const chain = [root.path];
    const rest = activePath.slice(root.path.replace(/[\\/]+$/, "").length).split(/[\\/]/).filter(Boolean);
    const sep = activePath.includes("\\") && !activePath.includes("/") ? "\\" : "/";
    let cur = root.path.replace(/[\\/]+$/, "");
    for (const part of rest.slice(0, -1)) {
      cur = `${cur}${sep}${part}`;
      chain.push(cur);
    }
    setOpen((o) => {
      const inChain = (p: string) => chain.some((c) => samePath(c, p));
      // Going back up (←): close what was opened only to follow, below where you are now.
      const stale = [...auto.current].filter((p) => !inChain(p));
      const missing = chain.filter((p) => !o.has(p));
      if (!missing.length && !stale.length) return o;
      missing.forEach(load);
      auto.current = new Set([...[...auto.current].filter(inChain), ...missing]);
      const next = new Set([...o, ...missing]);
      stale.forEach((p) => next.delete(p));
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, home, places.length]);

  // Keep the folder on screen in view.
  useEffect(() => {
    box.current?.querySelector(".side-item.on")?.scrollIntoView({ block: "nearest" });
  }, [activePath, kids]);

  // Hidden folders on / off: read the open ones again.
  useEffect(() => {
    open.forEach(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showHidden]);

  /**
   * Keys while a tree row has the focus (clicked, or reached with the keys): ↑ ↓ move (the folder
   * is shown after a moment, like Explorer), → opens / goes in, ← closes / goes to the parent,
   * Space shows it now, Enter shows it and moves to the file list, Esc / Tab go back to the file
   * list. The keys don't reach the file list while the tree has the focus.
   */
  const showTimer = useRef<number | undefined>(undefined);
  const onKey = (e: React.KeyboardEvent) => {
    if (composing(e.nativeEvent) || e.metaKey || e.ctrlKey || e.altKey) return;
    const rows = [...(box.current?.querySelectorAll<HTMLButtonElement>(".tree-item") ?? [])];
    const i = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const row = rows[i];
    const path = row.dataset.path!;
    const depth = Number(row.dataset.depth);
    const go = (j: number, show = true) => {
      const r = rows[Math.max(0, Math.min(j, rows.length - 1))];
      r.focus();
      r.scrollIntoView({ block: "nearest" });
      if (!show) return;
      clearTimeout(showTimer.current);
      showTimer.current = window.setTimeout(() => onOpen(r.dataset.path!), 250);
    };
    const key = e.key;
    if (key === "ArrowDown" || key === "j") go(i + 1);
    else if (key === "ArrowUp" || key === "k") go(i - 1);
    else if (key === "Home") go(0);
    else if (key === "End") go(rows.length - 1);
    else if (key === "ArrowRight" || key === "l") {
      if (!open.has(path)) toggle(path);
      else if (Number(rows[i + 1]?.dataset.depth) > depth) go(i + 1);
    } else if (key === "ArrowLeft" || key === "h") {
      if (open.has(path) && kids[path]?.length !== 0) toggle(path);
      else {
        let j = i - 1;
        while (j >= 0 && Number(rows[j].dataset.depth) >= depth) j--;
        if (j >= 0) go(j);
      }
    } else if (key === " ") {
      // Show it, staying in the tree.
      clearTimeout(showTimer.current);
      onOpen(path);
    } else if (key === "Enter" || key === "Escape" || key === "Tab") {
      // Enter: show it and go on in the file list. Esc / Tab: back to the file list.
      clearTimeout(showTimer.current);
      if (key === "Enter") onOpen(path);
      row.blur();
      document.querySelector<HTMLElement>(".pane.active .flist-scroll")?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const menu = (e: React.MouseEvent, path: string) => {
    e.preventDefault();
    const s = useStore.getState();
    const items: MenuItemDef[] = [
      { label: "開く", run: () => onOpen(path) },
      { label: "新しいタブで開く", run: () => s.newTab(s.activePane, path) },
      { label: open.has(path) ? "閉じる" : "展開する", run: () => toggle(path) },
    ];
    s.set({ menu: { x: e.clientX, y: e.clientY, items } });
  };

  const node = (n: { name: string; path: string }, depth: number): React.ReactNode => {
    const isOpen = open.has(n.path);
    const list = kids[n.path];
    return (
      <div key={n.path}>
        <button
          className={`side-item tree-item${samePath(n.path, activePath) ? " on" : ""}`}
          style={{ paddingLeft: 4 + depth * 12 }}
          title={n.path}
          data-drop="folder"
          data-path={n.path}
          data-depth={depth}
          // WebKit doesn't focus a clicked button, and its default mousedown handling would take a
          // focus given here away again: skip it, and focus on click too, so the keys work in the
          // tree next (not in the file list).
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.focus();
          }}
          onClick={(e) => {
            e.currentTarget.focus();
            if (!dragJustEnded()) onOpen(n.path);
          }}
          onDoubleClick={() => toggle(n.path)}
          onContextMenu={(e) => menu(e, n.path)}
        >
          <span
            className={`side-chev${isOpen ? "" : " closed"}${isOpen && list && !list.length ? " empty" : ""}`}
            onClick={(e) => {
              e.stopPropagation();
              toggle(n.path);
            }}
          >
            ▸
          </span>
          <span className="side-label">{n.name}</span>
          {isOpen && list === null && <span className="spin" />}
        </button>
        {isOpen && list?.map((c) => node(c, depth + 1))}
      </div>
    );
  };

  return (
    <div ref={box} onKeyDown={onKey}>
      {roots.map((r) => node(r, 0))}
    </div>
  );
}
