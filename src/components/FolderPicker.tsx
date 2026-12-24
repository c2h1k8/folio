/**
 * Choose a folder to copy / move to. Starts with the likely ones (other panes, favourites, often
 * used, open tabs); typing finds any folder, or completes a path. Tab goes into the selected
 * folder, as in the quick search. The full path of the choice is always shown at the bottom.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errText, type SearchHit } from "../api";
import { frecent } from "../frecency";
import { composing, isMac, pageStep, sideways, stepIn } from "../platform";
import { isSftp } from "../sftp";
import { paneCount, useStore } from "../store";
import type { Crumb, Entry } from "../types";
import { recordCreated } from "../undo";
import { iconUrl } from "./Icon";

interface Item {
  path: string;
  label: string;
  group: string;
  /** Doesn't exist yet: made in this folder when chosen. */
  createIn?: string;
  /** The folder being looked at itself: nothing to go into. */
  here?: boolean;
}

interface Folder {
  path: string;
  crumbs: Crumb[];
  /** Its subfolders; null while reading. */
  dirs: Entry[] | null;
  error?: string;
}

const nameOf = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const real = (p: string) => !p.startsWith("folio://") && !/\.zip([\\/]|$)/i.test(p);
const join = (dir: string, name: string) => (/[\\/]$/.test(dir) ? dir + name : dir + (dir.includes("\\") ? "\\" : "/") + name);
const trimEnd = (p: string) => (p.length > 3 ? p.replace(/[\\/]+$/, "") : p);
const folderIcon = iconUrlOf();
function iconUrlOf() {
  let url: string | undefined;
  return () => (url ??= iconUrl({ name: "", path: "", isDir: true, isSymlink: false, hidden: false, size: 0, modified: 0, created: 0, ext: "" }));
}

/** A path on one line: what doesn't fit is cut from the middle, so both ends can be read. */
function PathLine({ path }: { path: string }) {
  const m = path.match(/^(.*?)((?:[\\/][^\\/]+){1,2}[\\/]?)$/);
  return <span className="picker-path" title={path}>{m?.[1] ? <><span>{m[1]}</span><span>{m[2]}</span></> : <span>{path}</span>}</span>;
}

/** Reads a folder's subfolders (null: no folder wanted). */
function useFolder(path: string | null, delay: number): Folder | null {
  const showHidden = useStore((s) => s.settings.showHidden);
  const [folder, setFolder] = useState<Folder | null>(null);
  useEffect(() => {
    if (!path) return setFolder(null);
    let alive = true;
    const t = setTimeout(() => {
      api.listDir(path).then(
        (l) =>
          alive &&
          setFolder({
            path,
            crumbs: l.crumbs,
            dirs: l.entries.filter((e) => e.isDir && (showHidden || !e.hidden)).sort((a, b) => a.name.localeCompare(b.name, "ja", { numeric: true })),
          }),
        (e) => alive && setFolder({ path, crumbs: [], dirs: [], error: errText(e) }),
      );
    }, delay);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [path, delay, showHidden]);
  return folder?.path === path ? folder : path ? { path, crumbs: [], dirs: null } : null;
}

export function FolderPicker() {
  const picker = useStore((s) => s.folderPicker);
  return picker ? <Picker key={picker.names.join("\n")} picker={picker} /> : null;
}

function Picker({ picker }: { picker: NonNullable<ReturnType<typeof useStore.getState>["folderPicker"]> }) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  /** Folders gone into, to go back from. */
  const [stack, setStack] = useState<{ path: string; back: { q: string; sel: number } }[]>([]);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const home = useStore((s) => s.home);
  const migemo = useStore((s) => s.settings.migemo);
  const verb = picker.move ? "移動" : "コピー";
  const inside = stack[stack.length - 1]?.path ?? null;
  const typed = q.trim();

  // A typed path: the folder it is in, and the start of a name in there.
  const typedPath = useMemo(() => {
    if (!/^([/~]|[a-z]:[\\/]|\\\\|sftp:\/\/)/i.test(typed)) return null;
    const full = typed.replace(/^~(?=$|[\\/])/, home);
    if (full === home) return { dir: home, rest: "" };
    const at = Math.max(full.lastIndexOf("/"), full.lastIndexOf("\\")) + 1;
    return { dir: full.slice(0, at), rest: full.slice(at) };
  }, [typed, home]);
  const looking = typedPath ? (typedPath.dir.length > 3 ? trimEnd(typedPath.dir) : typedPath.dir) : inside;
  const folder = useFolder(looking, typedPath ? 150 : 0);

  // The likely folders, gathered once.
  const likely = useMemo<Item[]>(() => {
    const s = useStore.getState();
    const out: Item[] = [];
    const seen = new Set<string>([s.tab().path]);
    const add = (path: string, group: string, label = nameOf(path)) => {
      if (!real(path) || seen.has(path)) return;
      seen.add(path);
      out.push({ path, label, group });
    };
    s.panes.slice(0, paneCount(s.layout)).forEach((p, i) => i !== s.activePane && add(p.tabs[p.active].path, "ほかのペイン"));
    s.settings.favorites.forEach((f) => add(f.path, "お気に入り", f.name));
    frecent().slice(0, 200).forEach((f, i) => add(f.path, i < 12 ? "よく使うフォルダ" : "開いたことのあるフォルダ"));
    s.panes.forEach((p) => p.tabs.forEach((t) => add(t.path, "開いているタブ")));
    return out;
  }, []);

  // Any other folder, from the search index.
  useEffect(() => {
    setHits([]);
    if (typedPath || typed.length < 2) return;
    let alive = true;
    const t = setTimeout(() => void api.searchQuery(typed, "dir", inside, 40, false, false, migemo).then((r) => alive && setHits(r.hits), () => {}), 120);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [typed, typedPath, inside, migemo]);

  const items = useMemo<Item[]>(() => {
    const words = typed.toLowerCase().normalize("NFC").split(/\s+/).filter(Boolean);
    const has = (text: string) => words.every((w) => text.normalize("NFC").toLowerCase().includes(w));
    const found = (known: Item[]) => {
      const seen = new Set(known.map((k) => k.path));
      return hits.filter((h) => !seen.has(h.path)).map((h) => ({ path: h.path, label: h.name, group: inside ? "さらに下の階層" : "見つかったフォルダ" }));
    };
    if (!looking) {
      const known = likely.filter((it) => (words.length ? has(`${it.label} ${it.path}`) : it.group !== "開いたことのあるフォルダ"));
      return [...known, ...found(known)].slice(0, 100);
    }
    const name = typedPath ? typedPath.rest : typed;
    const low = name.normalize("NFC").toLowerCase();
    const dirs = (folder?.dirs ?? []).filter((e) => (typedPath ? e.name.normalize("NFC").toLowerCase().startsWith(low) : has(e.name)));
    // An exactly typed name comes first.
    if (low) dirs.sort((a, b) => Number(b.name.normalize("NFC").toLowerCase() === low) - Number(a.name.normalize("NFC").toLowerCase() === low));
    const out: Item[] = [];
    if (!name && folder?.dirs && !folder.error) out.push({ path: looking, label: `このフォルダに${verb}`, group: "", here: true });
    out.push(...dirs.map((e) => ({ path: e.path, label: e.name, group: "サブフォルダ" })));
    if (!typedPath) out.push(...found(out));
    const exact = folder?.dirs?.some((e) => e.name.normalize("NFC").toLowerCase() === low);
    if (name && folder?.dirs && !folder.error && !exact && !/[\\/:*?"<>|]/.test(name)) out.push({ path: join(looking, name), label: `「${name}」を新しく作って${verb}`, group: "新しいフォルダ", createIn: looking });
    return out;
  }, [typed, typedPath, looking, folder, hits, likely, inside, verb]);

  const cur = items[Math.min(sel, items.length - 1)] as Item | undefined;
  useEffect(() => {
    listRef.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }, [sel, items]);

  const from = useStore.getState().tab().path;
  const blocked = cur && picker.move && !cur.createIn && cur.path === from ? "もとのフォルダと同じ場所です" : null;

  const close = () => useStore.getState().set({ folderPicker: null });
  const choose = async (it = cur) => {
    if (!it || busy || (it === cur && blocked)) return;
    let path = it.path;
    if (it.createIn) {
      setBusy(true);
      try {
        const name = nameOf(it.path);
        path = isSftp(it.createIn) ? await api.sftpCreate(it.createIn, name, true) : await api.createDir(it.createIn, name);
        if (!isSftp(path)) recordCreated("新規フォルダ", [path]);
      } catch (e) {
        setBusy(false);
        return useStore.getState().toast({ kind: "error", text: `フォルダを作れません: ${errText(e)}` });
      }
    }
    close();
    picker.onPick(path);
  };
  const enter = (path: string) => {
    setStack((x) => [...x, { path, back: { q, sel } }]);
    setQ("");
    setSel(0);
    input.current?.focus();
  };
  const back = () => {
    const last = stack[stack.length - 1];
    if (!last) return;
    setQ(last.back.q);
    setSel(last.back.sel);
    setStack((x) => x.slice(0, -1));
  };

  const empty = looking && !folder?.dirs ? "読み込み中…" : folder?.error ? `開けません: ${folder.error}` : "該当するフォルダはありません。C:\\ や \\\\サーバー などのパスも入力できます";
  return (
    <div className="overlay" onMouseDown={close}>
      <div className="palette picker" onMouseDown={(e) => e.stopPropagation()}>
        <div className="picker-head">
          <b>{verb}先を選ぶ</b>
          <span className="picker-what" title={picker.names.join("\n")}>{picker.names[0]}{picker.names.length > 1 && ` ほか ${picker.names.length - 1} 項目`}</span>
        </div>
        <input
          ref={input}
          autoFocus
          className="palette-input"
          placeholder={inside ? "この中のフォルダを絞り込み、または新しいフォルダ名" : "フォルダ名で検索、またはパスを入力"}
          value={q}
          spellCheck={false}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (composing(e)) return;
            const page = pageStep(e, listRef.current);
            const side = sideways(e, input.current);
            if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
              e.preventDefault();
              setSel(Math.min(sel + 1, items.length - 1));
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
              e.preventDefault();
              setSel(Math.max(sel - 1, 0));
            } else if (page) {
              e.preventDefault();
              setSel(stepIn(items.length, page));
            } else if (e.key === "Tab" || side === "in") {
              e.preventDefault();
              if (e.shiftKey) {
                const up = folder?.crumbs[folder.crumbs.length - 2];
                if (up) enter(up.path);
              } else if (cur && !cur.here && !cur.createIn) enter(cur.path);
            } else if ((side === "out" || (e.key === "Backspace" && !q)) && stack.length) {
              e.preventDefault();
              if (!e.repeat) back();
            } else if (e.key === "Enter") {
              e.preventDefault();
              void choose();
            } else if (e.key === "Escape") close();
          }}
        />
        {inside && !typedPath && (
          <div className="picker-crumbs">
            {(folder?.crumbs.length ? folder.crumbs : [{ name: inside, path: inside }]).map((c, i, all) => (
              <span key={c.path}>
                {i > 0 && "›"}
                <button className={i === all.length - 1 ? "here" : ""} onClick={() => i < all.length - 1 && enter(c.path)}>{c.name}</button>
              </span>
            ))}
          </div>
        )}
        <div className="palette-list" ref={listRef}>
          {items.map((it, i) => (
            <div key={`${it.group}:${it.path}`}>
              {it.group && it.group !== items[i - 1]?.group && <div className="palette-group">{it.group}</div>}
              <div
                className={`picker-row${it === cur ? " on" : ""}`}
                onMouseDown={(e) => e.preventDefault() /* the box keeps the keyboard */}
                onClick={() => setSel(i)}
                onDoubleClick={() => void choose(it)}
              >
                {it.createIn ? <span className="picker-plus">＋</span> : <img src={folderIcon()} alt="" draggable={false} />}
                <span className="picker-text">
                  <span className="picker-name">{it.label}</span>
                  {it.group !== "サブフォルダ" && !it.here && !it.createIn && <PathLine path={it.path} />}
                </span>
                {!it.here && !it.createIn && (
                  <button className="picker-in" title="中のフォルダを見る（→ / Tab）" onDoubleClick={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); enter(it.path); }}>›</button>
                )}
              </div>
            </div>
          ))}
          {items.length === 0 && <div className="palette-empty">{empty}</div>}
        </div>
        <div className="picker-dest">
          <div className="picker-to">
            <small>{verb}先{cur?.createIn && "（新しく作るフォルダ）"}</small>
            <span className={blocked ? "bad" : ""}>{cur ? cur.path : "—"}{blocked && `（${blocked}）`}</span>
          </div>
          <button className="btn ghost" onClick={close}>キャンセル</button>
          <button className="btn primary" disabled={!cur || busy || !!blocked} onClick={() => void choose()}>ここに{verb} <kbd>Enter</kbd></button>
        </div>
        <div className="palette-foot">
          <kbd>↑↓</kbd>選ぶ　<kbd>PgUp PgDn</kbd>1ページ　<kbd>→</kbd><kbd>Tab</kbd>中へ　{looking && <><kbd>{isMac ? "⇧Tab" : "Shift+Tab"}</kbd>上の階層へ　</>}{stack.length > 0 && <><kbd>←</kbd><kbd>Backspace</kbd>戻る　</>}<kbd>Esc</kbd>やめる
        </div>
      </div>
    </div>
  );
}
