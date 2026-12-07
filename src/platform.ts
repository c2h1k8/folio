export const isMac = navigator.userAgent.includes("Mac");
export const isWindows = navigator.userAgent.includes("Windows");
/** Cmd on macOS, Ctrl elsewhere. */
export const mod = (e: { metaKey: boolean; ctrlKey: boolean }) => (isMac ? e.metaKey : e.ctrlKey);
export const modLabel = isMac ? "⌘" : "Ctrl+";
export const sep = isMac ? "/" : navigator.userAgent.includes("Windows") ? "\\" : "/";
export const join = (dir: string, name: string) => (dir.endsWith("/") || dir.endsWith("\\") ? dir + name : dir + sep + name);

/**
 * True while the IME (Japanese input etc.) is converting, including the Enter that confirms the
 * conversion. WebKit (macOS) reports that Enter with isComposing = false but keyCode 229.
 */
export const composing = (e: KeyboardEvent | { nativeEvent: KeyboardEvent }) => {
  const ev = "nativeEvent" in e ? e.nativeEvent : e;
  return ev.isComposing || ev.keyCode === 229;
};

/** Binding notation → Tauri accelerator for global shortcuts ("alt+space" → "Alt+Space"). */
export function toAccelerator(binding: string): string {
  if (!binding) return "";
  const names: Record<string, string> = { mod: "CommandOrControl", ctrl: "Control", alt: "Alt", shift: "Shift", meta: "Super" };
  const keyNames: Record<string, string> = { space: "Space", enter: "Enter", tab: "Tab", escape: "Escape", up: "Up", down: "Down", left: "Left", right: "Right" };
  const parts = binding.split(" ")[0].split("+");
  const key = parts.pop()!;
  return [...parts.map((m) => names[m] ?? m), keyNames[key] ?? key.toUpperCase()].join("+");
}
