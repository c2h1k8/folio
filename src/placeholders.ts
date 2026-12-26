/**
 * The user's own commands: puts the selected files into the command line, quoted for the shell it
 * runs in. No imports, so it can be tested on its own.
 *   {files} all selected   {file} one (the command runs once for each)   {dir} the folder on screen
 *   {other} the folder of the other pane   {name} {stem} {ext} parts of the file's name   {input} asks
 */
export type Shell = "sh" | "cmd" | "powershell";

export interface Context {
  files: string[];
  dir: string;
  other: string | null;
  input: string;
}

export function quote(s: string, shell: Shell): string {
  if (shell === "sh") return `'${s.replace(/'/g, `'\\''`)}'`;
  if (shell === "powershell") return `'${s.replace(/'/g, "''")}'`;
  // (No " in Windows names. A \ right before the closing quote would escape it for most programs.)
  return `"${s.replace(/"/g, "").replace(/\\$/, "\\\\")}"`;
}

const EACH = /\{(file|name|stem|ext)\}/;
export const needsInput = (command: string) => command.includes("{input}");
export const needsFiles = (command: string) => EACH.test(command) || command.includes("{files}");
export const needsOther = (command: string) => command.includes("{other}");

/** The command lines to run, in order. */
export function expand(command: string, ctx: Context, shell: Shell): string[] {
  const q = (s: string) => quote(s, shell);
  const fill = (file: string) => {
    const name = file.split(/[\\/]/).pop() ?? "";
    const dot = name.lastIndexOf(".");
    const values: Record<string, () => string> = {
      files: () => ctx.files.map(q).join(" "),
      file: () => q(file),
      dir: () => q(ctx.dir),
      other: () => q(ctx.other ?? ""),
      name: () => q(name),
      stem: () => q(dot > 0 ? name.slice(0, dot) : name),
      ext: () => q(dot > 0 ? name.slice(dot + 1) : ""),
      input: () => q(ctx.input),
    };
    // One pass: a file called "{dir}.txt" stays what it is.
    return command.replace(/\{(\w+)\}/g, (all, key: string) => (Object.hasOwn(values, key) ? values[key]() : all));
  };
  return EACH.test(command) ? ctx.files.map(fill) : [fill(ctx.files[0] ?? "")];
}

/** Several command lines as one, run one after the other. */
export const chain = (lines: string[], shell: Shell) => lines.join(shell === "cmd" ? " & " : "; ");
