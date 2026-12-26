/** What the parts of the Git view share. */
import type { GitAction, GitChange, GitChanges, GitExtras, GitMore, GitRefs } from "../api";
import type { Host } from "../gitHost";
import { isWindows, join } from "../platform";
import { useStore } from "../store";
import type { MenuItemDef } from "../types";

export interface GitCtx {
  git: GitChanges;
  refs: GitRefs;
  busy: string;
  /** Does something, then reads how things stand. The error, or "" when it went well. */
  run: (what: string, f?: () => Promise<unknown>) => Promise<string>;
  act: (what: string, action: GitAction, done?: string) => Promise<string>;
  setErr: (text: string) => void;
  /** The keys of the part on show: true when it took the key. */
  keys: React.RefObject<((e: React.KeyboardEvent) => boolean) | null>;
  focus: () => void;
  /** Asks where, and writes a patch: of a commit or stash (`id`), or of changes in `files`. */
  /** Null until it has been read. */
  extras: GitExtras | null;
  more: (what: string, action: GitMore, done?: string) => Promise<string>;
  /** The site the repository is on. */
  web: Host | null;
  openWeb: (url: string) => void;
  blame: (path: string, at?: string) => void;
  makePatch: (name: string, what: { id?: string; stash?: boolean; files?: string[] }) => void;
}

export const MARK: Record<string, [string, string]> = {
  M: ["mod", "変更"], T: ["mod", "種類の変更"], A: ["add", "追加"], C: ["add", "コピー"], D: ["del", "削除"], R: ["mod", "名前の変更"], "?": ["new", "新しいファイル"], U: ["conflict", "競合（両方で変更）"],
};
/** (Git takes no spaces in the name of a branch.) */
export const branchName = (typed: string) => typed.trim().replace(/\s+/g, "-");
export const nameOf = (p: string) => p.replace(/\/$/, "").split("/").pop()!;
export const nativePath = (root: string, p: string) => join(root, isWindows ? p.replace(/\//g, "\\") : p);
export const ask = (dialog: NonNullable<ReturnType<typeof useStore.getState>["dialog"]>) => useStore.getState().set({ dialog });
export const toast = (text: string, action?: { label: string; run: () => void }) => void useStore.getState().toast({ kind: "success", text, action });

/** The button of the last message that has one ("元に戻す" and the like). */
export function pressToast() {
  const { toasts, dismissToast } = useStore.getState();
  const t = toasts.filter((x) => x.action).at(-1);
  if (!t) return;
  t.action!.run();
  dismissToast(t.id);
}

/** A menu at the pointer, or under `el` when opened with the keyboard. */
export function openMenu(at: { clientX: number; clientY: number } | Element | null | undefined, items: (MenuItemDef | null)[]) {
  if (!at) return;
  const [x, y] = at instanceof Element ? [at.getBoundingClientRect().left + 24, at.getBoundingClientRect().bottom] : [at.clientX, at.clientY];
  useStore.getState().set({ menu: { x, y, items, keyboard: at instanceof Element } });
}

export function FileMark({ mark }: { mark: string }) {
  return <span className={`git-mark git-${MARK[mark]?.[0] ?? "mod"}`}>{mark}</span>;
}

export function FileName({ file }: { file: GitChange }) {
  return (
    <>
      <span className="git-name">{nameOf(file.path)}</span>
      <span className="git-dir">{file.path.replace(/\/$/, "").split("/").slice(0, -1).join("/")}</span>
    </>
  );
}
