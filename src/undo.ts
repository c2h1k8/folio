import { errText } from "./api";
import { useStore } from "./store";

interface Op {
  /** "移動", "名前の変更"… shown in the toast after undoing. */
  label: string;
  undo: () => Promise<void>;
}

const stack: Op[] = [];

/** Remember how to take back an operation that just succeeded. */
export function recordUndo(label: string, undo: () => Promise<void>): Op {
  const op = { label, undo };
  stack.push(op);
  if (stack.length > 50) stack.shift();
  return op;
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
  await run(op);
}

export async function undoLast() {
  const s = useStore.getState();
  const op = stack.pop();
  if (!op) return s.toast({ kind: "info", text: "元に戻せる操作はありません" });
  await run(op);
}

async function run(op: Op) {
  const s = useStore.getState();
  try {
    await op.undo();
    s.toast({ kind: "success", text: `元に戻しました: ${op.label}` });
  } catch (e) {
    s.toast({ kind: "error", text: `元に戻せませんでした（${op.label}）: ${errText(e)}` });
  }
  // Whatever changed, the folders on screen show it.
  for (const p of s.panes) void s.refresh(p.tabs[p.active].id);
}
