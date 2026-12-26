import { openGit } from "./GitView";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as A from "../actions";
import { api } from "../api";
import { beginDrag, dragJustEnded } from "../dnd";
import { composing } from "../platform";
import { useStore } from "../store";
import type { Pane as PaneT, Tab } from "../types";
import { formatDate, formatSize, visibleEntries } from "../view";
import { bindingsOf, formatBinding } from "../commands";
import { clearNews, markNews } from "../news";
import { dropSuggestion, suggested, suggestedMove } from "../suggest";
import * as G from "../tabgroups";
import { childOnPath, crumbMenu } from "../power";
import type { MenuItemDef, ViewMode } from "../types";
import { FileList } from "./FileList";

export function Pane({ pane, index }: { pane: PaneT; index: number }) {
  const active = useStore((s) => s.activePane === index);
  const tab = pane.tabs[pane.active];
  return (
    <section className={`pane${active ? " active" : ""}`} data-pane-index={index} onMouseDown={() => useStore.getState().setActivePane(index)}>
      <TabBar pane={pane} index={index} />
      <PathBar tab={tab} paneIdx={index} />
      {tab.offline && <OfflineBanner tab={tab} />}
      <FileList paneIdx={index} tab={tab} active={active} />
      <SuggestBar tab={tab} />
      <Footer tab={tab} />
      <span className="pane-num">{index + 1}</span>
    </section>
  );
}

/** Title of a search / tag view before it has been read. */
function virtualTitle(path: string) {
  const u = new URL(path.replace("folio://", "http://x/"));
  const q = u.searchParams;
  if (u.pathname === "/flat") return flatTitle(path);
  if (u.pathname === "/shelf") return `置き場: ${q.get("name")}`;
  return u.pathname === "/tag" ? `タグ: ${q.get("name")}` : (q.get("title") ?? `検索: ${q.get("q")}`);
}
const flatTitle = (path: string) => `${A.flatRoot(path)?.split(/[\\/]/).filter(Boolean).pop() ?? "/"}（中も）`;
const tabTitle = (t: Tab) => (A.flatRoot(t.path) ? flatTitle(t.path) : "") || t.listing?.crumbs.at(-1)?.name || (t.path.startsWith("folio://") ? virtualTitle(t.path) : "") || t.path.split(/[\\/]/).filter(Boolean).pop() || t.path;

function PinIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden>
      <path d="M9.8 1.8l4.4 4.4-1.6.6-2.5 2.5-.3 3-1.2 1.2L5.9 10.8 2.6 14.1l-.7-.7L5.2 10 2.5 7.3l1.2-1.2 3-.3 2.5-2.5z" fill="currentColor" />
    </svg>
  );
}

/** A tab in the bar: `i` is its index in the pane (-1: dragged in from another pane). */
type BarTab = { t: Tab; i: number; dragging?: boolean };

/** The bar's tabs, with a dragged tab shown where it would land (and in the group it would join). */
function barTabs(pane: PaneT, index: number, drag: ReturnType<typeof useStore.getState>["tabDrag"]): BarTab[] {
  let list: BarTab[] = pane.tabs.map((t, i) => ({ t, i }));
  const to = drag?.to;
  if (!drag || !to) return list;
  if (drag.from.pane === index) list = list.filter((x) => x.i !== drag.from.index);
  if (to.pane === index) {
    const at = list.findIndex((x) => x.i >= to.index);
    const moved: BarTab = { t: { ...drag.tab, group: to.group ?? undefined }, i: drag.from.pane === index ? drag.from.index : -1, dragging: true };
    list.splice(at < 0 ? list.length : at, 0, moved);
  }
  return list;
}

/**
 * Tabs and group labels slide to their new places (FLIP): after each render, anything whose
 * layout position changed starts at the old position and glides to the new one.
 */
function useSlide(bar: React.RefObject<HTMLDivElement | null>) {
  const prev = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const next = new Map<string, number>();
    for (const item of el.querySelectorAll<HTMLElement>("[data-slide]")) {
      const key = item.dataset.slide!;
      const x = item.offsetLeft;
      next.set(key, x);
      const was = prev.current.get(key);
      if (reduce || was === undefined || was === x) continue;
      item.style.transition = "none";
      item.style.transform = `translateX(${was - x}px)`;
      void item.offsetWidth; // start from there
      item.style.transition = "transform .16s cubic-bezier(.2, 0, 0, 1)";
      item.style.transform = "";
      item.addEventListener("transitionend", () => (item.style.transition = ""), { once: true });
    }
    prev.current = next;
  });
}

function TabBar({ pane, index }: { pane: PaneT; index: number }) {
  const s = useStore.getState;
  const tabDrag = useStore((st) => (st.tabDrag && (st.tabDrag.from.pane === index || st.tabDrag.to?.pane === index) ? st.tabDrag : null));
  const barRef = useRef<HTMLDivElement>(null);
  useSlide(barRef);
  const menu = (e: React.MouseEvent, i: number) => {
    e.preventDefault();
    const t = pane.tabs[i];
    s().activateTab(index, i);
    s().set({
      menu: {
        x: e.clientX,
        y: e.clientY,
        items: [
          { label: t.pinned ? "ピン留めを外す" : "タブをピン留め", cmd: "pin", run: () => s().togglePin(index, i) },
          { label: "タブを複製", run: () => s().newTab(index, t.path, undefined, true) },
          { label: "お気に入りに追加", run: () => A.addFavorite(t.path) },
          null,
          { label: "新しいグループに入れる", cmd: "tab-group-new", run: () => G.newGroup(index, i) },
          ...pane.groups
            .filter((g) => g.id !== t.group)
            .map((g): MenuItemDef => ({ label: `グループ「${G.groupLabel(pane, g)}」に入れる`, color: G.GROUP_COLORS[g.color], run: () => G.addToGroup(index, i, g.id) })),
          ...(t.group ? [{ label: "グループから外す", run: () => G.ungroup(index, i) }] : []),
          ...(s().layout !== "single" ? [{ label: "反対側のペインへ移す", cmd: "tab-to-other", run: () => A.tabToOther() }] : []),
          null,
          { label: "タブを閉じる", cmd: "closetab", disabled: t.pinned, run: () => s().closeTab(index, i) },
          { label: "ほかのタブを閉じる", cmd: "closeothers", disabled: pane.tabs.length < 2, run: () => s().closeOtherTabs(index, i) },
          { label: "閉じたタブを開き直す", cmd: "reopen", disabled: !s().closedTabs.length, run: () => s().reopenTab() },
        ],
      },
    });
  };
  const list = barTabs(pane, index, tabDrag);
  // A folded group shows only its label, plus the tab in front (or the one being dragged in).
  const shown = (x: BarTab) => {
    const g = x.t.group ? pane.groups.find((y) => y.id === x.t.group) : undefined;
    return !g?.collapsed || x.i === pane.active || !!x.dragging;
  };
  const visible = list.filter(shown);
  return (
    <div ref={barRef} className={`tabbar${tabDrag ? " tab-dragging" : ""}`} data-drop="tabbar" data-pane={index}>
      {list.map((x, k) => {
        const { t, i } = x;
        const chip = t.group && t.group !== list[k - 1]?.t.group;
        if (!shown(x)) return chip ? <GroupChip key={t.id} pane={pane} index={index} groupId={t.group!} /> : null;
        const v = visible.indexOf(x);
        const last = !!t.group && visible[v + 1]?.t.group !== t.group;
        return (
          <Fragment key={t.id}>
            {chip && <GroupChip pane={pane} index={index} groupId={t.group!} />}
            <div
              className={`tab${i === pane.active && !x.dragging ? " on" : ""}${x.dragging ? " dragged" : ""}${t.pinned ? " pinned" : ""}${t.offline ? " offline" : ""}${t.group ? ` grouped${last ? " group-last" : ""}` : ""}`}
              style={groupStyle(pane, t.group)}
              title={t.path}
              data-drop="tab"
              data-slide={t.id}
              data-pane={index}
              data-index={i}
              data-dragging={x.dragging ? "" : undefined}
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
          </Fragment>
        );
      })}
      <button className="tab-add" data-slide="+" onClick={() => s().newTab(index)} aria-label="新しいタブ">+</button>
    </div>
  );
}

/** The group's colour for its tabs (one line from its label to its last tab). */
function groupStyle(pane: PaneT, id: string | undefined): React.CSSProperties | undefined {
  const g = id ? pane.groups.find((x) => x.id === id) : undefined;
  return g ? ({ "--group": G.GROUP_COLORS[g.color] } as React.CSSProperties) : undefined;
}

/** The label in front of a tab group: click folds it, right-click opens its name-and-colour bubble. */
function GroupChip({ pane, index, groupId }: { pane: PaneT; index: number; groupId: string }) {
  const g = pane.groups.find((x) => x.id === groupId);
  const editing = useStore((s) => s.groupEditor?.pane === index && s.groupEditor.group === groupId);
  const ref = useRef<HTMLButtonElement>(null);
  if (!g) return null;
  const count = pane.tabs.filter((t) => t.group === g.id).length;
  return (
    <>
      <button
        ref={ref}
        className={`tab-group${g.collapsed ? " collapsed" : ""}${g.name ? "" : " unnamed"}${editing ? " editing" : ""}`}
        style={{ "--group": G.GROUP_COLORS[g.color] } as React.CSSProperties}
        data-drop="tabgroup"
        data-slide={`g:${g.id}`}
        data-pane={index}
        data-group={g.id}
        title={`${G.groupLabel(pane, g)} — クリックで${g.collapsed ? "開く" : "たたむ"}、右クリックで名前と色`}
        onMouseDown={(e) => e.stopPropagation()}
        // With the bubble open, a click on the label just closes it.
        onClick={() => (editing ? useStore.getState().set({ groupEditor: null }) : G.toggleGroup(index, g.id))}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          G.editGroup(index, g.id);
        }}
      >
        {g.name}
        {g.collapsed && <span className="tab-group-n">{count}</span>}
      </button>
      {editing && <GroupEditor pane={pane} index={index} groupId={g.id} anchor={ref} />}
    </>
  );
}

/**
 * The group's bubble: opens under the label when a group is made (and on right-click), to name it
 * and pick its colour, with the group's actions below.
 */
function GroupEditor({ pane, index, groupId, anchor }: { pane: PaneT; index: number; groupId: string; anchor: React.RefObject<HTMLButtonElement | null> }) {
  const g = pane.groups.find((x) => x.id === groupId);
  const ref = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const close = () => useStore.getState().set({ groupEditor: null });

  useLayoutEffect(() => {
    // A group made from a tab far along a scrolled tab bar: bring its label into view first.
    anchor.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const a = anchor.current?.getBoundingClientRect();
    const el = ref.current;
    if (!a || !el) return;
    setPos({ x: Math.max(8, Math.min(a.left, window.innerWidth - el.offsetWidth - 8)), y: a.bottom + 6 });
    input.current?.focus();
    input.current?.select();
  }, [anchor]);

  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node)) close();
    };
    window.addEventListener("mousedown", away, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", away, true);
      window.removeEventListener("blur", close);
    };
  }, [anchor]);

  if (!g) return null;
  const run = (f: () => void) => () => { close(); f(); };
  return (
    <div
      ref={ref}
      className="group-editor"
      style={{ left: pos?.x ?? 0, top: pos?.y ?? 0, visibility: pos ? undefined : "hidden" }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (composing(e.nativeEvent)) return;
        if (e.key === "Escape" || (e.key === "Enter" && e.target === input.current)) {
          e.preventDefault();
          close();
        }
      }}
    >
      <input
        ref={input}
        className="text-input sans"
        placeholder="グループに名前を付ける"
        value={g.name}
        spellCheck={false}
        onChange={(e) => G.patchGroup(index, g.id, { name: e.target.value })}
      />
      <div className="group-colors" role="radiogroup" aria-label="グループの色">
        {G.GROUP_COLOR_ORDER.map((ci) => {
          const c = G.GROUP_COLORS[ci];
          return (
          <button
            key={c}
            role="radio"
            aria-checked={ci === g.color}
            aria-label={G.GROUP_COLOR_NAMES[ci]}
            title={G.GROUP_COLOR_NAMES[ci]}
            className={ci === g.color ? "on" : ""}
            style={{ "--group": c } as React.CSSProperties}
            onClick={() => G.patchGroup(index, g.id, { color: ci })}
          />
          );
        })}
      </div>
      <hr />
      <button className="group-action" onClick={run(() => G.newTabInGroup(index, g.id))}>グループに新しいタブを追加</button>
      <button className="group-action" onClick={run(() => G.toggleGroup(index, g.id))}>{g.collapsed ? "グループを開く" : "グループをたたむ"}</button>
      <button className="group-action" onClick={run(() => G.dissolveGroup(index, g.id))}>グループを解除（タブは残す）</button>
      <button className="group-action danger" onClick={run(() => G.closeGroup(index, g.id))}>グループを閉じる</button>
    </div>
  );
}

const VIEWS: { id: ViewMode; label: string; cmd: string }[] = [
  { id: "list", label: "一覧", cmd: "view-list" },
  { id: "columns", label: "カラム", cmd: "view-columns" },
  { id: "grid", label: "サムネイル", cmd: "view-grid" },
];

function ViewIcon({ view }: { view: ViewMode }) {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden>
      {view === "list" && <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />}
      {view === "columns" && <path d="M1.8 2.8h12.4v10.4H1.8zM6 2.8v10.4M10 2.8v10.4" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />}
      {view === "grid" && <path d="M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />}
    </svg>
  );
}

/** List / columns / thumbnails, at the end of the path bar. */
function ViewSwitch({ tab, paneIdx }: { tab: Tab; paneIdx: number }) {
  const thumbs = useStore((s) => s.settings.thumbnails);
  const flat = !!A.flatRoot(tab.path);
  // (Columns go folder by folder: there are none in a flat view, which then shows as a list.)
  const cur = flat && tab.view === "columns" ? "list" : (tab.view ?? "list");
  const key = bindingsOf("view-flat")[0];
  const flatLabel = flat ? "元のフォルダの表示に戻す" : "サブフォルダの中も 1 つの一覧で表示";
  return (
    <div className="view-switch" onDoubleClick={(e) => e.stopPropagation()}>
      {VIEWS.filter((v) => (v.id !== "grid" || thumbs) && (v.id !== "columns" || !flat)).map((v) => (
        <button key={v.id} className={cur === v.id ? "on" : ""} title={`${v.label}表示`} onClick={() => A.setTabView(tab.id, v.id)}>
          <ViewIcon view={v.id} />
        </button>
      ))}
      {A.canFlat(tab.path) && (
        <button
          className={`flat-toggle${flat ? " on" : ""}`}
          aria-pressed={flat}
          aria-label={flatLabel}
          title={key ? `${flatLabel}（${formatBinding(key)}）` : flatLabel}
          onClick={() => { useStore.getState().setActivePane(paneIdx); A.toggleFlat(); }}
        >
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden>
            {/* A folder's branches, drawn together into lines of one list. */}
            <path d="M2.5 2v10.5M2.5 4h3M2.5 8.2h3M2.5 12.5h3M8 4h6M8 8.2h6M8 12.5h6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          </svg>
        </button>
      )}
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
              {i < all.length - 1 && (
                <button
                  className="crumb-sep"
                  title={`${c.name} の中のフォルダ`}
                  onClick={(e) => {
                    e.stopPropagation();
                    s().setActivePane(paneIdx);
                    void crumbMenu(e, paneIdx, c.path, childOnPath(c.path, tab.path) ?? all[i + 1]?.path);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  ›
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {tab.polled && !tab.offline && !tab.path.startsWith("folio://") && <span className="badge" title="変更通知が使えない場所のため、数秒ごとに自動更新します（ネットワーク共有など）">NET</span>}
      {!tab.editingPath && (!tab.path.startsWith("folio://") || A.flatRoot(tab.path)) && <ViewSwitch tab={tab} paneIdx={paneIdx} />}
      {tab.loading && tab.listing && <span className="path-loading" aria-hidden />}
    </div>
  );
}

/** The rest of the renames, as offered (the new names are shown in the list). */
function SuggestBar({ tab }: { tab: Tab }) {
  useStore((s) => s.settings); // what is on the list depends on them
  const items = suggested(tab);
  const move = items.length ? null : suggestedMove(tab);
  if (move) {
    const key = bindingsOf("move-rest")[0];
    return (
      <div className="suggest" role="status">
        <span className="suggest-text">残り <b>{move.paths.length}</b> 件も「{move.dest.split(/[\\/]/).filter(Boolean).pop()}」へ移動</span>
        <button className="btn small primary" onClick={() => void A.acceptMove(tab.id)}>移動 {key && <kbd>{formatBinding(key)}</kbd>}</button>
        <button className="btn small" onClick={() => dropSuggestion(tab.id)}>やめる <kbd>Esc</kbd></button>
        <span className="suggest-sample" title={move.dest}>{move.dest}</span>
      </div>
    );
  }
  if (!items.length) return null;
  return (
    <div className="suggest" role="status">
      <span className="suggest-text">残り <b>{items.length}</b> 件も同じように変更</span>
      {/* (On the left: messages come up over the right end.) */}
      <button className="btn small primary" onClick={() => void A.acceptSuggestion(tab.id)}>確定 <kbd>Tab</kbd></button>
      <button className="btn small" onClick={() => dropSuggestion(tab.id)}>やめる <kbd>Esc</kbd></button>
      <span className="suggest-sample">{items[0].name} → {items[0].to}</span>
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
      <div className="offline-btns">
        <button className="btn primary" disabled={busy} onClick={() => run(() => A.reconnect(tab.id))}>{busy ? <span className="spin" /> : "再接続"}</button>
        <button className="btn" disabled={busy} onClick={() => run(() => useStore.getState().refresh(tab.id))}>再読み込み</button>
        <button className="btn ghost" onClick={() => A.leaveOffline(tab.id)}>ホームへ</button>
      </div>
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
      <NewsCount tab={tab} />
      <GitBranch tab={tab} />
      <DiskSpace path={tab.path} listing={tab.listing} />
    </div>
  );
}

/** What changed since the folder was last looked at; a click offers to mark those items. */
function NewsCount({ tab }: { tab: Tab }) {
  const n = tab.news;
  if (!n) return null;
  // (Items may have gone again since.)
  const names = new Set(tab.listing?.entries.map((e) => e.name));
  const added = n.added.filter((x) => names.has(x)).length;
  const changed = n.changed.filter((x) => names.has(x)).length;
  const gone = n.removed.filter((x) => !names.has(x));
  if (!added && !changed && !gone.length) return null;
  const text = [added && `新着 ${added}`, changed && `変更 ${changed}`, gone.length && `なくなった ${gone.length}`].filter(Boolean).join(" ・ ");
  return (
    <button
      className="footer-news"
      title={`前に見たとき（${formatDate(n.since)}）からの変化`}
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        useStore.getState().set({
          menu: {
            x: r.left,
            y: r.top,
            items: [
              ...(added ? [{ label: "新しい項目をマーク", run: () => markNews(tab, false) }] : []),
              ...(changed ? [{ label: "新しい項目と変わった項目をマーク", cmd: "mark-news", run: () => markNews(tab) }] : []),
              { label: "印を消す", run: () => clearNews(tab) },
              ...(gone.length ? [null, { label: "なくなった項目:", disabled: true, run: () => {} }, ...gone.slice(0, 10).map((g) => ({ label: g, disabled: true, run: () => {} })), ...(gone.length > 10 ? [{ label: `ほか ${gone.length - 10} 項目`, disabled: true, run: () => {} }] : [])] : []),
            ],
          },
        });
      }}
    >
      {text}
    </button>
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
    <button className="footer-git" title={`Git ブランチ ${git.branch}${changed ? ` ・ 変更 ${changed} 項目` : ""}\nクリックすると変更を見られます`} onClick={() => void openGit()}>
      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden><path d="M5 3v7M5 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM5 3a1.5 1.5 0 1 0 0-.01M11 5a2 2 0 1 0 0-.01M11 7c0 3-6 2-6 4" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
      {git.branch}
      {git.ahead > 0 && <span className="git-ab">↑{git.ahead}</span>}
      {git.behind > 0 && <span className="git-ab">↓{git.behind}</span>}
      {changed > 0 && <span className="git-dirty">●</span>}
    </button>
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
