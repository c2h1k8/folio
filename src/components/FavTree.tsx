/**
 * Favorites in the sidebar, in folders like browser bookmarks. A favorite's `group` is a path of
 * folder names ("仕事/顧客"); `favoriteGroups` keeps folder order and empty folders.
 */
import * as A from "../actions";
import { beginDrag, dragJustEnded } from "../dnd";
import { useStore, samePath } from "../store";
import type { Favorite, MenuItemDef } from "../types";
import { PlaceIcon } from "./Icon";

interface Node {
  path: string;
  name: string;
  children: Node[];
  items: { fav: Favorite; index: number }[];
}

/** Folder tree from the group paths (parents are created for nested names). */
export function favTree(favs: Favorite[], groups: string[]): Node {
  const root: Node = { path: "", name: "", children: [], items: [] };
  const nodes = new Map<string, Node>([["", root]]);
  const ensure = (path: string): Node => {
    const hit = nodes.get(path);
    if (hit) return hit;
    const cut = path.lastIndexOf("/");
    const parent = ensure(cut < 0 ? "" : path.slice(0, cut));
    const node: Node = { path, name: path.slice(cut + 1), children: [], items: [] };
    parent.children.push(node);
    nodes.set(path, node);
    return node;
  };
  groups.forEach(ensure);
  favs.forEach((fav, index) => ensure(fav.group ?? "").items.push({ fav, index }));
  return root;
}

const menu = (e: React.MouseEvent, items: (MenuItemDef | null)[]) => {
  e.preventDefault();
  e.stopPropagation();
  useStore.getState().set({ menu: { x: e.clientX, y: e.clientY, items } });
};

export function FavTree({ activePath, onOpen }: { activePath: string; onOpen: (path: string) => void }) {
  const favs = useStore((s) => s.settings.favorites);
  const groups = useStore((s) => s.settings.favoriteGroups);
  const collapsed = useStore((s) => s.settings.sidebarCollapsed);
  const root = favTree(favs, groups);

  const renderNode = (n: Node, depth: number): React.ReactNode => (
    <>
      {n.children.map((c) => {
        const closed = collapsed.includes(`fg:${c.path}`);
        return (
          <div key={`g:${c.path}`}>
            <button
              className="side-item fav-group"
              style={{ paddingLeft: 10 + depth * 14 }}
              title={c.path}
              data-drop="favgroup"
              data-group={c.path}
              onClick={() => !dragJustEnded() && A.toggleSidebarFold(`fg:${c.path}`)}
              onContextMenu={(e) =>
                menu(e, [
                  { label: "フォルダを作成…", run: () => A.newFavoriteGroup(c.path) },
                  { label: "名前を変更…", run: () => A.renameFavoriteGroup(c.path) },
                  null,
                  { label: "フォルダを削除（中身は一つ上へ）", danger: true, run: () => A.removeFavoriteGroup(c.path) },
                ])
              }
            >
              <span className={`side-chev${closed ? " closed" : ""}`} aria-hidden>›</span>
              <PlaceIcon kind="favfolder" />
              <span className="side-label">{c.name}</span>
              <span className="side-count">{countIn(c)}</span>
            </button>
            {!closed && renderNode(c, depth + 1)}
          </div>
        );
      })}
      {n.items.map(({ fav: f, index: i }) => (
        <button
          key={f.path}
          className={`side-item${samePath(activePath, f.path) ? " on" : ""}`}
          style={{ paddingLeft: 10 + depth * 14 + (depth ? 12 : 0) }}
          title={f.path}
          data-drop="fav"
          data-index={i}
          onMouseDown={(e) => beginDrag(e, () => ({ kind: "fav", index: i, label: f.name }))}
          onClick={() => !dragJustEnded() && onOpen(f.path)}
          onContextMenu={(e) =>
            menu(e, [
              { label: "開く", run: () => onOpen(f.path) },
              { label: "新しいタブで開く", run: () => useStore.getState().newTab(useStore.getState().activePane, f.path) },
              null,
              { label: "名前を変更", run: () => A.renameFavorite(f.path) },
              { label: "フォルダへ移動…", run: () => A.pickFavoriteGroup(f.path, e.clientX, e.clientY) },
              { label: "フォルダを作成…", run: () => A.newFavoriteGroup(f.group ?? "") },
              { label: "上へ移動", disabled: n.items[0].index === i, run: () => A.moveFavorite(i, n.items[n.items.findIndex((x) => x.index === i) - 1].index) },
              { label: "下へ移動", disabled: n.items.at(-1)!.index === i, run: () => A.moveFavorite(i, n.items[n.items.findIndex((x) => x.index === i) + 1].index + 1) },
              null,
              { label: "お気に入りから削除", danger: true, run: () => A.removeFavorite(f.path) },
            ])
          }
        >
          <PlaceIcon kind="fav" />
          <span className="side-label">{f.name}</span>
        </button>
      ))}
    </>
  );
  return <>{renderNode(root, 0)}</>;
}

const countIn = (n: Node): number => n.items.length + n.children.reduce((s, c) => s + countIn(c), 0);
