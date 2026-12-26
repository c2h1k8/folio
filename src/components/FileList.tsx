import { openGit, openPatch } from "./GitView";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as A from "../actions";
import * as O from "../organize";
import { beginDrag, dragJustEnded, dropAttrs } from "../dnd";
import { api } from "../api";
import { composing, isMac, isWindows, mod } from "../platform";
import { headsOf } from "../dateHeads";
import { gridRows, type Head, HEAD_H } from "../dateLabels";
import { ROW_HEIGHT, TAG_COLORS } from "../settings";
import { useStore } from "../store";
import { isSftp } from "../sftp";
import type { CompareInside, ColumnKey, Entry, MenuItemDef, Settings, SortKey, Tab } from "../types";
import { depthOf, formatDate, formatSize, visibleEntries } from "../view";
import * as D from "../disktools";
import { collect, collectTo, removeSelected, shelfName } from "../shelf";
import { fits, runUserCommand } from "../usercmd";
import { needsFiles } from "../placeholders";
import { userCommandId } from "../commands";
import { FileIcon, iconUrl, thumbUrl, useThumbSource } from "./Icon";
import { ColumnsView } from "./Columns";
import { EntryName } from "./Name";
import { suggested } from "../suggest";
import { colorOf } from "../colors";
import { formatDuration, hasFact, isMediaKey, MEDIA_KEYS, mediaOf, type MediaKey } from "../media";
import { loadMedia } from "../mediaLoad";
import { compareFiles } from "../compareFiles";

/** Paths Explorer's own menu can be shown for (real files, not views or zip contents). */
function shellMenuPaths(entry: Entry | undefined): string[] | null {
  if (!isWindows) return null;
  const here = useStore.getState().tab().path;
  const paths = entry ? A.selection() : [here];
  return paths.length && paths.every((p) => !p.startsWith("folio://") && !/\.zip[\\/]/i.test(p)) ? paths : null;
}

/** At the mouse, or (from the keyboard) next to the item under the cursor. */
function showShellMenu(paths: string[], keyboard = false) {
  const p = keyboard ? cursorSpot() : null;
  const at: [number, number] | null = p && [Math.round(p.x * devicePixelRatio), Math.round(p.y * devicePixelRatio)];
  void api.showShellMenu(paths, true, at).catch((err) => useStore.getState().toast({ kind: "error", text: String(err) }));
}

/** Explorer's own menu straight from the keyboard. */
export function openShellMenu() {
  const paths = shellMenuPaths(A.current().entry);
  if (paths) return showShellMenu(paths, true);
  useStore.getState().toast({ kind: "info", text: "ここでは標準メニューを使えません" });
}

/** Where a menu opened from the keyboard goes. */
function cursorSpot() {
  const pane = document.querySelector(".pane.active");
  const row = pane?.querySelector(".row.cursor, .col-row.cursor, .cell.cursor");
  const box = (row ?? pane?.querySelector(".flist"))?.getBoundingClientRect();
  if (!box) return null;
  return { x: box.left + Math.min(row ? 40 : 12, box.width / 2), y: row ? Math.min(box.bottom, window.innerHeight) : box.top + 12 };
}

/** Right-click menu for files (also used for empty space when `entry` is undefined). */
export function fileMenu(entry: Entry | undefined, keyboard = false): (MenuItemDef | null)[] {
  const s = useStore.getState();
  const sel = A.selection();
  const many = sel.length > 1;
  const here = s.tab().path;
  const shellPaths = shellMenuPaths(entry);
  const onShelf = !!shelfName(here);
  const own = s.settings.userCommands.filter((c) => c.name.trim() && c.command.trim() && (needsFiles(c.command) || c.exts.trim() ? !!entry && fits(c, sel) : true));
  return [
    ...(D.isTrash(here) && entry ? [{ label: many ? `${sel.length} 項目を元の場所に戻す` : "元の場所に戻す", cmd: "trash-restore", run: () => void D.restoreFromTrash() }, null] : []),
    ...(D.isDupes(here) ? [{ label: "複製をマーク（各グループの最も古いものを残す）", run: D.markDuplicateCopies }, null] : []),
    ...(entry
      ? [
          { label: "開く", cmd: "open", run: () => void A.openEntry() },
          ...(here.startsWith("folio://") && !D.isTrash(here) ? [{ label: "ファイルの場所を開く", cmd: "parent", run: () => A.openLocation() }] : []),
          ...(entry.isDir ? [{ label: "新しいタブで開く", cmd: "opentab", run: A.openInNewTab }] : []),
          { label: "反対側のペインで開く", cmd: "other", run: A.openInOtherPane },
          { label: isMac ? "クイックルック" : "プレビュー", cmd: "quicklook", run: A.quickLook },
          ...(isMac ? [{ label: "プレビュー（Folio）", run: A.togglePreviewModal }] : []),
          null,
        ]
      : []),
    { label: isMac ? "Finder で表示" : "エクスプローラで表示", cmd: "reveal", run: () => void A.reveal() },
    { label: "ターミナルで開く", cmd: "terminal", run: () => void A.openTerminal() },
    null,
    ...(entry
      ? [
          { label: "コピー", cmd: "copy", run: () => A.copy("copy") },
          { label: "切り取り", cmd: "cut", run: () => A.copy("cut") },
        ]
      : []),
    { label: "貼り付け", cmd: "paste", disabled: !A.canPaste(s), run: () => void A.paste() },
    ...(entry
      ? [
          { label: "複製", cmd: "duplicate", run: () => void A.duplicate() },
          { label: "パスをコピー", cmd: "copypath", run: () => void A.copyPath() },
          { label: "名前を変更", cmd: "rename", disabled: many, run: A.startRename },
          { label: "一括リネーム…", cmd: "batch-rename", run: A.openBatchRename },
        ]
      : []),
    null,
    ...(entry && s.settings.showTags
      ? [null, ...s.settings.tagDefs.map((t, i) => ({
          label: `${entry.tags?.some((x) => x.name === t.name) ? "✓ " : ""}${t.name}`,
          color: TAG_COLORS[t.color],
          cmd: `tag-${i + 1}`,
          run: () => void O.toggleTag(t),
        }))]
      : []),
    null,
    ...(entry && A.isArchiveFile(entry) ? [{ label: "ここに展開", cmd: "zip-extract", run: () => void A.zipExtractHere() }] : []),
    ...(entry && !entry.isDir && /^(jpe?g|png|webp|gif|bmp|tiff?|heic|heif)$/.test(entry.ext) ? [{ label: "画像を変換・縮小…", cmd: "image-batch", run: () => A.imageBatch() }, { label: "写真を撮影日で整理…", cmd: "photo-organize", run: A.photoOrganize }] : []),
    ...(entry && !entry.isDir && entry.ext === "pdf" ? [{ label: "PDF を結合（マークした順）…", cmd: "pdf-merge", run: () => A.pdfMerge() }] : []),
    ...(entry && !entry.isDir && sel.length === 2 ? [{ label: "2 つの中身を比べる", cmd: "file-diff", run: () => void compareFiles() }] : []),
    ...(own.length ? [...own.map((c) => ({ label: c.name, cmd: userCommandId(c), run: () => runUserCommand(c) })), null] : []),
    ...(entry && !D.isTrash(here)
      ? [
          ...(onShelf ? [{ label: "置き場から外す（ファイルは消えません）", cmd: "shelf-remove", run: removeSelected }] : [{ label: "置き場に入れる", cmd: "shelf-add", run: collect }]),
          { label: "置き場を選んで入れる…", cmd: "shelf-add-to", run: () => setTimeout(() => collectTo()) },
        ]
      : []),
    ...(entry ? [{ label: "zip に圧縮", cmd: "zip-create", run: () => void A.zipCreate() }, { label: "パスワード付き zip に圧縮…", cmd: "zip-lock", run: A.zipCreateLocked }] : []),
    ...(entry ? [{ label: "フォルダを選んでコピー…", cmd: "copy-to", run: () => A.transferTo(false) }, { label: "フォルダを選んで移動…", cmd: "move-to", run: () => A.transferTo(true) }] : []),
    ...(entry && !many && ["patch", "diff"].includes(entry.ext) ? [{ label: "Git のパッチとして適用…", cmd: "git-patch", run: () => void openPatch() }] : []),
    ...(entry && !many && s.tab().git ? [{ label: "Git の履歴（昔の版を見る・取り出す）", cmd: "git-file", run: () => void openGit("file") }, { label: "行ごとの作者（Git）", cmd: "git-blame", disabled: entry.isDir, run: () => void openGit("blame") }] : []),
    ...(entry && !many && !D.isTrash(here) ? [{ label: "来歴（どこから来たか）", cmd: "origin", run: A.showOrigin }] : []),
    ...(entry && !D.isTrash(here) ? [{ label: "日時・属性を変更…", cmd: "attrs", run: A.showAttrs }, { label: "使っているアプリを調べる", cmd: "in-use", run: A.showInUse }] : []),
    { label: "フォルダのサイズを計算", cmd: "dir-size", run: () => void A.computeDirSizes() },
    { label: "容量の内訳", cmd: "usage", run: () => void D.showUsage() },
    ...(A.canFlat(here) ? [{ label: A.flatRoot(here) ? "元のフォルダの表示に戻す" : "サブフォルダの中も 1 つの一覧で表示", cmd: "view-flat", run: A.toggleFlat }] : []),
    { label: "重複ファイルを探す", cmd: "dupes", run: D.findDuplicates },
    null,
    { label: "新規フォルダ", cmd: "mkdir", run: () => void A.newFolder() },
    { label: "新規ファイル", cmd: "mkfile", run: () => void A.newFile() },
    { label: entry?.isDir ? "お気に入りに追加" : "このフォルダをお気に入りに追加", cmd: "favorite", run: () => A.addFavorite() },
    ...(entry
      ? [null, D.isTrash(here)
          ? { label: many ? `${sel.length} 項目を完全に削除` : "完全に削除", cmd: "trash", danger: true, run: () => void A.trash() }
          : { label: many ? `${sel.length} 項目をゴミ箱に入れる` : "ゴミ箱に入れる", cmd: onShelf ? undefined : "trash", danger: true, run: () => void A.trash(false, true) }]
      : []),
    ...(shellPaths ? [null, { label: "標準メニュー", cmd: "shell-menu", run: () => showShellMenu(shellPaths, keyboard) }] : []),
  ];
}

/** The right-click menu from the keyboard, next to the item under the cursor. Like every command
 * it's for the marked items when there are any. */
export function openCursorMenu() {
  const { entry } = A.current();
  const at = cursorSpot();
  if (at) useStore.getState().set({ menu: { ...at, items: fileMenu(entry, true), keyboard: true } });
}

export function FileList({ paneIdx, tab, active }: { paneIdx: number; tab: Tab; active: boolean }) {
  const settings = useStore((s) => s.settings);
  const clipboard = useStore((s) => s.clipboard);
  const canPaste = useStore((s) => A.canPaste(s));
  const entries = visibleEntries(tab, settings);
  const row = ROW_HEIGHT[settings.density];
  // ▸ to open folders in place: real folders only (not search results, tag views, zip contents…).
  const canExpand = !tab.path.startsWith("folio://") && !/\.zip([\\/]|$)/i.test(tab.path);
  const scrollRef = useRef<HTMLDivElement>(null);
  const heads = headsOf(entries, tab, settings);
  const headAt = new Map(heads.map((h) => [h.at, h]));

  const virt = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => row + (headAt.has(i) ? HEAD_H : 0),
    overscan: 16,
  });

  const headKey = heads.map((h) => h.at).join();
  useLayoutEffect(() => virt.measure(), [row, virt, headKey]);
  useEffect(() => {
    if (entries.length) virt.scrollToIndex(tab.cursor, { align: "auto" });
  }, [tab.cursor, entries.length, virt]);

  const [flistRef, width] = useWidth();
  const facts = MEDIA_KEYS.filter((k) => (settings.columns[k] || tab.sort.key === k) && entries.some((e) => hasFact(e, k)));
  const layout = columnLayout(width, settings, facts);
  useStore((s) => s.mediaVersion);
  const wanted = facts.length > 0;
  useEffect(() => {
    if (wanted) void loadMedia(entries);
  }, [wanted, tab.listing, tab.expanded]); // eslint-disable-line
  const now = Date.now();

  const marked = new Set(tab.marked);
  const moving = tab.suggestMove && new Set(tab.suggestMove.paths);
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
    // Windows: Explorer's own menu (with the entries other apps add) on Shift + right-click,
    // or on a plain right-click when chosen in settings.
    if (isWindows && e.shiftKey !== st.settings.shellMenuFirst) {
      const clicked = i === null ? undefined : entries[i];
      const paths = clicked ? (marked.has(clicked.path) ? [...marked] : [clicked.path]) : [tab.path];
      if (clicked && !marked.has(clicked.path)) st.patchTab(tab.id, { cursor: i!, anchor: i!, marked: [] });
      if (paths.every((p) => !p.startsWith("folio://") && !/\.zip[\\/]/i.test(p))) {
        showShellMenu(paths);
        return;
      }
    }
    if (i !== null && !marked.has(entries[i].path)) st.patchTab(tab.id, { cursor: i, anchor: i, marked: [] });
    if (i === null) st.patchTab(tab.id, { marked: [] });
    st.set({ menu: { x: e.clientX, y: e.clientY, items: fileMenu(i === null ? undefined : entries[i]) } });
  };

  const onRowMouseDown = (e: React.MouseEvent, entry: Entry) => {
    if (tab.renaming === entry.path) return;
    beginDrag(e, () => {
      // Dragging an unmarked item drags just that item.
      const st = useStore.getState().findTab(tab.id);
      const paths = st?.marked.includes(entry.path) ? st.marked : [entry.path];
      return { kind: "files", paths };
    });
  };

  if (tab.view === "columns" && tab.listing && !tab.path.startsWith("folio://"))
    return (
      <div className={`flist${tab.offline ? " stale" : ""}`} onMouseDown={focus}>
        <ColumnsView paneIdx={paneIdx} tab={tab} entries={entries} active={active} marked={marked} onRowClick={onRowClick} onContext={onContext} onRowMouseDown={onRowMouseDown} />
      </div>
    );

  if (tab.view === "grid" && settings.thumbnails && tab.listing)
    return (
      <div className={`flist${tab.offline ? " stale" : ""}`} onMouseDown={focus}>
        <GridView tab={tab} entries={entries} active={active} marked={marked} onRowClick={onRowClick} onContext={onContext} onRowMouseDown={onRowMouseDown} />
      </div>
    );

  // "Space used" view: bars relative to the biggest item.
  const usageMax = tab.usage ? Math.max(0, ...entries.map((e) => e.size)) : 0;
  const usageTotal = tab.usage ? entries.reduce((n, e) => n + e.size, 0) : 0;
  // Size bars: relative to the biggest item shown (folders only once their size is known).
  const sized = (e: Entry) => !e.isDir || tab.dirSizes?.[e.path] !== undefined;
  const sizeMax = settings.sizeBars && !tab.usage ? Math.max(0, ...entries.map((e) => (sized(e) ? e.size : 0))) : 0;
  const dateMode = layout.short ? "short" : settings.dateFormat;
  const cell = (key: ColumnKey, entry: Entry) => {
    switch (key) {
      case "modified": return <span key={key} className="c-mod">{formatDate(entry.modified, dateMode)}</span>;
      case "created": return <span key={key} className="c-mod">{formatDate(entry.created, dateMode)}</span>;
      case "size": return (
        <span key={key} className="c-size">
          {entry.isDir ? (tab.dirSizes?.[entry.path] !== undefined ? formatSize(entry.size) : "—") : formatSize(entry.size)}
          {sizeMax > 0 && sized(entry) && entry.size > 0 && <span className="size-bar" style={{ width: `${Math.max(4, Math.sqrt(entry.size / sizeMax) * 100)}%` }} />}
        </span>
      );
      case "taken": return <span key={key} className="c-mod">{formatDate(mediaOf(entry)?.taken ?? 0, dateMode)}</span>;
      case "dims": {
        const m = mediaOf(entry);
        return <span key={key} className="c-size">{m?.width ? `${m.width}×${m.height}` : "—"}</span>;
      }
      case "duration": {
        const m = mediaOf(entry);
        return <span key={key} className="c-size">{m?.duration ? formatDuration(m.duration) : "—"}</span>;
      }
      case "ext": return <span key={key} className="c-ext">{entry.isDir ? "フォルダ" : entry.ext.toUpperCase() || "—"}</span>;
    }
  };

  return (
    <div ref={flistRef} className={`flist${tab.offline ? " stale" : ""}`} onMouseDown={focus} style={{ "--cols": layout.template } as React.CSSProperties}>
      <ColumnHeader tab={tab} cols={layout.cols} />
      <div
        ref={scrollRef}
        className="flist-scroll"
        data-drop="folder"
        data-path={tab.path}
        onContextMenu={(e) => onContext(e, null)}
      >
        {!tab.listing ? (
          tab.loading ? <Skeleton row={row} /> : null
        ) : entries.length === 0 ? (
          <EmptyState tab={tab} canPaste={canPaste} />
        ) : (
          <div style={{ height: virt.getTotalSize(), position: "relative" }} className={settings.smoothCursor ? "glide-on" : undefined}>
            {settings.smoothCursor && entries.length > 0 && (
              <div
                key={tab.path}
                className={`row-glide${active ? " focused" : ""}${marked.has(entries[tab.cursor]?.path) ? " on-marked" : ""}`}
                style={{ transform: `translateY(${tab.cursor * row + heads.filter((h) => h.at <= tab.cursor).length * HEAD_H}px)`, height: row }}
                aria-hidden
              />
            )}
            {virt.getVirtualItems().map((v) => headAt.has(v.index) && <DateHead key={`h${v.index}`} tabId={tab.id} head={headAt.get(v.index)!} top={v.start} />)}
            {virt.getVirtualItems().map((v) => {
              const top = v.start + (headAt.has(v.index) ? HEAD_H : 0);
              const entry = entries[v.index];
              const isCursor = v.index === tab.cursor;
              const tint = colorOf(entry, settings.colorRules, now);
              const cls = [
                "row",
                isCursor && "cursor",
                isCursor && active && "focused",
                marked.has(entry.path) && "marked",
                entry.hidden && "hidden",
                cut?.has(entry.path) && "cut",
                tab.compare?.[entry.path] && `cmp-${tab.compare[entry.path]}`,
                entry.group && (entry.group % 2 ? "grp-odd" : "grp-even"),
                tint && "tinted",
              ]
                .filter(Boolean)
                .join(" ");
              return (
                <div
                  key={entry.path}
                  className={cls}
                  style={{ transform: `translateY(${top}px)`, height: row, "--tint": tint || undefined } as React.CSSProperties}
                  {...dropAttrs(entry)}
                  onMouseDown={(e) => onRowMouseDown(e, entry)}
                  onClick={(e) => !dragJustEnded() && onRowClick(e, v.index, entry)}
                  onDoubleClick={() => void A.openEntry(entry)}
                  onContextMenu={(e) => { e.stopPropagation(); onContext(e, v.index); }}
                >
                  <span className="c-name" style={canExpand ? { paddingLeft: depthOf(entry) * 16 } : undefined}>
                    {canExpand && (
                      <span
                        className={`disclose${entry.isDir ? "" : " none"}${tab.expanded && entry.path in tab.expanded ? " open" : ""}`}
                        title={entry.isDir ? "その場で開く / 閉じる" : undefined}
                        onMouseDown={(e) => entry.isDir && e.stopPropagation()}
                        onDoubleClick={(e) => entry.isDir && e.stopPropagation()}
                        onClick={(e) => {
                          if (!entry.isDir) return;
                          e.stopPropagation();
                          void A.toggleExpand(tab.id, entry.path);
                        }}
                      >
                        {entry.isDir ? (tab.expanded?.[entry.path] === null ? <span className="spin small" /> : "▸") : null}
                      </span>
                    )}
                    <FileIcon entry={entry} />
                    {tab.renaming === entry.path ? (
                      <RenameInput tabId={tab.id} entry={entry} />
                    ) : (
                      <EntryName name={entry.name} isDir={entry.isDir} filter={tab.filter} />
                    )}
                    <NewsDot tab={tab} name={entry.name} />
                    {moving?.has(entry.path) && <span className="ghost-name whole">→ 移動</span>}
                    {tab.suggest?.[entry.path] && tab.renaming !== entry.path && <span className="ghost-name">→ {tab.suggest[entry.path]}</span>}
                    {settings.showTags && entry.tags && entry.tags.length > 0 && <TagDots tags={entry.tags} />}
                    {entry.group && <span className="dup-badge" title="同じ中身のファイルのグループ">#{entry.group}</span>}
                    {entry.dir && <span className="row-dir" title={entry.dir}>{entry.dir}</span>}
                    {tab.git?.items[entry.name] && <span className={`git-mark git-${GIT_CLASS[tab.git.items[entry.name]]}`} title={GIT_LABEL[tab.git.items[entry.name]]}>{tab.git.items[entry.name]}</span>}
                    {tab.compare?.[entry.path] && tab.compare[entry.path] !== "same" && <span className={`cmp-badge cmp-${tab.compare[entry.path]}`} title={insideTitle(tab.compareInside?.[entry.path])}>{CMP_LABEL[tab.compare[entry.path]]}{tab.compare[entry.path] === "inside" && ` ${insideCount(tab.compareInside?.[entry.path])}`}</span>}
                  </span>
                  {layout.cols.map((c) => cell(c.key, entry))}
                  {usageMax > 0 && entry.size > 0 && <span className="usage-bar" style={{ width: `calc((100% - 12px) * ${entry.size / usageMax})` }} title={`${Math.round((entry.size / usageTotal) * 1000) / 10}%`} />}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/** 今日 / 昨日…: a click marks what is under it. */
function DateHead({ tabId, head, top }: { tabId: string; head: Head; top: number }) {
  return (
    <button className="date-head" style={{ transform: `translateY(${top}px)` }} title="クリックでまとめて選択 / 解除" tabIndex={-1} onClick={() => A.markHead(tabId, head)}>
      {head.label}
      <span className="date-head-n">{head.end - head.at}</span>
    </button>
  );
}

/** Grey rows while a folder is read for the first time (a slow NAS), instead of a spinner. */
function Skeleton({ row }: { row: number }) {
  const widths = [62, 48, 71, 39, 55, 66, 44, 58, 35, 50];
  return (
    <div className="skeleton" aria-label="読み込み中">
      {widths.map((w, i) => (
        <div key={i} className="skeleton-row" style={{ height: row, animationDelay: `${i * 60}ms` }}>
          <span className="skeleton-icon" />
          <span className="skeleton-bar" style={{ width: `${w}%` }} />
          <span className="skeleton-bar short" />
        </div>
      ))}
    </div>
  );
}

/** What an empty list says, with the next step as buttons. */
function EmptyState({ tab, canPaste }: { tab: Tab; canPaste: boolean }) {
  const st = useStore.getState;
  if (tab.filter)
    return (
      <div className="flist-empty">
        <p>「{tab.filter}」に一致する項目はありません</p>
        <div className="empty-actions">
          <button className="btn small" onClick={() => st().patchTab(tab.id, { filter: "", cursor: 0 })}>絞り込みを解除</button>
        </div>
      </div>
    );
  if (shelfName(tab.path))
    return <div className="flist-empty"><p>この置き場は空です</p><p className="empty-hint">ファイルをここかサイドバーの置き場へドラッグするか、選んで y y を押すと入ります。ファイルは元の場所のまま動きません</p></div>;
  if (tab.path.startsWith("folio://tag"))
    return <div className="flist-empty"><p>このタグの付いた項目はありません</p><p className="empty-hint">ファイルを選んで {isMac ? "⌥" : "Alt+"}1〜7 を押すか、サイドバーのタグへドラッグすると付けられます</p></div>;
  if (tab.path.startsWith("folio://")) return <div className="flist-empty"><p>見つかりませんでした</p></div>;
  if (/\.zip([\\/]|$)/i.test(tab.path)) return <div className="flist-empty"><p>空のフォルダ</p></div>;
  return (
    <div className="flist-empty">
      <p>空のフォルダ</p>
      <div className="empty-actions">
        <button className="btn small" onClick={() => void A.newFolder()}>新規フォルダ</button>
        <button className="btn small" onClick={() => void A.newFile()}>新規ファイル</button>
        {canPaste && <button className="btn small" onClick={() => void A.paste()}>貼り付け</button>}
      </div>
      <p className="empty-hint">ほかのアプリやペインからファイルをドラッグしても入れられます</p>
    </div>
  );
}

const GIT_CLASS: Record<string, string> = { M: "mod", A: "add", "?": "new", D: "del", U: "conflict" };
const GIT_LABEL: Record<string, string> = { M: "Git: 変更あり", A: "Git: 追加（ステージ済み）", "?": "Git: 未追跡", D: "Git: 削除", U: "Git: 競合" };

const CMP_LABEL: Record<string, string> = { only: "こちらだけ", newer: "新しい", older: "古い", differ: "違う", other: "反対側だけ", inside: "中に違い", error: "読めない" };

const insideCount = (x?: CompareInside) => (x ? x.only + x.other + x.newer + x.older + x.differ : 0);
/** What differs inside a compared folder, for the tooltip of its badge. */
function insideTitle(x?: CompareInside) {
  if (!x) return undefined;
  const n = insideCount(x) + x.errors - x.examples.length;
  return [...x.examples.map(([p, v]) => `${CMP_LABEL[v]}: ${p || "このフォルダ"}`), ...(n > 0 ? [`ほか ${n} 項目`] : [])].join("\n");
}

/** A dot on what came or changed since the folder was last looked at. */
function NewsDot({ tab, name }: { tab: Tab; name: string }) {
  const kind = tab.news && !tab.path.startsWith("folio://") ? (tab.news.added.includes(name) ? "new" : tab.news.changed.includes(name) ? "changed" : null) : null;
  return kind && <span className={`news-dot ${kind}`} title={kind === "new" ? "前に見たときには無かった項目" : "前に見たときから変わった項目"} />;
}

export function TagDots({ tags }: { tags: { name: string; color: number }[] }) {
  return (
    <span className="tag-dots" title={tags.map((t) => t.name).join("、")}>
      {tags.slice(0, 4).map((t) => (
        <span key={t.name} className="tag-dot" style={{ background: TAG_COLORS[t.color] ?? TAG_COLORS[1] }} />
      ))}
    </span>
  );
}

const THUMB = 132;

/** Thumbnail grid: photos, videos and documents as pictures. */
function GridView(props: {
  tab: Tab;
  entries: Entry[];
  active: boolean;
  marked: Set<string>;
  onRowClick: (e: React.MouseEvent, i: number, entry: Entry) => void;
  onContext: (e: React.MouseEvent, i: number | null) => void;
  onRowMouseDown: (e: React.MouseEvent, entry: Entry) => void;
}) {
  const { tab, entries, active, marked } = props;
  const rules = useStore((s) => s.settings.colorRules);
  const now = Date.now();
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const cols = Math.max(1, Math.floor((width - 12) / THUMB));
  const heads = headsOf(entries, tab, useStore((s) => s.settings));
  const rows = gridRows(entries.length, cols, heads);
  A.gridLayout.set(tab.id, rows);
  const at = rows.findIndex((r) => tab.cursor < r.end);
  const headKey = rows.map((r) => (r.head ? 1 : 0)).join("");
  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => ref.current, estimateSize: (i) => A.GRID_ROW + (rows[i]?.head ? HEAD_H : 0), overscan: 3 });
  useLayoutEffect(() => virt.measure(), [virt, headKey]);
  useEffect(() => {
    if (at >= 0) virt.scrollToIndex(at, { align: "auto" });
  }, [tab.cursor, at, entries.length, virt]);
  return (
    <div ref={ref} className="flist-scroll grid-view" data-drop="folder" data-path={tab.path} onContextMenu={(e) => props.onContext(e, null)}>
      <div style={{ height: virt.getTotalSize(), position: "relative" }}>
        {virt.getVirtualItems().map((v) => rows[v.index]?.head && <DateHead key={`h${v.index}`} tabId={tab.id} head={rows[v.index].head!} top={v.start} />)}
        {virt.getVirtualItems().filter((v) => rows[v.index]).map((v) => ({ index: v.index, ...rows[v.index], top: v.start + (rows[v.index].head ? HEAD_H : 0) })).map((r) => (
          <div key={r.index} className="grid-row" style={{ transform: `translateY(${r.top}px)` }}>
            {entries.slice(r.start, r.end).map((entry, j) => {
              const i = r.start + j;
              const tint = colorOf(entry, rules, now);
              const cls = ["cell", i === tab.cursor && "cursor", i === tab.cursor && active && "focused", marked.has(entry.path) && "marked", tint && "tinted"].filter(Boolean).join(" ");
              return (
                <div
                  key={entry.path}
                  className={cls}
                  style={{ width: THUMB - 8, "--tint": tint || undefined } as React.CSSProperties}
                  {...dropAttrs(entry)}
                  onMouseDown={(e) => props.onRowMouseDown(e, entry)}
                  onClick={(e) => !dragJustEnded() && props.onRowClick(e, i, entry)}
                  onDoubleClick={() => void A.openEntry(entry)}
                  onContextMenu={(e) => {
                    e.stopPropagation();
                    props.onContext(e, i);
                  }}
                  title={entry.name}
                >
                  <Thumb entry={entry} />
                  <span className="cell-name"><NewsDot tab={tab} name={entry.name} />{entry.name}</span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

const PICTURE_EXT = /^(png|jpe?g|gif|webp|heic|heif|bmp|tiff?)$/i;

function Thumb({ entry }: { entry: Entry }) {
  const [failed, setFailed] = useState(false);
  // Server files: only pictures are fetched for a thumbnail (others would mean downloading them).
  const source = useThumbSource(entry, !entry.isDir && !entry.path.startsWith("\\\\") && (!isSftp(entry.path) || PICTURE_EXT.test(entry.ext)));
  const src = failed || !source ? iconUrl(entry, 128) : thumbUrl(source, 256);
  return (
    <span className="cell-thumb">
      <img src={src} draggable={false} loading="lazy" decoding="async" onError={() => setFailed(true)} />
    </span>
  );
}

export const COLUMNS: { key: ColumnKey; label: string; cls: string }[] = [
  { key: "modified", label: "更新日", cls: "c-mod" },
  { key: "created", label: "作成日", cls: "c-mod" },
  { key: "taken", label: "撮影日", cls: "c-mod" },
  { key: "dims", label: "大きさ", cls: "c-size" },
  { key: "duration", label: "長さ", cls: "c-size" },
  { key: "size", label: "サイズ", cls: "c-size" },
  { key: "ext", label: "種類", cls: "c-ext" },
];
/** When the pane is too narrow, columns are dropped in this order. */
const DROP_ORDER: ColumnKey[] = ["ext", "created", "modified", "dims", "size", "duration", "taken"];
const NAME_MIN = 170;
const SIDE = 36; // row padding and margins
const GAP = 10;

/**
 * The columns that fit: every column chosen in the settings while the name keeps room; when it
 * doesn't, dates get a short form ("26/12/06") first, then columns go one by one.
 */
export function columnLayout(width: number, settings: Settings, facts: MediaKey[]) {
  const dateW = (short: boolean) => (short ? 70 : settings.dateFormat === "relative" ? 84 : 132);
  // (Widths for the standard size of text.)
  const widthOf = (k: ColumnKey, short: boolean) => Math.round((settings.fontSize / 13) * (k === "size" ? 74 : k === "ext" || k === "duration" ? 64 : k === "dims" ? 92 : dateW(short)));
  // (Those about photos and videos only where there are some.)
  let keys = COLUMNS.filter((c) => settings.columns[c.key] && (!isMediaKey(c.key) || facts.includes(c.key))).map((c) => c.key);
  const need = (ks: ColumnKey[], short: boolean) => SIDE + NAME_MIN + ks.reduce((n, k) => n + widthOf(k, short) + GAP, 0);
  let short = false;
  if (width && need(keys, false) > width) {
    short = settings.dateFormat === "absolute" && keys.some((k) => k === "modified" || k === "created" || k === "taken");
    for (const k of DROP_ORDER) {
      if (need(keys, short) <= width) break;
      keys = keys.filter((x) => x !== k);
    }
  }
  const cols = COLUMNS.filter((c) => keys.includes(c.key));
  return { cols, short, template: ["minmax(0,1fr)", ...cols.map((c) => `${widthOf(c.key, short)}px`)].join(" ") };
}

/** A callback ref and the element's width, kept up to date. */
function useWidth(): [(el: HTMLElement | null) => void, number] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, w];
}

/** Right-click on the column header: choose the columns. */
export function columnMenu(): MenuItemDef[] {
  const st = useStore.getState();
  return COLUMNS.map((c) => ({
    label: `${st.settings.columns[c.key] ? "✓ " : "　"}${c.label}`,
    run: () => useStore.getState().updateSettings((s) => ({ columns: { ...s.columns, [c.key]: !s.columns[c.key] } })),
  }));
}

function ColumnHeader({ tab, cols }: { tab: Tab; cols: typeof COLUMNS }) {
  const col = (key: SortKey, label: string, cls: string) => (
    <button
      key={key}
      className={`${cls}${tab.sort.key === key ? " sorted" : ""}`}
      onClick={() => A.setTabSort(tab.id, { key, asc: tab.sort.key === key ? !tab.sort.asc : true })}
    >
      {label}
      {tab.sort.key === key && <span className="arrow">{tab.sort.asc ? "↑" : "↓"}</span>}
    </button>
  );
  return (
    <div
      className="flist-head"
      title="右クリックで表示する列を選べます"
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        useStore.getState().set({ menu: { x: e.clientX, y: e.clientY, items: columnMenu() } });
      }}
    >
      {col("name", "名前", "c-name")}
      {cols.map((c) => col(c.key, c.label, c.cls))}
    </div>
  );
}

export function RenameInput({ tabId, entry }: { tabId: string; entry: Entry }) {
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => {
    const el = ref.current!;
    el.focus();
    // Select the name without the extension, like Finder and Explorer.
    const dot = entry.isDir ? -1 : entry.name.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
  }, [entry]);
  const finish = (commit: boolean, step?: 1 | -1) => {
    if (done.current) return;
    done.current = true;
    const name = ref.current?.value.trim() ?? entry.name;
    if (step) void A.renameAndStep(tabId, entry.path, name, step);
    else if (commit) void A.commitRename(tabId, entry.path, name);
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
        if (composing(e)) return;
        if (e.key === "Enter") finish(true);
        if (e.key === "Escape") finish(false);
        // Going down the list with ↓, the rest is offered: Tab on an unchanged name takes it.
        if (e.key === "Tab" && !e.shiftKey && e.currentTarget.value === entry.name) {
          const t = useStore.getState().findTab(tabId);
          if (t && suggested(t).length) {
            e.preventDefault();
            finish(false);
            void A.acceptSuggestion(tabId);
          }
        }
        // ↑ / ↓: keep this name and rename the item above / below
        if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
          e.preventDefault();
          finish(true, e.key === "ArrowUp" ? -1 : 1);
        }
        // Home / End: to the start / end of the name (WebKit on macOS only scrolls the field). ⇧ selects.
        if ((e.key === "Home" || e.key === "End") && !e.altKey && !e.metaKey && !e.ctrlKey) {
          e.preventDefault();
          const el = e.currentTarget;
          const len = el.value.length;
          const start = el.selectionStart ?? 0;
          const end = el.selectionEnd ?? 0;
          if (!e.shiftKey) el.setSelectionRange(e.key === "Home" ? 0 : len, e.key === "Home" ? 0 : len);
          else {
            // Keep the end the caret is not on, and stretch the selection to the start / end.
            const anchor = el.selectionDirection === "backward" ? end : start;
            if (e.key === "Home") el.setSelectionRange(0, anchor, "backward");
            else el.setSelectionRange(anchor, len, "forward");
          }
        }
      }}
      // Folio itself losing focus (a clipboard manager's panel, ⌘Tab…) keeps the edit open, so text
      // pasted from there lands in the name; focus moving elsewhere in Folio finishes the rename.
      onBlur={() =>
        setTimeout(() => {
          const el = ref.current;
          if (el && document.activeElement === el && !document.hasFocus()) return;
          finish(true);
        })
      }
    />
  );
}
