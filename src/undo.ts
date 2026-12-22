import { api, errText } from "./api";
import { useStore } from "./store";

interface Op {
  /** "移動", "名前の変更"… shown in the toast after undoing. */
  label: string;
  undo: () => Promise<void>;
  /** Does it again after an undo. Missing when it can't be (something was deleted on a server). */
  redo?: () => Promise<void>;
}

const stack: Op[] = [];
/** What was undone, to do again. A new operation empties it. */
let undone: Op[] = [];

const push = (op: Op) => {
  stack.push(op);
  if (stack.length > 50) stack.shift();
};

/** Remember how to take back an operation that just succeeded (and how to do it again). */
export function recordUndo(label: string, undo: () => Promise<void>, redo?: () => Promise<void>): Op {
  const op = { label, undo, redo };
  push(op);
  undone = [];
  return op;
}

/** An operation that made new items on this computer: undo puts them in the trash, redo takes them out. */
export function recordCreated(label: string, paths: string[]): Op {
  let items: Awaited<ReturnType<typeof api.trashPaths>> = [];
  return recordUndo(
    label,
    async () => void (items = await api.trashPaths(paths)),
    () => api.untrash(items),
  );
}

/** A "元に戻す" button for the toast that reports `op`: it takes back that operation (even when
 * others came after it), once. */
export function undoButton(op: Op) {
  return { label: "元に戻す", run: () => void undoOp(op) };
}

async function undoOp(op: Op) {
  const i = stack.lastIndexOf(op);
  if (i < 0) return useStore.getState().toast({ kind: "info", text: "この操作はもう元に戻せません" });
  stack.splice(i, 1);
  await undo(op);
}

export async function undoLast() {
  const op = stack.pop();
  if (!op) return useStore.getState().toast({ kind: "info", text: "元に戻せる操作はありません" });
  await undo(op);
}

export async function redoLast() {
  const op = undone.pop();
  if (!op) return useStore.getState().toast({ kind: "info", text: "やり直せる操作はありません" });
  if (await run(op.label, op.redo!, "やり直しました", "やり直せませんでした")) push(op);
}

async function undo(op: Op) {
  if (!(await run(op.label, op.undo, "元に戻しました", "元に戻せませんでした"))) return;
  // One that can't be done again also ends the ones after it, which may have built on it.
  if (op.redo) undone.push(op);
  else undone = [];
}

async function run(label: string, f: () => Promise<void>, ok: string, failed: string): Promise<boolean> {
  const s = useStore.getState();
  let done = true;
  try {
    await f();
    s.toast({ kind: "success", text: `${ok}: ${label}` });
  } catch (e) {
    done = false;
    s.toast({ kind: "error", text: `${failed}（${label}）: ${errText(e)}` });
  }
  // Whatever changed, the folders on screen show it.
  for (const p of s.panes) void s.refresh(p.tabs[p.active].id);
  return done;
}
