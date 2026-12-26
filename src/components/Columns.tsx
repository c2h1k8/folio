/**
 * Column view (like Finder's columns, or ranger): the folder above, this folder, and what is
 * under the cursor (the folder's contents, or a card for a file). h / l and the arrow keys move
 * between levels as in the list, so the keys stay the same.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState } from "react";
import * as A from "../actions";
import { api } from "../api";
import { dragJustEnded, dropAttrs } from "../dnd";
import { ROW_HEIGHT, TAG_COLORS } from "../settings";
import { colorOf } from "../colors";
import { useStore } from "../store";
import type { Entry, Listing, Tab } from "../types";
import { EntryName } from "./Name";
import { formatDate, formatSize, visibleEntries } from "../view";
import { FileIcon, iconUrl, thumbUrl, useThumbSource } from "./Icon";
import { RenameInput, TagDots } from "./FileList";

interface Props {
  paneIdx: number;
  tab: Tab;
  entries: Entry[];
  active: boolean;
  marked: Set<string>;
  onRowClick: (e: React.MouseEvent, i: number, entry: Entry) => void;
  onContext: (e: React.MouseEvent, i: number | null) => void;
  onRowMouseDown: (e: React.MouseEvent, entry: Entry) => void;
}

/** A folder read for a side column (null while reading, "error" when it can't be read). */
function useListing(path: string | null, delay = 0): Listing | null | "error" {
  const [state, setState] = useState<{ path: string; listing: Listing | "error" } | null>(null);
  useEffect(() => {
    if (!path) return;
    let alive = true;
    const t = setTimeout(() => {
      api.listDir(path).then(
        (l) => alive && setState({ path, listing: l }),
        () => alive && setState({ path, listing: "error" }),
      );
    }, delay);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [path, delay]);
  return path && state?.path === path ? state.listing : null;
}

/** Entries of a side column, sorted and filtered (hidden files) like the tab. */
function useSideEntries(tab: Tab, listing: Listing | null | "error"): Entry[] {
  const settings = useStore((s) => s.settings);
  return useMemo(
    () => (listing && listing !== "error" ? visibleEntries({ ...tab, listing, filter: "", expanded: undefined, view: undefined }, settings) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [listing, tab.sort, settings.showHidden, settings.foldersFirst],
  );
}

export function ColumnsView(props: Props) {
  const { tab, entries, paneIdx } = props;
  const parentPath = tab.listing?.parent ?? null;
  const parent = useListing(parentPath);
  const parentEntries = useSideEntries(tab, parent);
  const cur = entries[tab.cursor];
  // The next column follows the cursor; a short wait keeps fast j / k from reading every folder.
  const child = useListing(cur?.isDir ? cur.path : null, 90);
  const childEntries = useSideEntries(tab, child);
  const go = (path: string, focus?: string) => {
    useStore.getState().setActivePane(paneIdx);
    void useStore.getState().navigate(paneIdx, path, focus ? { focus } : undefined);
  };

  return (
    <div className="columns-view">
      <div className="col col-parent">
        {parentPath ? (
          <SideList entries={parentEntries} loading={parent === null} highlight={tab.path} onOpen={(e) => (e.isDir ? go(e.path) : void A.openEntry(e))} />
        ) : (
          <div className="col-empty">いちばん上の階層です</div>
        )}
      </div>
      <MainColumn {...props} />
      <div className="col col-child">
        {!cur ? null : cur.isDir ? (
          child === "error" ? (
            <div className="col-empty">開けません</div>
          ) : (
            <SideList entries={childEntries} loading={child === null} onOpen={(e) => (e.isDir ? go(e.path) : go(cur.path, e.name))} emptyText="空のフォルダ" />
          )
        ) : (
          <FileCard entry={cur} />
        )}
      </div>
    </div>
  );
}

/** The middle column: this folder, with the cursor, marks and renaming. */
function MainColumn({ tab, entries, active, marked, onRowClick, onContext, onRowMouseDown }: Props) {
  const settings = useStore((s) => s.settings);
  const row = ROW_HEIGHT[settings.density];
  const now = Date.now();
  const ref = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({ count: entries.length, getScrollElement: () => ref.current, estimateSize: () => row, overscan: 12 });
  useEffect(() => virt.measure(), [row, virt]);
  useEffect(() => {
    if (entries.length) virt.scrollToIndex(tab.cursor, { align: "auto" });
  }, [tab.cursor, entries.length, virt]);
  return (
    <div ref={ref} className="col col-main" data-drop="folder" data-path={tab.path} onContextMenu={(e) => onContext(e, null)}>
      {entries.length === 0 ? (
        <div className="col-empty">{tab.filter ? `「${tab.filter}」に一致する項目はありません` : "空のフォルダ"}</div>
      ) : (
        <div style={{ height: virt.getTotalSize(), position: "relative" }}>
          {virt.getVirtualItems().map((v) => {
            const e = entries[v.index];
            const isCursor = v.index === tab.cursor;
            const tint = colorOf(e, settings.colorRules, now);
            const cls = ["col-row", isCursor && "cursor", isCursor && active && "focused", marked.has(e.path) && "marked", e.hidden && "hidden", tint && "tinted"].filter(Boolean).join(" ");
            return (
              <div
                key={e.path}
                className={cls}
                style={{ transform: `translateY(${v.start}px)`, height: row, "--tint": tint ? TAG_COLORS[tint] : undefined } as React.CSSProperties}
                {...dropAttrs(e)}
                onMouseDown={(ev) => onRowMouseDown(ev, e)}
                onClick={(ev) => !dragJustEnded() && onRowClick(ev, v.index, e)}
                onDoubleClick={() => void A.openEntry(e)}
                onContextMenu={(ev) => {
                  ev.stopPropagation();
                  onContext(ev, v.index);
                }}
              >
                <FileIcon entry={e} />
                {tab.renaming === e.path ? <RenameInput tabId={tab.id} entry={e} /> : <EntryName name={e.name} isDir={e.isDir} filter={tab.filter} />}
                {settings.showTags && e.tags && e.tags.length > 0 && <TagDots tags={e.tags} />}
                {e.isDir && <span className="col-chev">›</span>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** A read-only column (the folder above, or the one under the cursor). */
function SideList(props: { entries: Entry[]; loading: boolean; highlight?: string; onOpen: (e: Entry) => void; emptyText?: string }) {
  const { entries, highlight } = props;
  const row = ROW_HEIGHT[useStore((s) => s.settings.density)];
  const ref = useRef<HTMLDivElement>(null);
  const virt = useVirtualizer({ count: entries.length, getScrollElement: () => ref.current, estimateSize: () => row, overscan: 8 });
  const at = highlight ? entries.findIndex((e) => e.path === highlight) : -1;
  useEffect(() => {
    if (at >= 0) virt.scrollToIndex(at, { align: "center" });
  }, [at, virt]);
  if (props.loading) return <div className="col-empty"><span className="spin" /></div>;
  if (!entries.length) return <div className="col-empty">{props.emptyText ?? ""}</div>;
  return (
    <div ref={ref} className="col-scroll">
      <div style={{ height: virt.getTotalSize(), position: "relative" }}>
        {virt.getVirtualItems().map((v) => {
          const e = entries[v.index];
          return (
            <div
              key={e.path}
              className={`col-row side${v.index === at ? " on-path" : ""}${e.hidden ? " hidden" : ""}`}
              style={{ transform: `translateY(${v.start}px)`, height: row }}
              {...dropAttrs(e)}
              onClick={() => !dragJustEnded() && props.onOpen(e)}
            >
              <FileIcon entry={e} />
              <EntryName name={e.name} isDir={e.isDir} />
              {e.isDir && <span className="col-chev">›</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const PICTURE = /^(jpe?g|png|webp|gif|bmp|tiff?|heic|heif|mp4|mov|m4v|pdf)$/;

/** The last column for a file: a picture of it when there is one, and what it is. */
function FileCard({ entry }: { entry: Entry }) {
  const thumbs = useStore((s) => s.settings.thumbnails);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [entry.path]);
  const source = useThumbSource(entry, thumbs && PICTURE.test(entry.ext) && !entry.path.startsWith("\\\\"));
  const picture = !failed && !!source;
  return (
    <div className="file-card">
      <div className="file-card-pic">
        <img src={picture && source ? thumbUrl(source, 512) : iconUrl(entry, 128)} className={picture ? "photo" : "icon"} draggable={false} onError={() => setFailed(true)} />
      </div>
      <div className="file-card-name">{entry.name}</div>
      <dl className="file-card-meta">
        <div><dt>種類</dt><dd>{entry.ext ? entry.ext.toUpperCase() : "ファイル"}</dd></div>
        <div><dt>サイズ</dt><dd>{formatSize(entry.size)}</dd></div>
        <div><dt>更新日</dt><dd>{formatDate(entry.modified)}</dd></div>
        {entry.created > 0 && <div><dt>作成日</dt><dd>{formatDate(entry.created)}</dd></div>}
      </dl>
    </div>
  );
}
