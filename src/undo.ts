import { errText } from "./api";
import { useStore } from "./store";

interface Op {
  /** "移動", "名前の変更"… shown in the toast after undoing. */
  label: string;
  undo: () => Promise<void>;
}

const stack: Op[] = [];

/** Remember how to take back an operation that just succeeded. */
export function recordUndo(label: string, undo: () => Promise<void>) {
  stack.push({ label, undo });
  if (stack.length > 50) stack.shift();
}

export async function undoLast() {
  const s = useStore.getState();
  const op = stack.pop();
  if (!op) return s.toast({ kind: "info", text: "元に戻せる操作はありません" });
  try {
    await op.undo();
    s.toast({ kind: "success", text: `元に戻しました: ${op.label}` });
  } catch (e) {
    s.toast({ kind: "error", text: `元に戻せませんでした（${op.label}）: ${errText(e)}` });
  }
  // Whatever changed, the folders on screen show it.
  for (const p of s.panes) void s.refresh(p.tabs[p.active].id);
}
