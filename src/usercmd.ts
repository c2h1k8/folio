/** Runs the user's own commands (settings → 自分のコマンド) on the selected files. */
import * as A from "./actions";
import { api, errText } from "./api";
import { chain, expand, needsFiles, needsInput, needsOther, type Shell } from "./placeholders";
import { isWindows } from "./platform";
import { isSftp } from "./sftp";
import { useStore } from "./store";
import { runInTerminal, terminalCwd } from "./terminal";
import type { UserCommand } from "./types";

const S = () => useStore.getState();
const real = (p: string) => !p.startsWith("folio://") && !isSftp(p) && !/\.zip[\\/]/i.test(p);
const extOf = (p: string) => /\.([^.\\/]+)$/.exec(p)?.[1].toLowerCase() ?? "";

/** Whether the command is for these files (its list of extensions; empty: any). */
export function fits(c: UserCommand, paths: string[]): boolean {
  const exts = c.exts.toLowerCase().split(/[\s,;]+/).map((x) => x.replace(/^\*?\./, "")).filter(Boolean);
  return !exts.length || (paths.length > 0 && paths.every((p) => exts.includes(extOf(p))));
}

export function runUserCommand(c: UserCommand) {
  const s = S();
  const info = (text: string) => void s.toast({ kind: "info", text: `${c.name}: ${text}` });
  const files = A.selection();
  if (needsFiles(c.command)) {
    if (!files.length) return info("ファイルを選んでから使ってください");
    if (!files.every(real)) return info("この PC やネットワーク上のファイルで使えます");
    if (!fits(c, files)) return info(`対象は ${c.exts} です`);
  }
  const pane = A.otherPane();
  const other = pane === null ? null : s.tab(pane).path;
  if (needsOther(c.command) && (!other || !real(other))) return info("分割表示にして、反対側のペインでフォルダを開いてください");
  const here = s.tab().path;
  // In a list of results, "here" is the folder of the file.
  const dir = real(here) ? here : files[0] && real(files[0]) ? A.dirOf(files[0]) : terminalCwd();
  const go = (input: string) => void start(c, { files, dir, other, input }, dir);
  if (!needsInput(c.command)) return go("");
  s.set({ dialog: { title: c.name, input: { value: "", hint: "コマンドの {input} に入ります" }, confirmLabel: "実行", onConfirm: go } });
}

/** cmd takes command lines up to 8191 characters. */
const CMD_MAX = 7500;

async function start(c: UserCommand, ctx: Parameters<typeof expand>[1], cwd: string) {
  const s = S();
  const inTerminal = c.run === "terminal";
  const shell: Shell = !isWindows ? "sh" : inTerminal && s.settings.shellTarget === "powershell" ? "powershell" : "cmd";
  const lines = expand(c.command, ctx, shell);
  const whole = chain(lines, shell);
  const tooLong = isWindows && whole.length > CMD_MAX;
  if (tooLong && (inTerminal || lines.some((l) => l.length > CMD_MAX))) return void s.toast({ kind: "error", text: `${c.name}: 選んだファイルが多すぎて、コマンドが長くなりすぎます` });
  if (inTerminal) return runInTerminal(whole);
  try {
    if (c.run === "background" && !tooLong) return void (await api.launcherRun(whole, cwd, false));
    const busy = s.toast({ kind: "info", text: `${c.name} を実行中…`, sticky: true });
    let text = "";
    try {
      for (const l of tooLong ? lines : [whole]) text += await api.launcherRun(l, cwd, true);
    } finally {
      s.dismissToast(busy);
    }
    if (c.run === "output" && text.trim()) s.set({ dialog: { title: c.name, output: text.trimEnd(), confirmLabel: "閉じる", onConfirm: () => {} } });
    else s.toast({ kind: "success", text: `${c.name}: 終わりました` });
  } catch (e) {
    s.set({ dialog: { title: `${c.name}: 失敗しました`, output: errText(e).trimEnd(), confirmLabel: "閉じる", onConfirm: () => {} } });
  }
}
