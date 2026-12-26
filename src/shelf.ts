/** Shelves: files gathered from different folders, without moving them (folio://shelf?name=…). */
import { listen } from "@tauri-apps/api/event";
import { create } from "zustand";
import * as A from "./actions";
import { api, errText } from "./api";
import { isSftp } from "./sftp";
import { useStore } from "./store";
import type { MenuItemDef } from "./types";
import { recordUndo, undoButton } from "./undo";

const S = () => useStore.getState();
export interface Shelf {
  name: string;
  paths: string[];
}
const DEFAULT_NAME = "置き場";
const FLAG = "folio://shelf?";

export const useShelves = create<{ list: Shelf[] }>(() => ({ list: [{ name: DEFAULT_NAME, paths: [] }] }));

export const shelfUrl = (name: string) => FLAG + new URLSearchParams({ name });
/** The shelf a tab shows; null for anything else. */
export const shelfName = (path: string) => (path.startsWith(FLAG) ? new URLSearchParams(path.slice(FLAG.length)).get("name") : null);

async function reload() {
  const list = await api.shelfList().catch((e) => {
    S().toast({ kind: "error", text: errText(e) });
    return null;
  });
  if (list) useShelves.setState({ list: list.length ? list : [{ name: DEFAULT_NAME, paths: [] }] });
}

/** Reads the shelves now and whenever they change (also by a move or rename). */
export function watchShelves() {
  void reload();
  return listen("shelf-changed", () => {
    void reload();
    for (const p of S().panes) for (const t of p.tabs) if (t.listing && shelfName(t.path)) void S().refresh(t.id);
  });
}

/** The shelf the keys work on: the one on screen, or the one used last. */
let last = localStorage.getItem("folio.shelf") ?? "";
function currentShelf(): string {
  const shown = shelfName(S().tab().path);
  const { list } = useShelves.getState();
  return shown ?? (list.some((s) => s.name === last) ? last : list[0].name);
}
const use = (name: string) => localStorage.setItem("folio.shelf", (last = name));

const fail = (e: unknown) => void S().toast({ kind: "error", text: errText(e) });

export async function addToShelf(name: string, paths: string[]) {
  const ok = paths.filter((p) => !p.startsWith("folio://") && !isSftp(p) && !/\.zip[\\/]/i.test(p));
  if (!ok.length) return void S().toast({ kind: "info", text: paths.length ? "この PC やネットワーク上のファイルを入れられます" : "項目を選んでから使ってください" });
  try {
    const added = await api.shelfAdd(name, ok);
    use(name);
    if (!added.length) return void S().toast({ kind: "info", text: `すでに「${name}」に入っています` });
    const op = recordUndo("置き場に入れる", async () => void (await api.shelfRemove(name, added)), async () => void (await api.shelfAdd(name, added)));
    S().toast({ kind: "success", text: `${added.length} 項目を「${name}」に入れました（ファイルは元の場所のままです）`, action: undoButton(op) });
  } catch (e) {
    fail(e);
  }
}

async function takeOff(name: string, paths: string[]) {
  try {
    const gone = await api.shelfRemove(name, paths);
    if (!gone.length) return;
    const op = recordUndo("置き場から外す", async () => void (await api.shelfAdd(name, gone)), async () => void (await api.shelfRemove(name, gone)));
    S().toast({ kind: "success", text: `${gone.length} 項目を「${name}」から外しました（ファイルは消えません）`, action: undoButton(op) });
  } catch (e) {
    fail(e);
  }
}

/** y y: the selected items onto the shelf used last; on to the next item, as marking does. */
export function collect() {
  const { tab } = A.current();
  if (shelfName(tab.path)) return void S().toast({ kind: "info", text: "置き場の中です。別の置き場へは「置き場を選んで入れる」を使います" });
  const paths = A.selection();
  const one = !tab.marked.length;
  void addToShelf(currentShelf(), paths);
  if (one) A.moveCursor(1);
  else A.clearMarks();
}

export function openShelf(name = currentShelf()) {
  use(name);
  void S().navigate(S().activePane, shelfUrl(name));
}

/** Selected items off the shelf on screen. */
export function removeSelected() {
  const name = shelfName(S().tab().path);
  if (!name) return void S().toast({ kind: "info", text: "置き場を開いてから使ってください" });
  const paths = A.selection();
  A.clearMarks();
  if (paths.length) void takeOff(name, paths);
}

export function emptyShelf(name = currentShelf()) {
  const paths = useShelves.getState().list.find((s) => s.name === name)?.paths ?? [];
  if (!paths.length) return void S().toast({ kind: "info", text: `「${name}」は空です` });
  void takeOff(name, paths);
}

/** Copies or moves everything on the shelf into the folder on screen. */
export async function putHere(move: boolean, name = currentShelf()) {
  const dest = A.realFolder();
  if (!dest) return;
  const paths = useShelves.getState().list.find((s) => s.name === name)?.paths ?? [];
  if (!paths.length) return void S().toast({ kind: "info", text: `「${name}」は空です` });
  await A.dropInto(paths, dest, move);
}

function askName(title: string, value: string, label: string, onName: (name: string) => void) {
  S().set({ dialog: { title, input: { value, placeholder: "例: 提出するもの" }, confirmLabel: label, onConfirm: (v) => v.trim() && onName(v.trim()) } });
}

export function newShelf(paths: string[] = []) {
  askName("新しい置き場", "", "作成", (name) => {
    if (useShelves.getState().list.some((s) => s.name === name && s.paths.length)) return void S().toast({ kind: "info", text: "同じ名前の置き場があります" });
    if (paths.length) return void addToShelf(name, paths);
    void api.shelfAdd(name, []).then(() => use(name), fail);
  });
}

/** y t: choose which shelf. */
export function collectTo(x = innerWidth / 2 - 120, y = innerHeight / 3) {
  const paths = A.selection();
  if (!paths.length) return void S().toast({ kind: "info", text: "項目を選んでから使ってください" });
  S().set({
    menu: {
      x, y, keyboard: true,
      items: [...useShelves.getState().list.map((s) => ({ label: `${s.name}（${s.paths.length}）`, run: () => void addToShelf(s.name, paths) })), null, { label: "新しい置き場…", run: () => newShelf(paths) }],
    },
  });
}

export function shelfMenu(name: string): (MenuItemDef | null)[] {
  return [
    { label: "開く", run: () => openShelf(name) },
    { label: "中身をすべて、今のフォルダへコピー", run: () => void putHere(false, name) },
    { label: "中身をすべて、今のフォルダへ移動", run: () => void putHere(true, name) },
    null,
    { label: "名前を変更…", run: () => askName("置き場の名前を変更", name, "変更", (to) => void api.shelfRename(name, to).then(() => { use(to); retitle(name, to); }, fail)) },
    { label: "空にする（ファイルは消えません）", run: () => emptyShelf(name) },
    { label: "置き場を削除（ファイルは消えません）", danger: true, run: () => void removeShelf(name) },
  ];
}

/** Tabs showing a renamed shelf go on showing it. */
function retitle(name: string, to: string) {
  S().panes.forEach((p, i) => shelfName(p.tabs[p.active].path) === name && void S().navigate(i, shelfUrl(to), { here: true }));
}

async function removeShelf(name: string) {
  const paths = useShelves.getState().list.find((s) => s.name === name)?.paths ?? [];
  try {
    await api.shelfDelete(name);
    const op = recordUndo("置き場の削除", async () => void (await api.shelfAdd(name, paths)), () => api.shelfDelete(name));
    S().toast({ kind: "success", text: `置き場「${name}」を削除しました`, action: undoButton(op) });
  } catch (e) {
    fail(e);
  }
}
