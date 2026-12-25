export const isMac = navigator.userAgent.includes("Mac");
export const isWindows = navigator.userAgent.includes("Windows");
/** Cmd on macOS, Ctrl elsewhere. */
export const mod = (e: { metaKey: boolean; ctrlKey: boolean }) => (isMac ? e.metaKey : e.ctrlKey);
export const modLabel = isMac ? "⌘" : "Ctrl+";
export const sep = isMac ? "/" : navigator.userAgent.includes("Windows") ? "\\" : "/";
export const join = (dir: string, name: string) => (dir.endsWith("/") || dir.endsWith("\\") ? dir + name : dir + sep + name);

/** For telling whether two paths are the same item: Windows ignores upper / lower case (servers don't). */
export const pathKey = (p: string) => (isWindows && !/^(sftp|folio):/i.test(p) ? p.toLowerCase() : p);

/**
 * True while the IME (Japanese input etc.) is converting, including the Enter that confirms the
 * conversion. WebKit (macOS) reports that Enter with isComposing = false but keyCode 229.
 */
export const composing = (e: KeyboardEvent | { nativeEvent: KeyboardEvent }) => {
  const ev = "nativeEvent" in e ? e.nativeEvent : e;
  return ev.isComposing || ev.keyCode === 229;
};

/**
 * PageUp / PageDown in a list whose selected row has the class "on": how many rows to move
 * (0 for any other key). One row of the old page stays in view.
 */
export function pageStep(e: { key: string }, list: HTMLElement | null): number {
  if ((e.key !== "PageDown" && e.key !== "PageUp") || !list) return 0;
  const row = list.querySelector<HTMLElement>(".on")?.offsetHeight || 40;
  const n = Math.max(1, Math.floor(list.clientHeight / row) - 1);
  return e.key === "PageDown" ? n : -n;
}

/**
 * → and ← in a search box above a list of folders: "in" with the caret at the end of the text,
 * "out" when the box is empty. Anywhere else they move the caret as usual.
 */
export function sideways(e: { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }, box: HTMLInputElement | null): "in" | "out" | null {
  if (!box || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.key === "ArrowRight" && box.selectionStart === box.value.length) return "in";
  return e.key === "ArrowLeft" && !box.value ? "out" : null;
}

/** Moves a selection by `by` rows, stopping at the ends. */
export const stepIn = (length: number, by: number) => (i: number) => Math.max(0, Math.min(Math.min(i, length - 1) + by, length - 1));

/** False for the mouse events sent when a list scrolls under a mouse that isn't moving. */
export const mouseMoved = (e: { movementX: number; movementY: number }) => e.movementX !== 0 || e.movementY !== 0;

/** Binding notation → Tauri accelerator for global shortcuts ("alt+space" → "Alt+Space"). */
export function toAccelerator(binding: string): string {
  if (!binding) return "";
  const names: Record<string, string> = { mod: "CommandOrControl", ctrl: "Control", alt: "Alt", shift: "Shift", meta: "Super" };
  const keyNames: Record<string, string> = { space: "Space", enter: "Enter", tab: "Tab", escape: "Escape", up: "Up", down: "Down", left: "Left", right: "Right" };
  const parts = binding.split(" ")[0].split("+");
  const key = parts.pop()!;
  return [...parts.map((m) => names[m] ?? m), keyNames[key] ?? key.toUpperCase()].join("+");
}
