/** Some lines of a difference, taken over or taken back. No imports: tested on its own. */

interface Row { a: number | null; b: number | null; same: boolean }
export interface Piece { side: "a" | "b"; from: number; to: number }

/**
 * What the text is to be made of when only the `chosen` lines change.
 * "stage": the text before, with the chosen changes. Otherwise the text after, without them.
 */
export function piecesFor<R extends Row>(rows: R[], chosen: ReadonlySet<R>, how: "stage" | "unstage" | "discard"): Piece[] {
  const out: Piece[] = [];
  for (const r of rows) {
    const picked = !r.same && chosen.has(r);
    const side = how === "stage" ? (picked ? "b" : "a") : picked ? "a" : "b";
    const n = r[side];
    if (n === null) continue;
    const last = out.at(-1);
    if (last && last.side === side && last.to === n) last.to++;
    else out.push({ side, from: n, to: n + 1 });
  }
  return out;
}
