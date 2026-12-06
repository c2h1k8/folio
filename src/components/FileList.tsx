import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import * as A from "../actions";
import { isMac, mod } from "../platform";
import { ROW_HEIGHT } from "../settings";
import { useStore } from "../store";
import type { Entry, MenuItemDef, SortKey, Tab } from "../types";
import { formatDate, formatSize, visibleEntries } from "../view";
import { FileIcon } from "./Icon";

export const DRAG_MIME = "application/x-folio-paths";

/** Right-click menu for files (also used for empty space when `entry` is undefined). */
export function fileMenu(entry: Entry | undefined): (MenuItemDef | null)[] {
  const s = useStore.getState();
  const sel = A.selection();
  const many = sel.length > 1;
  return [
    ...(entry
      ? [
          { label: "開く", keys: "enter", run: () => void A.openEntry() },
          ...(entry.isDir ? [{ label: "新しいタブで開く", keys: "t", run: A.openInNewTab }] : []),
          { label: "反対側のペインで開く", keys: "o", run: A.openInOtherPane },
          { label: isMac ? "クイックルック" : "プレビュー", run: A.quickLook },
          null,
        ]
      : []),
    { label: isMac ? "Finder で表示" : "エクスプローラで表示", run: () => void A.reveal() },
    { label: "ターミナルで開く", run: () => void A.openTerminal() },
    null,
    ...(entry
      ? [
          { label: "コピー", keys: "mod+c", run: () => A.copy("copy") },
          { label: "切り取り", keys: "mod+x", run: () => A.copy("cut") },
        ]
      : []),
    { label: "貼り付け", keys: "mod+v", disabled: !s.clipboard, run: () => void A.paste() },
    ...(entry
      ? [
          { label: "複製", keys: "mod+d", run: () => void A.duplicate() },
          { label: "パスをコピー", run: () => void A.copyPath() },
          { label: "名前を変更", keys: "f2", disabled: many, run: A.startRename },
        ]
      : []),
    null,
    { label: "新規フォルダ", keys: "mod+shift+n", run: () => void A.newFolder() },
    { label: "新規ファイル", keys: "mod+alt+n", run: () => void A.newFile() },
    { label: entry?.isDir ? "お気に入りに追加" : "このフォルダをお気に入りに追加", run: () => A.addFavorite() },
    ...(entry
      ? [null, { label: many ? `${sel.length} 項目をゴミ箱に入れる` : "ゴミ箱に入れる", keys: "mod+backspace", danger: true, run: () => void A.trash() }]
      : []),
  ];
}

export function FileList({ paneIdx, tab, active }: { paneIdx: number; tab: Tab; active: boolean }) {
  const settings = useStore((s) => s.settings);
  const clipboard = useStore((s) => s.clipboard);
  const entries = visibleEntries(tab, settings);
  const row = ROW_HEIGHT[settings.density];
  const scrollRef = useRef<HTMLDivElement>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const virt = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => row,
    overscan: 16,
  });

  useEffect(() => virt.measure(), [row, virt]);
  useEffect(() => {
    if (entries.length) virt.scrollToIndex(tab.cursor, { align: "auto" });
  }, [tab.cursor, entries.length, virt]);

  const marked = new Set(tab.marked);
  const cut = clipboard?.mode === "cut" ? new Set(clipboard.paths) : null;
  const focus = () => useStore.getState().setActivePane(paneIdx);

  const onRowClick = (e: React.MouseEvent, i: number, entry: Entry) => {
    focus();
    if (mod(e)) {
      useStore.getState().patchTab(tab.id, (t) => ({
        cursor: i,
        anchor: i,
        marked: t.marked.includes(entry.path) ? t.marked.filter((p) => p !== entry.path) : [...t.marked, entry.path],
      }));
    } else if (e.shiftKey) {
      A.setCursor(i, true);
    } else {
      useStore.getState().patchTab(tab.id, { cursor: i, anchor: i, marked: [] });
    }
  };

  const onContext = (e: React.MouseEvent, i: number | null) => {
    e.preventDefault();
    focus();
    const st = useStore.getState();
    if (i !== null && !marked.has(entries[i].path)) st.patchTab(tab.id, { cursor: i, anchor: i, marked: [] });
    if (i === null) st.patchTab(tab.id, { marked: [] });
    st.set({ menu: { x: e.clientX, y: e.clientY, items: fileMenu(i === null ? undefined : entries[i]) } });
  };

  const onDragStart = (e: React.DragEvent, entry: Entry) => {
    const paths = marked.has(entry.path) ? tab.marked : [entry.path];
    e.dataTransfer.setData(DRAG_MIME, JSON.stringify(paths));
    e.dataTransfer.effectAllowed = "copyMove";
  };

  const acceptDrop = (e: React.DragEvent, dest: string) => {
    if (!e.dataTransfer.types.includes(DRAG_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = e.altKey ? "copy" : "move";
    setDropTarget(dest);
  };

  const onDrop = (e: React.DragEvent, dest: string) => {
    setDropTarget(null);
    const raw = e.dataTransfer.getData(DRAG_MIME);
    if (!raw) return;
    e.preventDefault();
    e.stopPropagation();
    const paths = (JSON.parse(raw) as string[]).filter((p) => p !== dest);
    // Option/Alt copies, a plain drop moves (like Finder within a volume).
    void A.dropInto(paths, dest, !e.altKey);
  };

  return (
    <div className={`flist${tab.offline ? " stale" : ""}`} onMouseDown={focus}>
      <ColumnHeader tab={tab} />
      <div
        ref={scrollRef}
        className={`flist-scroll${dropTarget === tab.path ? " drop" : ""}`}
        onContextMenu={(e) => onContext(e, null)}
        onDragOver={(e) => acceptDrop(e, tab.path)}
        onDragLeave={() => setDropTarget(null)}
        onDrop={(e) => onDrop(e, tab.path)}
      >
        {!tab.listing ? (
          tab.loading ? <div className="flist-empty"><span className="spin" /> 読み込み中…</div> : null
        ) : entries.length === 0 ? (
          <div className="flist-empty">{tab.filter ? `「${tab.filter}」に一致する項目はありません` : "空のフォルダ"}</div>
        ) : (
          <div style={{ height: virt.getTotalSize(), position: "relative" }}>
            {virt.getVirtualItems().map((v) => {
              const entry = entries[v.index];
              const isCursor = v.index === tab.cursor;
              const cls = [
                "row",
                isCursor && "cursor",
                isCursor && active && "focused",
                marked.has(entry.path) && "marked",
                entry.hidden && "hidden",
                cut?.has(entry.path) && "cut",
                dropTarget === entry.path && "drop",
              ]
                .filter(Boolean)
                .join(" ");
              return (
                <div
                  key={entry.path}
                  className={cls}
                  style={{ transform: `translateY(${v.start}px)`, height: row }}
                  draggable={tab.renaming !== entry.path}
                  onDragStart={(e) => onDragStart(e, entry)}
                  onDragOver={entry.isDir ? (e) => { e.stopPropagation(); acceptDrop(e, entry.path); } : undefined}
                  onDrop={entry.isDir ? (e) => onDrop(e, entry.path) : undefined}
                  onClick={(e) => onRowClick(e, v.index, entry)}
                  onDoubleClick={() => void A.openEntry(entry)}
                  onContextMenu={(e) => { e.stopPropagation(); onContext(e, v.index); }}
                >
                  <span className="c-name">
                    <FileIcon entry={entry} />
                    {tab.renaming === entry.path ? (
                      <RenameInput tabId={tab.id} entry={entry} />
                    ) : (
                      <span className="name">{entry.name}</span>
                    )}
                  </span>
                  <span className="c-mod">{formatDate(entry.modified, settings.dateFormat)}</span>
                  <span className="c-size">{entry.isDir ? "—" : formatSize(entry.size)}</span>
                  <span className="c-ext">{entry.isDir ? "フォルダ" : entry.ext.toUpperCase() || "—"}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function ColumnHeader({ tab }: { tab: Tab }) {
  const col = (key: SortKey, label: string, cls: string) => (
    <button
      className={`${cls}${tab.sort.key === key ? " sorted" : ""}`}
      onClick={() => useStore.getState().patchTab(tab.id, { sort: { key, asc: tab.sort.key === key ? !tab.sort.asc : true } })}
    >
      {label}
      {tab.sort.key === key && <span className="arrow">{tab.sort.asc ? "↑" : "↓"}</span>}
    </button>
  );
  return (
    <div className="flist-head">
      {col("name", "名前", "c-name")}
      {col("modified", "更新日", "c-mod")}
      {col("size", "サイズ", "c-size")}
      {col("ext", "種類", "c-ext")}
    </div>
  );
}

function RenameInput({ tabId, entry }: { tabId: string; entry: Entry }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current!;
    el.focus();
    // Select the name without the extension, like Finder and Explorer.
    const dot = entry.isDir ? -1 : entry.name.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
  }, [entry]);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    if (commit) void A.commitRename(tabId, entry.path, ref.current!.value.trim());
    else useStore.getState().patchTab(tabId, { renaming: null });
  };
  return (
    <input
      ref={ref}
      className="rename"
      defaultValue={entry.name}
      spellCheck={false}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") finish(true);
        if (e.key === "Escape") finish(false);
      }}
      onBlur={() => finish(true)}
    />
  );
}
