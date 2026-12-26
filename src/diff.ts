/** Compares two texts line by line, and changed lines word by word. No imports: tested on its own. */

/** Pairs of (index in a, index in b) that belong together, in order. */
export function align(a: string[], b: string[]): [number, number][] {
  const out: [number, number][] = [];
  const todo: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  const pieces: [number, number][][] = [];
  while (todo.length) {
    let [a0, a1, b0, b1] = todo.pop()!;
    const found: [number, number][] = [];
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) found.push([a0++, b0++]);
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) found.push([--a1, --b1]);
    pieces.push(found);
    if (a0 === a1 || b0 === b1) continue;
    const n = a1 - a0, m = b1 - b0;
    if (n * m <= 1_000_000) {
      pieces.push(lcs(a, b, a0, a1, b0, b1));
      continue;
    }
    // Big: split at the lines that are there exactly once on both sides ("patience" diff).
    const anchors = unique(a, b, a0, a1, b0, b1);
    let [pa, pb] = [a0, b0];
    for (const [i, j] of [...anchors, [a1, b1] as [number, number]]) {
      if (anchors.length) todo.push([pa, i, pb, j]);
      if (i < a1) pieces.push([[i, j]]);
      [pa, pb] = [i + 1, j + 1];
    }
  }
  for (const p of pieces) out.push(...p);
  return out.sort((x, y) => x[0] - y[0]);
}

function lcs(a: string[], b: string[], a0: number, a1: number, b0: number, b1: number) {
  const n = a1 - a0, m = b1 - b0, w = m + 1;
  const len = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) len[i * w + j] = a[a0 + i] === b[b0 + j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
  const out: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[a0 + i] === b[b0 + j]) out.push([a0 + i++, b0 + j++]);
    else if (len[(i + 1) * w + j] >= len[i * w + j + 1]) i++;
    else j++;
  }
  return out;
}

function unique(a: string[], b: string[], a0: number, a1: number, b0: number, b1: number): [number, number][] {
  const once = (l: string[], from: number, to: number) => {
    const at = new Map<string, number>();
    for (let i = from; i < to; i++) at.set(l[i], at.has(l[i]) ? -1 : i);
    return at;
  };
  const inA = once(a, a0, a1);
  const pairs: [number, number][] = [];
  for (const [line, j] of once(b, b0, b1)) {
    const i = inA.get(line) ?? -1;
    if (i >= 0 && j >= 0) pairs.push([i, j]);
  }
  pairs.sort((x, y) => x[0] - y[0]);
  // The longest run of them that is in order on both sides.
  const tails: number[] = [];
  const prev = new Int32Array(pairs.length).fill(-1);
  pairs.forEach(([, j], k) => {
    let [lo, hi] = [0, tails.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < j) lo = mid + 1;
      else hi = mid;
    }
    if (lo) prev[k] = tails[lo - 1];
    tails[lo] = k;
  });
  const out: [number, number][] = [];
  for (let k = tails.at(-1) ?? -1; k >= 0; k = prev[k]) out.unshift(pairs[k]);
  return out;
}

export interface Row {
  /** Line numbers from 0; null: nothing on that side. */
  a: number | null;
  b: number | null;
  same: boolean;
}

/** Side by side: changed lines stand next to each other. */
export function diffRows(a: string[], b: string[], ignoreSpace = false): Row[] {
  const norm = (l: string[]) => (ignoreSpace ? l.map((x) => x.replace(/\s+/g, " ").trim()) : l);
  const rows: Row[] = [];
  let [i, j] = [0, 0];
  for (const [x, y] of [...align(norm(a), norm(b)), [a.length, b.length] as [number, number]]) {
    while (i < x || j < y) rows.push({ a: i < x ? i++ : null, b: j < y ? j++ : null, same: false });
    if (x < a.length && y < b.length) rows.push({ a: i++, b: j++, same: true });
  }
  return rows;
}

/** The parts of two lines that differ: [text, differs][] for each. */
export function diffWords(a: string, b: string): [[string, boolean][], [string, boolean][]] {
  const cut = (s: string) => s.match(/[A-Za-z0-9_]+|\s+|./gsu) ?? [];
  const [x, y] = [cut(a), cut(b)];
  if (x.length * y.length > 250_000) return [[[a, true]], [[b, true]]];
  const pairs = align(x, y);
  const side = (l: string[], keep: Set<number>) => {
    const out: [string, boolean][] = [];
    l.forEach((w, i) => {
      const d = !keep.has(i);
      if (out.length && out.at(-1)![1] === d) out.at(-1)![0] += w;
      else out.push([w, d]);
    });
    return out;
  };
  return [side(x, new Set(pairs.map((p) => p[0]))), side(y, new Set(pairs.map((p) => p[1])))];
}
