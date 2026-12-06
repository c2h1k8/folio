export const isMac = navigator.userAgent.includes("Mac");
/** Cmd on macOS, Ctrl elsewhere. */
export const mod = (e: { metaKey: boolean; ctrlKey: boolean }) => (isMac ? e.metaKey : e.ctrlKey);
export const modLabel = isMac ? "⌘" : "Ctrl+";
export const sep = isMac ? "/" : navigator.userAgent.includes("Windows") ? "\\" : "/";
export const join = (dir: string, name: string) => (dir.endsWith("/") || dir.endsWith("\\") ? dir + name : dir + sep + name);
