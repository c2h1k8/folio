/** Operations that can be taken back. Kept as data (history.json), so they outlive a restart. */
import { create } from "zustand";
import { api, errText, type Attrs, type Trashed } from "./api";
import { runJob } from "./jobs";
import { useStore } from "./store";
import type { TagDef } from "./types";
import { formatDate } from "./view";

export type Pair = { from: string; to: string };
export type Step =
  /** Moved to exact places. `job`: with progress, also between disks. */
  | { t: "move"; pairs: Pair[]; job: boolean }
  /** Renamed in place (full paths). */
  | { t: "rename"; pairs: Pair[] }
  /** Made on this computer: undo puts them in the trash. */
  | { t: "create"; paths: string[]; trashed?: Trashed[] }
  | { t: "trash"; paths: string[]; trashed: Trashed[] }
  | { t: "tag"; paths: string[]; tag: TagDef; on: boolean }
  | { t: "shelf"; name: string; paths: string[]; on: boolean }
  | { t: "shelfDelete"; name: string; paths: string[] }
  /** Dates and attributes: `items` are what to put back (or do again). */
  | { t: "attrs"; paths: string[]; items: Attrs[] }
  | { t: "sftpRename"; pairs: Pair[] }
  /** Made on a server: undo deletes them for good, so it can't be done again. */
  | { t: "sftpCreate"; paths: string[] };

export interface Op {
  id: string;
  /** "移動", "名前の変更"… */
  label: string;
  at: number;
  steps: Step[];
}

const MAX = 200;
/** Paths kept in the file, over all operations. */
const MAX_PATHS = 20_000;

/** `undone`: what was taken back, to do again. A new operation empties it. */
export const useHistory = create<{ stack: Op[]; undone: Op[] }>(() => ({ stack: [], undone: [] }));
/** Operations from before this start: asked about before they are taken back. */
const earlier = new Set<string>();
/** Run in this session only, when an operation is taken back. */
const onUndo = new Map<string, () => void>();

const nameOf = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const folderOf = (p: string) => p.replace(/[\\/][^\\/]*$/, "") || p;
const flip = (pairs: Pair[]) => pairs.map(({ from, to }) => ({ from: to, to: from }));
const sizeOf = (op: Op) => op.steps.reduce((n, s) => n + ("pairs" in s ? s.pairs.length : s.paths.length), 0);

export async function loadHistory() {
  try {
    const raw = JSON.parse((await api.loadJson("history")) ?? "null") as { stack?: Op[]; undone?: Op[] } | null;
    const stack = raw?.stack ?? [];
    const undone = raw?.undone ?? [];
    [...stack, ...undone].forEach((o) => earlier.add(o.id));
    useHistory.setState((s) => ({ stack: [...stack, ...s.stack], undone: s.stack.length ? s.undone : undone }));
  } catch (e) {
    console.warn("history", e);
  }
}

let saving: Promise<unknown> = Promise.resolve();
function update(f: (s: { stack: Op[]; undone: Op[] }) => { stack?: Op[]; undone?: Op[] }) {
  useHistory.setState(f);
  saving = saving.then(() => {
    const { stack, undone } = useHistory.getState();
    let room = MAX_PATHS;
    const kept: Op[] = [];
    // (Undoing what was made on a server deletes it for good: not something to offer days later.)
    for (const op of [...stack].reverse()) {
      if (op.steps.some((x) => x.t === "sftpCreate")) continue;
      if ((room -= sizeOf(op)) < 0) break;
      kept.unshift(op);
    }
    return api.saveJson("history", JSON.stringify({ stack: kept, undone: undone.slice(-50) })).catch((e) => console.warn("history", e));
  });
}

/** Remember an operation that just succeeded. `back` runs when it is taken back. */
export function recordUndo(label: string, steps: Step[], back?: () => void): Op {
  const op: Op = { id: crypto.randomUUID(), label, at: Date.now(), steps };
  if (back) onUndo.set(op.id, back);
  update((s) => ({ stack: [...s.stack, op].slice(-MAX), undone: [] }));
  return op;
}

/** An operation that made new items on this computer: undo puts them in the trash, redo takes them out. */
export function recordCreated(label: string, paths: string[]): Op {
  // (Copies are noted where they are made, with what they are copies of.)
  if (label !== "コピー") void api.noteCreated(paths, label).catch(() => {});
  return recordUndo(label, [{ t: "create", paths }]);
}

/** A "元に戻す" button for the toast that reports `op`: it takes back that operation (even when
 * others came after it), once. */
export function undoButton(op: Op) {
  return { label: "元に戻す", run: () => void undoOp(op.id) };
}

export async function undoOp(id: string) {
  const op = useHistory.getState().stack.find((o) => o.id === id);
  if (!op) return void useStore.getState().toast({ kind: "info", text: "この操作はもう元に戻せません" });
  await undo(op);
}

export async function undoLast() {
  const s = useStore.getState();
  const op = useHistory.getState().stack.at(-1);
  if (!op) return void s.toast({ kind: "info", text: "元に戻せる操作はありません" });
  if (!earlier.has(op.id)) return undo(op);
  // Days may have passed: say what it is first.
  s.set({ dialog: { title: "前に行った操作を元に戻しますか？", message: `${op.label}（${formatDate(op.at)}）\n${describe(op)}`, confirmLabel: "元に戻す", onConfirm: () => void undoOp(op.id) } });
}

export async function redoLast() {
  const op = useHistory.getState().undone.at(-1);
  if (!op) return void useStore.getState().toast({ kind: "info", text: "やり直せる操作はありません" });
  update((s) => ({ undone: s.undone.filter((o) => o.id !== op.id) }));
  const steps = await run(op, false);
  if (steps) update((s) => ({ stack: [...s.stack, { ...op, steps }] }));
}

async function undo(op: Op) {
  update((s) => ({ stack: s.stack.filter((o) => o.id !== op.id) }));
  onUndo.get(op.id)?.();
  const steps = await run(op, true);
  if (!steps) return;
  // One that can't be done again also ends the ones after it, which may have built on it.
  const again = !steps.some((s) => s.t === "sftpCreate");
  update((s) => ({ undone: again ? [...s.undone, { ...op, steps }] : [] }));
}

/** Takes back (or does again) every step; returns them as they are now, or null when it failed. */
async function run(op: Op, back: boolean): Promise<Step[] | null> {
  const s = useStore.getState();
  let out: Step[] | null = null;
  try {
    const done: Step[] = [];
    for (const step of back ? [...op.steps].reverse() : op.steps) done.push(await apply(step, back, op.label));
    out = back ? done.reverse() : done;
    s.toast({ kind: "success", text: `${back ? "元に戻しました" : "やり直しました"}: ${op.label}` });
  } catch (e) {
    s.toast({ kind: "error", text: `${back ? "元に戻せませんでした" : "やり直せませんでした"}（${op.label}）: ${errText(e)}` });
  }
  // Whatever changed, the folders on screen show it.
  for (const p of s.panes) void s.refresh(p.tabs[p.active].id);
  return out;
}

async function apply(step: Step, back: boolean, label: string): Promise<Step> {
  switch (step.t) {
    case "move": {
      const pairs = back ? flip(step.pairs) : step.pairs;
      if (step.job) {
        const r = await runJob(`${label}を${back ? "元に戻す" : "やり直す"}`, () => api.jobRestore(pairs));
        if (r.error) throw r.error;
      } else await api.moveToPaths(pairs);
      return step;
    }
    case "rename":
      await api.renameBatch((back ? flip(step.pairs) : step.pairs).map(({ from, to }) => ({ from, to: nameOf(to) })));
      return step;
    case "sftpRename":
      for (const { from, to } of back ? flip(step.pairs) : step.pairs) await api.sftpRename(from, nameOf(to));
      return step;
    case "create":
      if (back) return { ...step, trashed: await api.trashPaths(step.paths) };
      await api.untrash(step.trashed ?? []);
      return step;
    case "trash":
      if (!back) return { ...step, trashed: await api.trashPaths(step.paths) };
      await api.untrash(step.trashed);
      return step;
    case "tag":
      await api.setTag(step.paths, step.tag, step.on !== back);
      return step;
    case "shelf":
      await (step.on !== back ? api.shelfAdd(step.name, step.paths) : api.shelfRemove(step.name, step.paths));
      return step;
    case "shelfDelete":
      await (back ? api.shelfAdd(step.name, step.paths) : api.shelfDelete(step.name));
      return step;
    case "attrs": {
      const r = await api.attrsPut(step.items);
      if (r.failed.length && !r.before.length) throw r.failed[0];
      return { ...step, items: r.before.reverse() };
    }
    case "sftpCreate":
      await api.sftpRemove(step.paths);
      return step;
  }
}

/** What an operation did, in a line: "a.txt、b.txt ほか 3 項目 → 経理". */
export function describe(op: Op): string {
  const names: string[] = [];
  let to = "";
  for (const s of op.steps) {
    if (s.t === "rename" || s.t === "sftpRename") names.push(...s.pairs.map((p) => `${nameOf(p.from)} → ${nameOf(p.to)}`));
    else if (s.t === "move") {
      names.push(...s.pairs.map((p) => nameOf(p.from)));
      if (s.pairs.length) to = ` → ${nameOf(folderOf(s.pairs[0].to))}`;
    } else {
      names.push(...s.paths.map(nameOf));
      if (s.t === "create" && s.paths.length) to = ` → ${nameOf(folderOf(s.paths[0]))}`;
      if (s.t === "tag") to = `（${s.tag.name}）`;
      if (s.t === "shelf" || s.t === "shelfDelete") to = `（${s.name}）`;
    }
  }
  return names.slice(0, 3).join("、") + (names.length > 3 ? ` ほか ${names.length - 3} 項目` : "") + to;
}
