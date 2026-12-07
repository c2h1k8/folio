import { useEffect, useRef, useState } from "react";
import * as A from "../actions";
import { api } from "../api";
import { beginDrag, dragJustEnded } from "../dnd";
import { composing } from "../platform";
import { useStore } from "../store";
import type { Pane as PaneT, Tab } from "../types";
import { formatSize, visibleEntries } from "../view";
import { FileList } from "./FileList";

export function Pane({ pane, index }: { pane: PaneT; index: number }) {
  const active = useStore((s) => s.activePane === index);
  const tab = pane.tabs[pane.active];
  return (
    <section className={`pane${active ? " active" : ""}`} onMouseDown={() => useStore.getState().setActivePane(index)}>
      <TabBar pane={pane} index={index} />
      <PathBar tab={tab} paneIdx={index} />
      {tab.offline && <OfflineBanner tab={tab} />}
      <FileList paneIdx={index} tab={tab} active={active} />
      <Footer tab={tab} />
      <span className="pane-num">{index + 1}</span>
    </section>
  );
}

/** Title of a search / tag view before it has been read. */
function virtualTitle(path: string) {
  const u = new URL(path.replace("folio://", "http://x/"));
  const q = u.searchParams;
  return u.pathname === "/tag" ? `タグ: ${q.get("name")}` : (q.get("title") ?? `検索: ${q.get("q")}`);
}
const tabTitle = (t: Tab) => t.listing?.crumbs.at(-1)?.name || (t.path.startsWith("folio://") ? virtualTitle(t.path) : "") || t.path.split(/[\\/]/).filter(Boolean).pop() || t.path;

function PinIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
      <path d="M9.8 1.8l4.4 4.4-1.6.6-2.5 2.5-.3 3-1.2 1.2L5.9 10.8 2.6 14.1l-.7-.7L5.2 10 2.5 7.3l1.2-1.2 3-.3 2.5-2.5z" fill="currentColor" />
    </svg>
  );
}

function TabBar({ pane, index }: { pane: PaneT; index: number }) {
  const s = useStore.getState;
  const menu = (e: React.MouseEvent, i: number) => {
    e.preventDefault();
    e.stopPropagation();
    const t = pane.tabs[i];
    s().activateTab(index, i);
    s().set({
      menu: {
        x: e.clientX,
        y: e.clientY,
        items: [
          { label: t.pinned ? "ピン留めを外す" : "タブをピン留め", keys: "g p", run: () => s().togglePin(index, i) },
          { label: "タブを複製", run: () => s().newTab(index, t.path, undefined, true) },
          { label: "お気に入りに追加", run: () => A.addFavorite(t.path) },
          null,
          { label: "タブを閉じる", keys: "mod+w", disabled: t.pinned, run: () => s().closeTab(index, i) },
          { label: "ほかのタブを閉じる", disabled: pane.tabs.length < 2, run: () => s().closeOtherTabs(index, i) },
          { label: "閉じたタブを開き直す", keys: "mod+shift+t", disabled: !s().closedTabs.length, run: () => s().reopenTab() },
        ],
      },
    });
  };
  return (
    <div className="tabbar" data-drop="tabbar" data-pane={index}>
      {pane.tabs.map((t, i) => (
        <div
          key={t.id}
          className={`tab${i === pane.active ? " on" : ""}${t.pinned ? " pinned" : ""}${t.offline ? " offline" : ""}`}
          title={t.path}
          data-drop="tab"
          data-pane={index}
          data-index={i}
          data-path={t.path}
          onMouseDown={(e) => {
            if (e.button === 1) { e.preventDefault(); s().closeTab(index, i); return; }
            beginDrag(e, () => ({ kind: "tab", pane: index, index: i, label: tabTitle(t) }));
          }}
          onClick={() => !dragJustEnded() && s().activateTab(index, i)}
          onDoubleClick={() => s().newTab(index, t.path, undefined, true)}
          onContextMenu={(e) => menu(e, i)}
        >
          {t.loading ? <span className="spin" /> : t.pinned ? <span className="tab-pin"><PinIcon /></span> : null}
          <span className="tab-title">{tabTitle(t)}</span>
          {!t.pinned && (
            <button className="tab-x" onClick={(e) => { e.stopPropagation(); s().closeTab(index, i); }} aria-label="タブを閉じる">×</button>
          )}
        </div>
      ))}
      <button className="tab-add" onClick={() => s().newTab(index)} aria-label="新しいタブ">+</button>
    </div>
  );
}

function PathBar({ tab, paneIdx }: { tab: Tab; paneIdx: number }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);
  const s = useStore.getState;
  useEffect(() => {
    if (tab.editingPath) inputRef.current?.select();
  }, [tab.editingPath]);
  // Long paths: keep the deepest folders visible.
  useEffect(() => {
    const el = crumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [tab.path, tab.editingPath]);
  const stopEdit = () => s().patchTab(tab.id, { editingPath: false });
  const crumbs = tab.listing?.crumbs ?? [{ name: tab.path, path: tab.path }];

  return (
    <div className="pathbar" onDoubleClick={() => s().patchTab(tab.id, { editingPath: true })}>
      <button className="nav" disabled={tab.histIndex <= 0} onClick={() => { s().setActivePane(paneIdx); A.historyGo(-1); }} aria-label="戻る">‹</button>
      <button className="nav" disabled={tab.histIndex >= tab.history.length - 1} onClick={() => { s().setActivePane(paneIdx); A.historyGo(1); }} aria-label="進む">›</button>
      {tab.editingPath ? (
        <input
          ref={inputRef}
          className="path-input"
          defaultValue={tab.path}
          spellCheck={false}
          onKeyDown={(e) => {
            if (composing(e)) return;
            if (e.key === "Enter") { const v = e.currentTarget.value; stopEdit(); s().setActivePane(paneIdx); void A.goToPath(v); }
            if (e.key === "Escape") stopEdit();
          }}
          onBlur={stopEdit}
        />
      ) : (
        <div className="crumbs" ref={crumbsRef}>
          {crumbs.map((c, i, all) => (
            <span key={c.path} className="crumb-wrap">
              <button className={`crumb${i === all.length - 1 ? " last" : ""}`} onClick={() => s().navigate(paneIdx, c.path)}>
                {c.name}
              </button>
              {i < all.length - 1 && <span className="crumb-sep">›</span>}
            </span>
          ))}
        </div>
      )}
      {tab.polled && !tab.offline && <span className="badge" title="変更通知が使えない場所のため、数秒ごとに自動更新します（ネットワーク共有など）">NET</span>}
    </div>
  );
}

function OfflineBanner({ tab }: { tab: Tab }) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try { await fn(); } finally { setBusy(false); }
  };
  return (
    <div className="offline" onMouseDown={(e) => e.stopPropagation()}>
      <span className="offline-dot" />
      <div className="offline-text">
        <strong>このフォルダに接続できません</strong>
        <span>{tab.listing ? "最後に読み込んだ内容を表示中。" : ""}接続が戻ると自動で再表示します。</span>
      </div>
      <button className="btn primary" disabled={busy} onClick={() => run(() => A.reconnect(tab.id))}>{busy ? <span className="spin" /> : "再接続"}</button>
      <button className="btn" disabled={busy} onClick={() => run(() => useStore.getState().refresh(tab.id))}>再読み込み</button>
      <button className="btn ghost" onClick={() => A.leaveOffline(tab.id)}>ホームへ</button>
    </div>
  );
}

function Footer({ tab }: { tab: Tab }) {
  const settings = useStore((s) => s.settings);
  const filterFocus = useStore((s) => s.filterFocus === tab.id);
  const ref = useRef<HTMLInputElement>(null);
  const vis = visibleEntries(tab, settings);
  const markedSet = new Set(tab.marked);
  const markedSize = tab.listing?.entries.filter((e) => markedSet.has(e.path)).reduce((n, e) => n + e.size, 0) ?? 0;

  useEffect(() => {
    if (filterFocus) ref.current?.focus();
  }, [filterFocus]);

  const close = (clear: boolean) => {
    const st = useStore.getState();
    if (clear) st.patchTab(tab.id, { filter: "", cursor: 0 });
    st.set({ filterFocus: null });
    ref.current?.blur();
  };

  return (
    <div className="footer">
      {(tab.filter || filterFocus) && (
        <label className="filter">
          <span className="filter-slash">/</span>
          <input
            ref={ref}
            value={tab.filter}
            placeholder="絞り込み…"
            spellCheck={false}
            onChange={(e) => useStore.getState().patchTab(tab.id, { filter: e.target.value, cursor: 0, anchor: 0 })}
            onKeyDown={(e) => {
              if (composing(e)) return;
              if (e.key === "Enter") close(false);
              else if (e.key === "Escape") close(true);
              else if (e.key === "ArrowDown") { e.preventDefault(); A.moveCursor(1); }
              else if (e.key === "ArrowUp") { e.preventDefault(); A.moveCursor(-1); }
            }}
            onBlur={() => useStore.getState().set({ filterFocus: null })}
          />
        </label>
      )}
      <span className="footer-info">
        {vis.length} 項目
        {tab.marked.length > 0 && (
          <span className="footer-marked">
            {" "}· {tab.marked.length} マーク{markedSize > 0 && ` (${formatSize(markedSize)})`}
          </span>
        )}
      </span>
      <GitBranch tab={tab} />
      <DiskSpace path={tab.path} listing={tab.listing} />
    </div>
  );
}

/** Git: the branch in the footer, and a mark per item in the list (re-read when files change). */
function GitBranch({ tab }: { tab: Tab }) {
  const on = useStore((s) => s.settings.gitStatus);
  const { id, path, listing } = tab;
  useEffect(() => {
    if (!on || !listing || path.startsWith("folio://") || /\.zip([\\/]|$)/i.test(path)) {
      if (useStore.getState().findTab(id)?.git) useStore.getState().patchTab(id, { git: null });
      return;
    }
    let alive = true;
    const t = setTimeout(() => {
      void api.gitStatus(path).then((git) => alive && useStore.getState().patchTab(id, { git })).catch(() => {});
    }, 150);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [on, id, path, listing]);
  const git = tab.git;
  if (!on || !git) return null;
  const changed = Object.keys(git.items).length;
  return (
    <span className="footer-git" title={`Git ブランチ ${git.branch}${changed ? ` ・ 変更 ${changed} 項目` : ""}`}>
      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden><path d="M5 3v7M5 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM5 3a1.5 1.5 0 1 0 0-.01M11 5a2 2 0 1 0 0-.01M11 7c0 3-6 2-6 4" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
      {git.branch}
      {git.ahead > 0 && <span className="git-ab">↑{git.ahead}</span>}
      {git.behind > 0 && <span className="git-ab">↓{git.behind}</span>}
      {changed > 0 && <span className="git-dirty">●</span>}
    </span>
  );
}

/** Free space on the disk the folder is on (re-read when the folder's contents change). */
function DiskSpace({ path, listing }: { path: string; listing: Tab["listing"] }) {
  const [space, setSpace] = useState<{ free: number; total: number } | null>(null);
  useEffect(() => {
    let alive = true;
    void api.diskSpace(path).then((s) => alive && setSpace(s)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [path, listing]);
  if (!space || !space.total) return null;
  const used = 1 - space.free / space.total;
  return (
    <span className={`footer-space${used > 0.9 ? " low" : ""}`} title={`空き ${formatSize(space.free)} / ${formatSize(space.total)}`}>
      <span className="space-bar"><span style={{ width: `${used * 100}%` }} /></span>
      空き {formatSize(space.free)}
    </span>
  );
}
