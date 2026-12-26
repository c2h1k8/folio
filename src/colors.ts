/** Names coloured by rule (settings → 外観). No imports, so it can be tested on its own. */
export interface ColorRule {
  /** What it looks at. */
  by: "ext" | "name" | "newer" | "older" | "larger" | "folder";
  /** Extensions, words in the name, days, or MB. */
  value: string;
  /** "#rrggbb" */
  color: string;
}
/** Offered to choose from, light to dark within a hue; any other colour can be typed or picked. */
export const NAME_COLORS = [
  "#ff8a8f", "#ffb07a", "#ffd966", "#c5e478", "#7fdc9a", "#6fdcd2", "#7cc4ff", "#a9b4ff", "#d3a4ff", "#ff9ed2", "#d9b99b", "#c3c8d4",
  "#f2555a", "#f5832a", "#e0b000", "#93b82a", "#3fae5a", "#1fa99c", "#2f8df0", "#6a76f0", "#a55be0", "#e0509f", "#a9774a", "#80879a",
];

/** A colour as typed: "f80", "#FF8800"; null when it isn't one. */
export function parseColor(text: string): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim());
  if (!m) return null;
  const h = m[1].toLowerCase();
  return "#" + (h.length === 3 ? [...h].map((c) => c + c).join("") : h);
}

interface Item {
  name: string;
  ext: string;
  isDir: boolean;
  modified: number;
  size: number;
}

/** The colour of the first rule that fits; "": none. */
export function colorOf(e: Item, rules: ColorRule[], now: number): string {
  for (const r of rules) if (fits(e, r, now)) return r.color;
  return "";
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
