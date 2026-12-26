/** Reads the marks git leaves in a file both sides have changed. No imports: tested on its own. */

export interface Clash {
  /** The whole file with every clash settled one way, and the other. */
  ours: string[];
  theirs: string[];
  /** For each clash: its lines in `ours` and in `theirs`, from – to (not included). */
  blocks: { ours: [number, number]; theirs: [number, number] }[];
}

/** Null: there are no (whole) marks in it. */
export function readClash(lines: string[]): Clash | null {
  const c: Clash = { ours: [], theirs: [], blocks: [] };
  let part: "" | "ours" | "base" | "theirs" = "";
  let from: [number, number] = [0, 0];
  let middle = 0;
  for (const l of lines) {
    if (!part && l.startsWith("<<<<<<< ")) {
      part = "ours";
      from = [c.ours.length, c.theirs.length];
    } else if (part === "ours" && /^\|{7}( |$)/.test(l)) part = "base";
    else if ((part === "ours" || part === "base") && l === "=======") {
      part = "theirs";
      middle = c.ours.length;
    } else if (part === "theirs" && /^>{7}( |$)/.test(l)) {
      c.blocks.push({ ours: [from[0], middle], theirs: [from[1], c.theirs.length] });
      part = "";
    } else {
      if (!part || part === "ours") c.ours.push(l);
      if (!part || part === "theirs") c.theirs.push(l);
    }
  }
  return part || !c.blocks.length ? null : c;
}

/** Which clash a line on show belongs to (-1: none). */
export const clashAt = (c: Clash, row: { a: number | null; b: number | null }) =>
  c.blocks.findIndex(({ ours, theirs }) => (row.a !== null && row.a >= ours[0] && row.a < ours[1]) || (row.b !== null && row.b >= theirs[0] && row.b < theirs[1]));
