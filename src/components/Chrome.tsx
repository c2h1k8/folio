import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import * as A from "../actions";
import { api } from "../api";
import { beginDrag, dragJustEnded } from "../dnd";
import { allCommands, bindingsOf, formatBinding } from "../commands";
import { newShelf, shelfMenu, shelfUrl, useShelves } from "../shelf";
import { formatDate, formatSize, visibleEntries } from "../view";
import { composing, isMac, mouseMoved, pageStep, stepIn } from "../platform";
import { mountRoot, paneCount, sessionOfState, useStore, samePath } from "../store";
import type { Layout, MenuItemDef } from "../types";
import { LayoutIcon, PlaceIcon } from "./Icon";
import * as O from "../organize";
import { SIDEBAR_GROUPS, TAG_COLORS, sidebarOrderOf } from "../settings";
import { FavTree } from "./FavTree";
import logo from "../assets/logo.svg";
import { FolderTree } from "./FolderTree";
import { TRASH_URL } from "../disktools";
import { forgetVisit, frecent } from "../frecency";

const LAYOUTS: { id: Layout; label: string }[] = [
  { id: "single", label: "1画面" },
  { id: "cols", label: "左右2分割" },
  { id: "rows", label: "上下2分割" },
  { id: "quad", label: "4分割" },
];

const keyOf = (id: string) => {
  const b = bindingsOf(id)[0];
  return b ? formatBinding(b) : "";
};

export function TitleBar() {
  const layout = useStore((s) => s.layout);
  const showPreview = useStore((s) => s.settings.showPreview);
  return (
    <header className={`titlebar${isMac ? " mac" : ""}`} data-tauri-drag-region>
      <div className="brand" data-tauri-drag-region>
        <img className="brand-mark" src={logo} alt="" draggable={false} />
        <span className="brand-name" data-tauri-drag-region>Folio</span>
        {import.meta.env.DEV && <span className="dev-badge" title="開発版（インストール版とは設定・状態が別です）">DEV</span>}
      </div>
      <div className="titlebar-mid" data-tauri-drag-region>
        <button className="palette-btn" onClick={() => useStore.getState().set({ paletteOpen: true, paletteMode: "all" })}>
          <span>コマンドを検索…</span>
          <kbd>{keyOf("palette")}</kbd>
        </button>
      </div>
      <div className="layouts">
        {LAYOUTS.map((l) => (
          <button key={l.id} className={layout === l.id ? "on" : ""} title={l.label} onClick={() => useStore.getState().setLayout(l.id)}>
            <LayoutIcon layout={l.id} />
          </button>
        ))}
      </div>
      <button className={`icon-btn${showPreview ? " on" : ""}`} title={`プレビュー (${keyOf("preview")})`} onClick={A.togglePreview}>
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden>
          <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <rect x="9.5" y="2.5" width="5" height="11" fill="currentColor" opacity=".35" />
        </svg>
      </button>
      <button className="icon-btn" title={`設定 (${keyOf("settings")})`} onClick={() => useStore.getState().set({ settingsOpen: "general" })}>
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden>
          <path d="M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <path d="M6.9 1.5h2.2l.4 1.8 1.2.7 1.8-.6 1.1 1.9-1.4 1.2v1.4l1.4 1.2-1.1 1.9-1.8-.6-1.2.7-.4 1.8H6.9l-.4-1.8-1.2-.7-1.8.6-1.1-1.9 1.4-1.2V7.3L2.4 6.1l1.1-1.9 1.8.6 1.2-.7z" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" />
        </svg>
      </button>
    </header>
  );
}

function SideItem(props: {
  label: string;
  title: string;
  dot: string;
  on?: boolean;
  dim?: boolean;
  badge?: string;
  count?: number;
  drop?: Record<string, string | number>;
  onClick: () => void;
  onMenu?: (e: React.MouseEvent) => void;
  onMouseDown?: (e: React.MouseEvent) => void;
  /** A small button at the end of the row (e.g. eject). */
  action?: { label: string; title: string; run: () => void };
}) {
  const data = Object.fromEntries(Object.entries(props.drop ?? {}).map(([k, v]) => [`data-${k}`, v]));
  return (
    <button
      className={`side-item${props.on ? " on" : ""}${props.dim ? " dim" : ""}`}
      title={props.title}
      {...data}
      onMouseDown={props.onMouseDown}
      onClick={() => !dragJustEnded() && props.onClick()}
      onContextMenu={(e) => {
        if (!props.onMenu) return;
        e.preventDefault();
        props.onMenu(e);
      }}
    >
      <PlaceIcon kind={props.dot} />
      <span className="side-label">{props.label}</span>
      {props.badge && <span className="side-badge">{props.badge}</span>}
      {!!props.count && <span className="side-count">{props.count}</span>}
      {props.action && (
        // A span, not a button: a button can't sit inside the row's button.
        <span
          className="side-action"
          role="button"
          title={props.action.title}
          onClick={(e) => {
            e.stopPropagation();
            props.action!.run();
          }}
        >
          {props.action.label}
        </span>
      )}
    </button>
  );
}

/** Show a folder: switch to a tab that already shows it, otherwise open it in the active tab. */
export function showFolder(path: string) {
  const s = useStore.getState();
  const visible = paneCount(s.layout);
  const order = [s.activePane, ...Array.from({ length: visible }, (_, i) => i).filter((i) => i !== s.activePane)];
  for (const pi of order) {
    const ti = s.panes[pi].tabs.findIndex((t) => samePath(t.path, path));
    if (ti >= 0) return s.activateTab(pi, ti);
  }
  void s.navigate(s.activePane, path);
}

export function Sidebar() {
  const places = useStore((s) => s.places);
  const settings = useStore((s) => s.settings);
  const discovered = useStore((s) => s.discovered);
  const activePath = useStore((s) => (s.ready ? s.tab().path : ""));
  const shelves = useShelves((s) => s.list);
  const [scanning, setScanning] = useState(false);
  const st = useStore.getState;
  const menu = (e: React.MouseEvent, items: (MenuItemDef | null)[]) => st().set({ menu: { x: e.clientX, y: e.clientY, items } });
  const favs = settings.favorites;
  const show = (id: string) => !settings.sidebarHidden.includes(id);
  const fold = (id: string) => (settings.sidebarCollapsed.includes(id) ? " collapsed" : "");

  const rescan = async () => {
    setScanning(true);
    const found = await api.discoverServers().catch(() => []);
    st().set({ discovered: found.map((s) => ({ name: s.name, url: s.url })) });
    setScanning(false);
  };

  const saved = new Set(settings.servers.map((s) => s.url));
  const others = discovered.filter((d) => !saved.has(d.url));
  const remoteRoots = new Set(Object.keys(settings.remotes));

  const groups: Record<string, React.ReactNode> = {
    fav: show("fav") && (
      <div className={`side-group${fold("fav")}`} data-drop="favs">
        <SideTitle id="fav" label="お気に入り">
          <button className="side-title-btn" title="フォルダを作成" onClick={() => A.newFavoriteGroup("")}>＋</button>
        </SideTitle>
        <FavTree activePath={activePath} onOpen={showFolder} />
        {favs.length === 0 && (
          <div className="side-hint">
            フォルダをここへドラッグ、または <kbd>{keyOf("favorite")}</kbd> で追加
          </div>
        )}
      </div>
    ),
    places: show("places") && (
      <div className={`side-group${fold("places")}`}>
        <SideTitle id="places" label="よく使う項目" />
        {places.filter((p) => p.kind !== "volume" && p.kind !== "cloud").map((p) => (
          <SideItem key={p.path} label={p.name} title={p.path} dot={p.kind} on={samePath(activePath, p.path)} drop={{ drop: "folder", path: p.path }} onClick={() => showFolder(p.path)} />
        ))}
        <SideItem label="ゴミ箱" title={`ゴミ箱の中を見る（${keyOf("go-trash")}）`} dot="trash" on={activePath === TRASH_URL} onClick={() => showFolder(TRASH_URL)} />
      </div>
    ),
    shelves: show("shelves") && (
      <div className={`side-group${fold("shelves")}`}>
        <SideTitle id="shelves" label="置き場">
          <button className="side-title-btn" title="新しい置き場" onClick={() => newShelf()}>＋</button>
        </SideTitle>
        {shelves.map((x) => (
          <SideItem
            key={x.name}
            label={x.name}
            title={`別々のフォルダのファイルを、動かさずに集めておく場所（${keyOf("shelf-add")} で入れる・${keyOf("shelf-open")} で開く）`}
            dot="shelf"
            count={x.paths.length}
            on={activePath === shelfUrl(x.name)}
            drop={{ drop: "folder", path: shelfUrl(x.name) }}
            onClick={() => showFolder(shelfUrl(x.name))}
            onMenu={(e) => menu(e, shelfMenu(x.name))}
          />
        ))}
      </div>
    ),
    searches: show("searches") && settings.savedSearches.length > 0 && (
      <div className={`side-group${fold("searches")}`}>
        <SideTitle id="searches" label="保存した検索" />
        {settings.savedSearches.map((q) => {
          const url = O.searchUrl({ ...q, title: q.name });
          return (
            <SideItem
              key={q.name}
              label={q.name}
              title={q.query}
              dot="search"
              on={activePath.startsWith("folio://search") && activePath.includes(encodeURIComponent(q.name).replace(/%20/g, "+"))}
              onClick={() => showFolder(url)}
              onMenu={(e) => menu(e, [{ label: "保存した検索を削除", danger: true, run: () => O.removeSavedSearch(q.name) }])}
            />
          );
        })}
      </div>
    ),
    tags: show("tags") && settings.showTags && (
      <div className={`side-group${fold("tags")}`}>
        <SideTitle id="tags" label="タグ" />
        {settings.tagDefs.map((t, i) => (
          <button
            key={t.name}
            className={`side-item${activePath === O.tagUrl(t.name) ? " on" : ""}`}
            title={`${t.name}（${keyOf(`tag-${i + 1}`) || "ドロップで付ける"}）`}
            data-drop="tag"
            data-index={i}
            onClick={() => showFolder(O.tagUrl(t.name))}
            onContextMenu={(e) => {
              e.preventDefault();
              menu(e, [{ label: "タグを削除（ファイルからは外れません）", danger: true, run: () => st().updateSettings((x) => ({ tagDefs: x.tagDefs.filter((d) => d.name !== t.name) })) }]);
            }}
          >
            <span className="tag-dot big" style={{ background: TAG_COLORS[t.color] }} />
            <span className="side-label">{t.name}</span>
          </button>
        ))}
      </div>
    ),
    workspaces: show("workspaces") && settings.workspaces.length > 0 && (
      <div className={`side-group${fold("workspaces")}`}>
        <SideTitle id="workspaces" label="ワークスペース" />
        {settings.workspaces.map((w) => (
          <SideItem
            key={w.name}
            label={w.name}
            title="タブとペインの並びを切り替える"
            dot="workspace"
            onClick={() => O.openWorkspace(w.name)}
            onMenu={(e) =>
              menu(e, [
                { label: "開く", run: () => O.openWorkspace(w.name) },
                { label: "今の並びで上書き保存", run: () => st().updateSettings((x) => ({ workspaces: x.workspaces.map((y) => (y.name === w.name ? { ...y, session: sessionOfState(st()) } : y)) })) },
                null,
                { label: "ワークスペースを削除", danger: true, run: () => O.removeWorkspace(w.name) },
              ])
            }
          />
        ))}
      </div>
    ),
    cloud: show("cloud") && places.some((p) => p.kind === "cloud") && (
      <div className={`side-group${fold("cloud")}`}>
        <SideTitle id="cloud" label="クラウド" />
        {places.filter((p) => p.kind === "cloud").map((p) => (
          <SideItem key={p.path} label={p.name} title={p.path} dot="cloud" on={samePath(activePath, p.path)} drop={{ drop: "folder", path: p.path }} onClick={() => showFolder(p.path)} />
        ))}
      </div>
    ),
    volumes: show("volumes") && (
      <div className={`side-group${fold("volumes")}`}>
        <SideTitle id="volumes" label="場所" />
        {places.filter((p) => p.kind === "volume").map((p) => (
          <SideItem
            key={p.path}
            label={p.name}
            title={p.path}
            dot={remoteRoots.has(mountRoot(p.path) ?? "") ? "network" : "volume"}
            on={samePath(activePath, p.path)}
            drop={{ drop: "folder", path: p.path }}
            onClick={() => showFolder(p.path)}
            action={p.ejectable ? { label: "⏏", title: `${p.name} を取り出す`, run: () => void A.ejectVolume(p.path, p.name) } : undefined}
            onMenu={
              p.ejectable
                ? (e) =>
                    menu(e, [
                      { label: "開く", run: () => showFolder(p.path) },
                      null,
                      { label: "取り出す", run: () => void A.ejectVolume(p.path, p.name) },
                    ])
                : undefined
            }
          />
        ))}
      </div>
    ),
    tree: show("tree") && (
      <div className={`side-group${fold("tree")}`}>
        <SideTitle id="tree" label="フォルダ" />
        <FolderTree activePath={activePath} onOpen={showFolder} />
      </div>
    ),
    network: show("network") && (
      <div className={`side-group${fold("network")}`}>
        <SideTitle id="network" label="ネットワーク">
          <button className={`side-title-btn${scanning ? " spinning" : ""}`} title="LAN 内の NAS / サーバを探す" onClick={() => void rescan()}>↻</button>
        </SideTitle>
        {settings.servers.map((s, i) => (
          <SideItem
            key={s.url}
            label={s.name}
            title={s.url}
            dot="server"
            drop={{ drop: "server", index: i }}
            onMouseDown={(e) => beginDrag(e, () => ({ kind: "server", index: i, label: s.name }))}
            onClick={() => void A.connectTo(s.url)}
            onMenu={(e) =>
              menu(e, [
                { label: "接続して開く", run: () => void A.connectTo(s.url) },
                { label: "名前を変更…", run: () => A.renameServer(s.url) },
                { label: "アドレスを編集して接続…", run: () => A.connectDialog(s.url, s.url) },
                null,
                { label: "上へ移動", disabled: i === 0, run: () => A.moveServer(i, i - 1) },
                { label: "下へ移動", disabled: i === settings.servers.length - 1, run: () => A.moveServer(i, i + 2) },
                null,
                { label: "ネットワークから削除", danger: true, run: () => A.removeServer(s.url) },
              ])
            }
          />
        ))}
        {others.map((s) => (
          <SideItem
            key={s.url}
            label={s.name}
            title={`${s.url}（自動検出）`}
            dot="server"
            dim
            onClick={() => void A.connectTo(s.url)}
            onMenu={(e) =>
              menu(e, [
                { label: "接続して開く", run: () => void A.connectTo(s.url) },
                { label: "ネットワークに保存", run: () => st().updateSettings((x) => ({ servers: [...x.servers, s] })) },
              ])
            }
          />
        ))}
        <button className="side-item add" onClick={() => A.connectDialog()}>
          <span className="side-plus">+</span>
          <span className="side-label">サーバへ接続…</span>
        </button>
      </div>
    ),
  };

  return (
    <nav className="sidebar">
      {sidebarOrderOf(settings).map((id) => <Fragment key={id}>{groups[id]}</Fragment>)}
    </nav>
  );
}

/** Right-click on a heading: hide this group, or show hidden ones again. */
function sidebarMenu(e: React.MouseEvent, id: string) {
  e.preventDefault();
  e.stopPropagation();
  const st = useStore.getState();
  const hidden = st.settings.sidebarHidden;
  st.set({
    menu: {
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "上へ移動", disabled: sidebarOrderOf(st.settings)[0] === id, run: () => A.moveSidebarGroup(id, -1) },
        { label: "下へ移動", disabled: sidebarOrderOf(st.settings).at(-1) === id, run: () => A.moveSidebarGroup(id, 1) },
        null,
        { label: `「${SIDEBAR_GROUPS.find(([g]) => g === id)?.[1]}」を隠す`, run: () => A.hideSidebarGroup(id, true) },
        ...(hidden.length ? [null, ...SIDEBAR_GROUPS.filter(([g]) => hidden.includes(g)).map(([g, label]) => ({ label: `「${label}」を表示`, run: () => A.hideSidebarGroup(g, false) }))] : []),
        null,
        { label: "サイドバーの表示設定…", run: () => st.set({ settingsOpen: "appearance" }) },
      ],
    },
  });
}

/** A sidebar heading: click to fold the group away (remembered). */
function SideTitle({ id, label, children }: { id: string; label: string; children?: React.ReactNode }) {
  const collapsed = useStore((s) => s.settings.sidebarCollapsed.includes(id));
  const toggle = () => A.toggleSidebarFold(id);
  return (
    <div className="side-title" onContextMenu={(e) => sidebarMenu(e, id)}>
      <button className="side-fold" onClick={toggle} aria-expanded={!collapsed} title={collapsed ? "開く" : "たたむ"}>
        <span className={`side-chev${collapsed ? " closed" : ""}`} aria-hidden>›</span>
        {label}
      </button>
      {children}
    </div>
  );
}

/** Follows the mouse while dragging. */
export function DragGhost() {
  const drag = useStore((s) => s.drag);
  // Over a tab bar, the dragged tab itself shows where it goes.
  if (!drag || drag.inBar) return null;
  return (
    <div className={`drag-ghost${drag.ok ? "" : " no"}`} style={{ left: drag.x + 14, top: drag.y + 10 }}>
      {drag.op ? <span className={`drag-op ${drag.op}`}>{drag.op === "copy" ? "コピー" : "移動"}</span> : drag.ok && drag.copy && <span className="drag-plus">+</span>}
      {drag.onto && <span className="drag-onto">{drag.onto} ←</span>}
      {drag.label}
    </div>
  );
}

/** The item under the cursor of the active pane: what it is, how big, when it changed. */
function CursorInfo() {
  const info = useStore((s) => {
    if (!s.ready) return "";
    const t = s.tab();
    const e = visibleEntries(t, s.settings)[t.cursor];
    if (!e) return "";
    const size = e.isDir ? (t.dirSizes?.[e.path] !== undefined ? formatSize(e.size) : "フォルダ") : formatSize(e.size);
    return `${e.name}\u0000${size}\u0000${e.modified ? formatDate(e.modified) : ""}${e.isSymlink ? "\u0000エイリアス" : ""}`;
  });
  if (!info) return null;
  const [name, ...rest] = info.split("\u0000");
  return (
    <span className="cursor-info">
      <span className="cursor-name">{name}</span>
      {rest.filter(Boolean).map((r, i) => (
        <span key={i} className="cursor-meta">{r}</span>
      ))}
    </span>
  );
}

export function StatusBar() {
  const pending = useStore((s) => s.pendingKeys);
  const clipboard = useStore((s) => s.clipboard);
  const showHidden = useStore((s) => s.settings.showHidden);
  const showHints = useStore((s) => s.settings.statusHints);
  useStore((s) => s.settings.keymap); // re-render hints when shortcuts change
  const hint = (id: string, label: string) => {
    const k = keyOf(id);
    return k ? <span key={id}><kbd>{k}</kbd> {label}</span> : null;
  };
  return (
    <footer className="statusbar">
      {pending && <span className="mode pending">{formatBinding(pending)}</span>}
      {pending && <NextKeys pending={pending} />}
      {!pending && <CursorInfo />}
      {clipboard && (
        <span className="clip">
          {clipboard.mode === "copy" ? "コピー" : "切り取り"}: {clipboard.paths.length} 項目 — <kbd>{keyOf("paste")}</kbd> で貼り付け
        </span>
      )}
      {showHidden && <span className="clip">隠しファイル表示中</span>}
      {showHints && <span className="hints">
        {hint("down", "移動")}
        {hint("open", "開く")}
        {hint("mark", "マーク")}
        {hint("filter", "絞り込み")}
        {hint("nextpane", "ペイン")}
        {hint("palette", "コマンド")}
        {hint("shortcuts", "キー一覧")}
      </span>}
    </footer>
  );
}

/** While a key sequence is half typed (e.g. "g"), list what the next key does. */
function NextKeys({ pending }: { pending: string }) {
  const prefix = pending + " ";
  const next = allCommands().flatMap((c) =>
    bindingsOf(c.id)
      .filter((b) => b.startsWith(prefix))
      .map((b) => ({ key: formatBinding(b.slice(prefix.length)), title: c.title })),
  );
  return (
    <span className="next-keys">
      {next.map((n) => (
        <span key={n.key + n.title}>
          <kbd>{n.key}</kbd> {n.title}
        </span>
      ))}
      <span className="next-esc">Esc でキャンセル</span>
    </span>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  // (The Git screens press the last one with this key.)
  const inGit = useStore((s) => !!s.gitView || s.gitRepos);
  const last = toasts.filter((t) => t.action).at(-1)?.id;
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span>{t.text}</span>
          {t.action && (
            <button className="toast-action" onClick={() => { t.action!.run(); useStore.getState().dismissToast(t.id); }}>
              {t.action.label} {inGit && t.id === last && <kbd>z</kbd>}
            </button>
          )}
          {t.sticky && !t.action && <span className="spin" />}
          {t.sticky && t.action && (
            <button className="toast-x" onClick={() => useStore.getState().dismissToast(t.id)} aria-label="閉じる">×</button>
          )}
        </div>
      ))}
    </div>
  );
}

/** Subsequence match; lower score is better. */
function fuzzy(q: string, text: string): number | null {
  const t = text.toLowerCase();
  let pos = 0;
  let score = 0;
  for (const ch of q.toLowerCase()) {
    if (ch === " ") continue;
    const found = t.indexOf(ch, pos);
    if (found < 0) return null;
    score += found - pos;
    pos = found + 1;
  }
  return score;
}

const looksLikePath = (q: string) => /^(~|\/|[a-zA-Z]:[\\/]|\\\\|file:\/\/|smb:\/\/|afp:\/\/|nfs:\/\/|webdavs?:\/\/|davs?:\/\/|sftp:\/\/)/i.test(q);

interface PaletteItem {
  id: string;
  title: string;
  sub?: string;
  keys?: string;
  run: () => void;
  /** Jump list: remove the folder from the history (Shift+Delete). */
  onForget?: () => void;
  /** Heading it is listed under while nothing is typed. */
  group?: string;
}

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() || p;

/** Folders from the visit history, best first (the jump list). */
function jumpItems(): PaletteItem[] {
  const s = useStore.getState();
  const here = s.tab().path;
  return frecent()
    .filter((f) => !samePath(f.path, here))
    .map((f) => ({
      id: `jump:${f.path}`,
      title: baseName(f.path),
      sub: f.path,
      run: () => showFolder(f.path),
      onForget: () => forgetVisit(f.path),
    }));
}

export function Palette() {
  const open = useStore((s) => s.paletteOpen);
  const mode = useStore((s) => s.paletteMode);
  const frecencyOn = useStore((s) => s.settings.frecency);
  const [, bump] = useState(0);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const items = useMemo<PaletteItem[]>(() => {
    if (!open) return [];
    const s = useStore.getState();
    if (mode === "jump") {
      const list = jumpItems();
      if (!q.trim()) return list;
      // Name matches first, then the rest of the path.
      return list
        .map((c, i) => ({ c, i, score: fuzzy(q, c.title) ?? (fuzzy(q, c.sub ?? "") ?? Infinity) + 1000 }))
        .filter((x) => x.score !== Infinity)
        .sort((a, b) => a.score - b.score || a.i - b.i)
        .map((x) => x.c);
    }
    const all: PaletteItem[] = [
      ...allCommands().map((c) => ({ id: c.id, title: c.title, sub: c.category, keys: keyOf(c.id), run: c.run, group: c.category })),
      ...s.settings.favorites.map((f) => ({ id: `fav:${f.path}`, title: `お気に入り: ${f.group ? `${f.group.replace(/\//g, " › ")} › ` : ""}${f.name}`, sub: f.path, run: () => showFolder(f.path), group: "お気に入り" })),
      ...s.places.map((p) => ({ id: `place:${p.path}`, title: `移動: ${p.name}`, sub: p.path, run: () => showFolder(p.path), group: "場所" })),
      ...s.settings.servers.map((v) => ({ id: `srv:${v.url}`, title: `接続: ${v.name}`, sub: v.url, run: () => void A.connectTo(v.url), group: "ネットワーク" })),
      ...s.settings.workspaces.map((w) => ({ id: `ws:${w.name}`, title: `ワークスペース: ${w.name}`, sub: "タブとペインの並びを切り替える", run: () => O.openWorkspace(w.name), group: "ワークスペース" })),
      ...s.settings.savedSearches.map((q) => ({ id: `ss:${q.name}`, title: `保存した検索: ${q.name}`, sub: q.query, run: () => s.newTab(s.activePane, O.searchUrl({ ...q, title: q.name })), group: "保存した検索" })),
      ...s.settings.tagDefs.map((t) => ({ id: `tag:${t.name}`, title: `タグ: ${t.name}`, sub: "このタグの付いた項目を表示", run: () => s.newTab(s.activePane, O.tagUrl(t.name)), group: "タグ" })),
      ...(s.settings.frecency ? jumpItems().slice(0, 40).map((j) => ({ ...j, title: `よく行く: ${j.title}`, onForget: undefined, group: "よく行くフォルダ" })) : []),
    ];
    if (!q) {
      // Nothing typed: what was used lately first, then everything by kind.
      const byId = new Map(all.map((c) => [c.id, c]));
      const recent = s.settings.recentCommands.map((id) => byId.get(id)).filter((c): c is PaletteItem => !!c).slice(0, 6);
      const seen = new Set(recent.map((c) => c.id));
      const order = [...new Set(all.map((c) => c.group))];
      const rest = all.filter((c) => !seen.has(c.id)).sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
      return [...recent.map((c) => ({ ...c, group: "最近使った項目" })), ...rest];
    }
    const scored = all
      .map((c) => ({ c: { ...c, group: undefined }, score: fuzzy(q, `${c.title} ${c.sub ?? ""} ${c.id}`) }))
      .filter((x) => x.score !== null)
      .sort((a, b) => a.score! - b.score!)
      .map((x) => x.c);
    if (looksLikePath(q.trim())) {
      return [{ id: "goto-input", title: `移動: ${q.trim()}`, keys: "Enter", run: () => void A.goToPath(q) }, ...scored];
    }
    return scored;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, mode, bump]);

  useEffect(() => {
    if (open) { setQ(""); setSel(0); }
  }, [open, mode]);
  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-i="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  if (!open) return null;
  const close = () => useStore.getState().set({ paletteOpen: false });
  const run = (i: number) => {
    const item = items[i];
    close();
    if (!item) return;
    // Remembered for the top of the list next time (not the jump list: it has its own order).
    if (mode === "all" && item.id !== "goto-input") {
      useStore.getState().updateSettings((st) => ({ recentCommands: [item.id, ...st.recentCommands.filter((x) => x !== item.id)].slice(0, 12) }));
    }
    item.run();
  };

  return (
    <div className="overlay" onMouseDown={close}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          autoFocus
          className="palette-input"
          placeholder={mode === "jump" ? "よく行くフォルダ（名前の一部を入力）" : "コマンド、お気に入り、パス（~/ や C:\\ 、smb:// から）を入力"}
          value={q}
          spellCheck={false}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (composing(e)) return;
            const down = e.key === "ArrowDown" || (e.ctrlKey && e.key === "n");
            const up = e.key === "ArrowUp" || (e.ctrlKey && e.key === "p");
            const page = pageStep(e, listRef.current);
            if (page) { e.preventDefault(); setSel(stepIn(items.length, page)); }
            else if (down) { e.preventDefault(); setSel((s) => Math.min(s + 1, items.length - 1)); }
            else if (up) { e.preventDefault(); setSel((s) => Math.max(s - 1, 0)); }
            else if (e.key === "Enter") run(sel);
            else if (e.key === "Delete" && e.shiftKey && items[sel]?.onForget) {
              e.preventDefault();
              items[sel].onForget!();
              bump((n) => n + 1);
            }
            else if (e.key === "Escape") close();
          }}
        />
        <div className="palette-list" ref={listRef}>
          {items.map((c, i) => (
            <Fragment key={`${c.group ?? ""}:${c.id}`}>
              {c.group && c.group !== items[i - 1]?.group && <div className="palette-group">{c.group}</div>}
              <div data-i={i} className={`palette-item${i === sel ? " on" : ""}`} onMouseMove={(e) => mouseMoved(e) && setSel(i)} onClick={() => run(i)}>
                <span className="palette-title">
                  {c.title}
                  {c.sub && c.sub !== c.group && <span className="palette-sub">{c.sub}</span>}
                </span>
                {c.keys && <kbd>{c.keys}</kbd>}
              </div>
            </Fragment>
          ))}
          {items.length === 0 && (
            <div className="palette-empty">
              {mode === "jump" && !q
                ? frecencyOn
                  ? "まだ記録がありません。フォルダを開くと、よく行く順にここへ並びます"
                  : "「よく行くフォルダ」の記録はオフです（設定 → 機能）"
                : "該当するものはありません"}
            </div>
          )}
        </div>
        {mode === "jump" && items.length > 0 && (
          <div className="palette-foot">
            <kbd>Enter</kbd> 開く　<kbd>{isMac ? "⇧⌦" : "Shift+Delete"}</kbd> 記録から外す
          </div>
        )}
      </div>
    </div>
  );
}

export function ContextMenu() {
  const menu = useStore((s) => s.menu);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [sel, setSel] = useState(-1);
  // Trim separators at the ends and doubled ones.
  const items = (menu?.items ?? []).filter((it, i, all) => it || (i > 0 && i < all.length - 1 && all[i - 1]));

  // ↑ ↓ (j k) choose, Enter runs, Esc closes. Other keys go on to the shortcuts.
  useEffect(() => {
    if (!menu) return;
    const usable = items.flatMap((it, i) => (it && !it.disabled ? [i] : []));
    let at = menu.keyboard ? (usable[0] ?? -1) : -1;
    setSel(at);
    const move = (i: number | undefined) => {
      if (i === undefined) return;
      at = i;
      setSel(i);
      ref.current?.querySelector(`[data-i="${i}"]`)?.scrollIntoView({ block: "nearest" });
    };
    const onKey = (e: KeyboardEvent) => {
      if (composing(e)) return;
      const plain = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
      const k = usable.indexOf(at);
      if (!plain) return;
      if (e.key === "ArrowDown" || e.key === "j") move(usable[(k + 1) % usable.length]);
      else if (e.key === "ArrowUp" || e.key === "k") move(usable[k <= 0 ? usable.length - 1 : k - 1]);
      else if (e.key === "Home") move(usable[0]);
      else if (e.key === "End") move(usable.at(-1));
      else if (e.key === "Escape") useStore.getState().set({ menu: null });
      else if (e.key === "Enter" && at >= 0) {
        useStore.getState().set({ menu: null });
        items[at]?.run();
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const el = ref.current!;
    setPos({
      x: Math.max(4, Math.min(menu.x, window.innerWidth - el.offsetWidth - 8)),
      y: Math.max(4, Math.min(menu.y, window.innerHeight - el.offsetHeight - 8)),
    });
    const close = () => useStore.getState().set({ menu: null });
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  if (!menu) return null;
  return (
    <div ref={ref} className="ctxmenu" style={{ left: pos.x, top: pos.y }} onMouseDown={(e) => e.stopPropagation()}>
      {items.map((it, i) =>
        it ? (
          <button
            key={i}
            data-i={i}
            className={`${it.danger ? "danger" : ""}${i === sel ? " sel" : ""}`}
            disabled={it.disabled}
            onClick={() => { useStore.getState().set({ menu: null }); it.run(); }}
          >
            <span className="ctx-label">
              {it.color && <span className="tag-dot" style={{ background: it.color }} />}
              {it.label}
            </span>
            {it.cmd && keyOf(it.cmd) && <kbd>{keyOf(it.cmd)}</kbd>}
          </button>
        ) : (
          <hr key={i} />
        ),
      )}
    </div>
  );
}

export function DialogView() {
  const dialog = useStore((s) => s.dialog);
  const [value, setValue] = useState("");
  const [checked, setChecked] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!dialog) return;
    setValue(dialog.input?.value ?? "");
    setChecked(dialog.checkbox?.checked ?? false);
    setTimeout(() => (dialog.input ? inputRef.current?.select() : okRef.current?.focus()), 0);
  }, [dialog]);

  if (!dialog) return null;
  const close = () => {
    useStore.getState().set({ dialog: null });
    dialog.onCancel?.();
  };
  const ok = () => {
    useStore.getState().set({ dialog: null });
    dialog.onConfirm(value, checked);
  };
  return (
    <div className="overlay center asking" onMouseDown={close}>
      <div
        className={`dialog${dialog.output !== undefined ? " wide" : ""}`}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (composing(e)) return;
          // Handled here only: Esc mustn't also close the settings (or anything else) behind.
          if (e.key === "Escape" || e.key === "Enter") e.stopPropagation();
          if (e.key === "Escape") close();
          if (e.key === "Enter") ok();
        }}
      >
        <h3>{dialog.title}</h3>
        {dialog.message && <p>{dialog.message}</p>}
        {dialog.output !== undefined && <pre className="dialog-output">{dialog.output}</pre>}
        {dialog.input && (
          <>
            <input ref={inputRef} className="text-input" type={dialog.password ? "password" : "text"} value={value} placeholder={dialog.input.placeholder} spellCheck={false} onChange={(e) => setValue(e.target.value)} />
            {dialog.input.hint && <div className="dialog-hint">{dialog.input.hint}</div>}
          </>
        )}
        {dialog.checkbox && (
          <label className="check">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            {dialog.checkbox.label}
          </label>
        )}
        <div className="dialog-buttons">
          {dialog.output === undefined && <button className="btn" onClick={close}>キャンセル</button>}
          <button ref={okRef} className={`btn ${dialog.danger ? "danger" : "primary"}`} onClick={ok}>{dialog.confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}
