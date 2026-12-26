/** Names coloured by rule (settings → 外観). No imports, so it can be tested on its own. */
export interface ColorRule {
  /** What it looks at. */
  by: "ext" | "name" | "newer" | "older" | "larger" | "folder";
  /** Extensions, words in the name, days, or MB. */
  value: string;
  /** Index in TAG_COLORS. */
  color: number;
}
interface Item {
  name: string;
  ext: string;
  isDir: boolean;
  modified: number;
  size: number;
}

/** The colour of the first rule that fits; 0: none. */
export function colorOf(e: Item, rules: ColorRule[], now: number): number {
  for (const r of rules) if (fits(e, r, now)) return r.color;
  return 0;
}

const words = (v: string) => v.toLowerCase().split(/[\s,;、]+/).filter(Boolean);

function fits(e: Item, r: ColorRule, now: number): boolean {
  const n = parseFloat(r.value);
  switch (r.by) {
    case "folder": return e.isDir;
    case "ext": return !e.isDir && words(r.value).some((x) => x.replace(/^\*?\./, "") === e.ext.toLowerCase());
    case "name": return words(r.value.normalize("NFC")).some((w) => e.name.normalize("NFC").toLowerCase().includes(w));
    case "newer": return n > 0 && e.modified > now - n * 86400e3;
    case "older": return n > 0 && e.modified > 0 && e.modified < now - n * 86400e3;
    case "larger": return n > 0 && !e.isDir && e.size >= n * 1e6;
  }
}
