/** New names for many items at once. No imports, so it can be tested on its own. */
export interface RenameRule {
  mode: "replace" | "template" | "text";
  find: string;
  repl: string;
  regex: boolean;
  caseSensitive: boolean;
  withExt: boolean;
  template: string;
  start: number;
  step: number;
  /** "narrow": full-width letters and digits become ordinary ones. */
  caseMode: "keep" | "lower" | "upper" | "narrow";
}
export interface RenameItem {
  name: string;
  path: string;
  isDir: boolean;
  modified: number;
  /** When the photo or video was taken, ms; missing: not known. */
  taken?: number;
}

export const NEW_RULE: RenameRule = { mode: "replace", find: "", repl: "", regex: false, caseSensitive: false, withExt: false, template: "{name}_{n:3}{ext}", start: 1, step: 1, caseMode: "keep" };

const pad = (n: number, w: number) => String(n).padStart(w, "0");
export const split = (name: string, isDir: boolean): [string, string] => {
  const i = isDir ? -1 : name.lastIndexOf(".");
  return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, ""];
};
export function stamp(ms: number, fmt = "YYYYMMDD") {
  const d = new Date(ms);
  const parts: Record<string, string> = { YYYY: String(d.getFullYear()), MM: pad(d.getMonth() + 1, 2), DD: pad(d.getDate(), 2), hh: pad(d.getHours(), 2), mm: pad(d.getMinutes(), 2), ss: pad(d.getSeconds(), 2) };
  return fmt.replace(/YYYY|MM|DD|hh|mm|ss/g, (k) => parts[k]);
}

/** Full-width letters, digits and signs to ordinary ones; half-width kana to full-width. */
const narrow = (s: string) =>
  s
    .replace(/[\uFF66-\uFF9F]+/g, (k) => k.normalize("NFKC"))
    .replace(/[\uFF01-\uFF5E]/g, (c) => {
      const n = String.fromCharCode(c.charCodeAt(0) - 0xfee0);
      // (These can't be in a Windows file name.)
      return '\\/:*?"<>|'.includes(n) ? c : n;
    })
    .replace(/\u3000/g, " ");

export function newNames(items: RenameItem[], r: RenameRule, text = ""): { names: string[]; error: string } {
  if (r.mode === "text") {
    const lines = text.replace(/\r/g, "").split("\n");
    if (lines.at(-1) === "" && lines.length === items.length + 1) lines.pop();
    if (lines.length !== items.length) return { names: items.map((i) => i.name), error: `行の数が合いません（${items.length} 行必要ですが、いまは ${lines.length} 行です）` };
    return { names: lines.map((l) => l.trim()), error: "" };
  }
  let re: RegExp | null = null;
  if (r.mode === "replace" && r.find) {
    try {
      re = new RegExp(r.regex ? r.find : r.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), r.caseSensitive ? "g" : "gi");
    } catch (e) {
      return { names: items.map((i) => i.name), error: `正規表現が正しくありません: ${(e as Error).message}` };
    }
  }
  // (Without regular expressions "$1" or "$&" means just that.)
  const put = (s: string) => (r.regex ? s.replace(re!, r.repl) : s.replace(re!, () => r.repl));
  const names = items.map((e, i) => {
    const [stem, ext] = split(e.name, e.isDir);
    let next = e.name;
    if (r.mode === "replace") {
      if (re) next = r.withExt ? put(e.name) : put(stem) + ext;
    } else
      next = r.template.replace(/\{(\w+)(?::([^}]+))?\}/g, (all, key: string, arg?: string) => {
        switch (key) {
          case "name": return stem;
          case "ext": return ext;
          case "n": return pad(r.start + i * r.step, Number(arg) || 1);
          case "date": return stamp(e.modified, arg);
          case "taken": return stamp(e.taken ?? e.modified, arg);
          case "parent": return e.path.split(/[\\/]/).slice(-2, -1)[0] ?? "";
          default: return all;
        }
      });
    if (r.caseMode === "keep") return next;
    const [s2, x2] = split(next, e.isDir);
    return (r.caseMode === "lower" ? s2.toLowerCase() : r.caseMode === "upper" ? s2.toUpperCase() : narrow(s2)) + x2;
  });
  return { names, error: "" };
}
