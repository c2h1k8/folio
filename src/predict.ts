/**
 * Renaming by example: from two or more renames done by hand, work out what was meant and what the
 * other files would be called. No state and no imports, so it can be tested on its own.
 *
 * Three readings are tried, the plainest first; each has to explain every example exactly:
 *   1. the same piece replaced / added / removed   会議_A.txt → 定例_A.txt, x.pdf → 済_x.pdf
 *   2. the pieces of the old name rearranged       IMG_001 → 京都_01, 2024-05-01 → 20240501
 *   3. numbered in the order of the list           abc, xyz → 京都_01, 京都_02
 * Anything doubtful gives null: no suggestion is better than a wrong one.
 */

export interface Item {
  path: string;
  name: string;
  isDir: boolean;
}
export interface Example {
  from: Item;
  /** The new name. */
  to: string;
}

/** "a.tar" + ".gz": the name and its extension with the dot (folders have none). */
export function splitName(name: string, isDir: boolean): [string, string] {
  const dot = isDir ? -1 : name.lastIndexOf(".");
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
}

/** Runs of one kind of character; every other character stands alone. */
const TOKEN = /\d+|[A-Za-z]+|[\p{Script=Han}々〆]+|[\p{Script=Hiragana}]+|[\p{Script=Katakana}ー]+|[\s\S]/gu;
const tokenize = (s: string): string[] => s.match(TOKEN) ?? [];
const kindOf = (t: string): string =>
  /^\d/.test(t) ? "0" : /^[A-Za-z]/.test(t) ? "a" : /^[\p{Script=Han}々〆]/u.test(t) ? "漢" : /^\p{Script=Hiragana}/u.test(t) ? "あ" : /^[\p{Script=Katakana}ー]/u.test(t) ? "ア" : t;
const shapeOf = (tokens: string[]) => tokens.map(kindOf).join("\u0000");

const same = <T>(list: T[]) => list.every((x) => x === list[0]);

/** Makes the new stem of an item, or null when the rule doesn't apply to it. */
type StemRule = (stem: string, rank: number) => string | null;

/* ---------- 1. one piece replaced, added or removed ---------- */

interface Edit {
  cut: string;
  put: string;
  at: "start" | "end" | "inside" | "all";
}

function editOf(from: string, to: string): Edit | null {
  const a = tokenize(from);
  const b = tokenize(to);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  if (!p && !q) return null; // nothing in common: not an edit
  return {
    cut: a.slice(p, a.length - q).join(""),
    put: b.slice(p, b.length - q).join(""),
    at: !p ? "start" : !q ? "end" : "inside",
  };
}

function editRule(pairs: [string, string][]): StemRule | null {
  const edits = pairs.map(([f, t]) => editOf(f, t));
  const first = edits[0];
  if (!first || !edits.every((e) => e && e.cut === first.cut && e.put === first.put)) return null;
  const { cut, put } = first;
  const at = same(edits.map((e) => e!.at)) ? first.at : "inside";
  // Something put in the middle: where exactly is for the rearranging rule to say.
  if (!cut && at === "inside") return null;
  return (stem) => {
    if (!cut) {
      if (at === "start") return stem.startsWith(put) ? null : put + stem;
      return stem.endsWith(put) ? null : stem + put;
    }
    // Whole pieces only: 会議 → 定例 leaves 議事録 alone, 1 → 2 leaves 10 alone.
    const tokens = tokenize(stem);
    const want = tokenize(cut);
    const fits = (i: number) => i >= 0 && want.every((w, k) => tokens[i + k] === w);
    const i = at === "start" ? 0 : at === "end" ? tokens.length - want.length : tokens.findIndex((_, k) => fits(k));
    if (!fits(i)) return null;
    return [...tokens.slice(0, i), put, ...tokens.slice(i + want.length)].join("") || null;
  };
}

/* ---------- 2 and 3. pieces of the old name, fixed text and a counter ---------- */

type Part =
  | { kind: "text"; text: string }
  | { kind: "token"; index: number; as: "same" | "lower" | "upper" }
  /** A number written with another width: 001 → 01, 1 → 001. */
  | { kind: "number"; index: number; width: number }
  | { kind: "count"; width: number };

const pad = (n: number, width: number) => String(n).padStart(width, "0");

function partText(part: Part, tokens: string[], count: number): string {
  switch (part.kind) {
    case "text": return part.text;
    case "token": {
      const t = tokens[part.index];
      return part.as === "lower" ? t.toLowerCase() : part.as === "upper" ? t.toUpperCase() : t;
    }
    case "number": return tokens[part.index].replace(/^0+(?=\d)/, "").padStart(part.width, "0");
    case "count": return pad(count, part.width);
  }
}

/** Numbers at the same place in all outputs, usable as a counter over the ranks: value = a × rank + b. */
function counterAt(outs: string[], at: number[], ranks: number[]): { value: (rank: number) => number; width: number; ends: number[] } | null {
  const runs = outs.map((o, k) => /^\d+/.exec(o.slice(at[k]))?.[0]);
  if (runs.some((r) => !r || r.length > 9)) return null;
  // In the middle of a number: not where a counter starts.
  if (outs.some((o, k) => at[k] > 0 && /\d/.test(o[at[k] - 1]))) return null;
  const values = runs.map(Number);
  const step = (values[1] - values[0]) / (ranks[1] - ranks[0]);
  // Steps people number in: 20240501 and 20240612 are dates, not 111 apart.
  if (![1, 2, 5, 10, 100].includes(Math.abs(step))) return null;
  const value = (rank: number) => values[0] + (rank - ranks[0]) * step;
  const padded = runs.find((r) => r!.length > 1 && r!.startsWith("0"));
  const width = padded ? padded.length : Math.min(...runs.map((r) => r!.length));
  if (!ranks.every((r, k) => value(r) === values[k] && pad(value(r), width) === runs[k])) return null;
  return { value, width, ends: runs.map((r, k) => at[k] + r!.length) };
}

function templateRule(pairs: [string, string][], ranks: number[]): StemRule | null {
  const sources = pairs.map(([f]) => tokenize(f));
  const outs = pairs.map(([, t]) => t);
  // Pieces can only be told apart by position when the names are built alike.
  const alike = same(sources.map(shapeOf));
  let counter: ((rank: number) => number) | null = null;

  interface Found { cost: number; parts: Part[] }
  const memo = new Map<string, Found | null>();
  const solve = (at: number[]): Found | null => {
    if (at.every((p, k) => p === outs[k].length)) return { cost: 0, parts: [] };
    if (at.some((p, k) => p >= outs[k].length)) return null;
    const key = at.join(",");
    const known = memo.get(key);
    if (known !== undefined) return known;
    memo.set(key, null);
    let best: Found | null = null;
    const offer = (part: Part, cost: number, ends: number[]) => {
      const rest = solve(ends);
      if (rest && (!best || rest.cost + cost < best.cost)) best = { cost: rest.cost + cost, parts: [part, ...rest.parts] };
    };
    const tryPart = (part: Part, cost: number) => {
      const texts = sources.map((s) => partText(part, s, 0));
      if (texts.every((t, k) => t && outs[k].startsWith(t, at[k]))) offer(part, cost, at.map((p, k) => p + texts[k].length));
    };
    if (alike) {
      sources[0].forEach((token, index) => {
        const separator = token.length === 1 && kindOf(token) === token;
        tryPart({ kind: "token", index, as: "same" }, separator ? 0.9 : 0.6);
        if (/^[A-Za-z]/.test(token)) {
          tryPart({ kind: "token", index, as: "lower" }, 0.8);
          tryPart({ kind: "token", index, as: "upper" }, 0.8);
        }
        if (/^\d/.test(token)) for (let width = 1; width <= 6; width++) tryPart({ kind: "number", index, width }, 0.8 + width / 100);
      });
    }
    const c = counterAt(outs, at, ranks);
    if (c) {
      // (There is one order of files, so one counter; a second number has to come from the name.)
      counter ??= c.value;
      if (ranks.every((r) => counter!(r) === c.value(r))) offer({ kind: "count", width: c.width }, 1.2, c.ends);
    }
    const ch = String.fromCodePoint(outs[0].codePointAt(at[0])!);
    if (outs.every((o, k) => o.startsWith(ch, at[k]))) offer({ kind: "text", text: ch }, 1, at.map((p) => p + ch.length));
    memo.set(key, best);
    return best;
  };

  const found = solve(outs.map(() => 0));
  if (!found) return null;
  const parts = found.parts;
  const counts = parts.some((p) => p.kind === "count");
  const used = new Set(parts.flatMap((p) => ("index" in p ? [p.index] : [])));
  // Something of each file has to be in its new name, or they would all be called the same.
  if (!counts && !used.size) return null;
  const shape = shapeOf(sources[0]);
  // Pieces that went away and were the same every time (IMG in IMG_001 → 京都_01) say which files are meant.
  const dropped = alike ? sources[0].flatMap((t, i) => (!used.has(i) && sources.every((s) => s[i] === t) ? [[i, t] as const] : [])) : [];
  const last = Math.max(...ranks);
  // Only a number and fixed text, on names with nothing in common: every file that follows is meant.
  const anyName = !used.size && !dropped.length;
  return (stem, rank) => {
    const tokens = tokenize(stem);
    if (!anyName && (shapeOf(tokens) !== shape || dropped.some(([i, t]) => tokens[i] !== t))) return null;
    if (counts && (rank <= last || counter!(rank) < 0)) return null;
    return parts.map((p) => partText(p, tokens, counts ? counter!(rank) : 0)).join("");
  };
}

/* ---------- putting it together ---------- */

/** How extensions change (".jpeg" → ".jpg"), by the old one; null when the examples disagree. */
function extRule(examples: Example[]): Map<string, string> | null {
  const map = new Map<string, string>();
  for (const { from, to } of examples) {
    const old = splitName(from.name, from.isDir)[1].toLowerCase();
    const now = splitName(to, from.isDir)[1];
    const kept = now === splitName(from.name, from.isDir)[1] ? "" : now;
    if (map.has(old) && map.get(old) !== kept) return null;
    map.set(old, kept);
  }
  return map;
}

/**
 * New names for the items of `order` (the list as it was before the first example), by path. `taken`
 * tells whether a name is already in use next to an item. Null when nothing sensible follows.
 */
function infer(examples: Example[], order: Item[], taken: (item: Item, name: string) => boolean): Map<string, string> | null {
  const { isDir } = examples[0].from;
  if (!examples.every((e) => e.from.isDir === isDir)) return null;
  const exts = extRule(examples);
  if (!exts) return null;
  // Only files of the kinds that were renamed take part (and count, when numbering).
  const peers = order.filter((i) => i.isDir === isDir && exts.has(splitName(i.name, i.isDir)[1].toLowerCase()));
  const rankOf = new Map(peers.map((p, i) => [p.path, i]));
  const ranks = examples.map((e) => rankOf.get(e.from.path) ?? -1);
  if (ranks.includes(-1) || new Set(ranks).size !== ranks.length) return null;
  const pairs = examples.map((e): [string, string] => [splitName(e.from.name, isDir)[0], splitName(e.to, isDir)[0]]);
  const rule: StemRule | null = pairs.every(([f, t]) => f === t) ? (stem) => stem : (editRule(pairs) ?? templateRule(pairs, ranks));
  if (!rule) return null;

  const done = new Set(examples.map((e) => e.from.path));
  const out = new Map<string, string>();
  const made = new Set<string>();
  for (const p of peers) {
    if (done.has(p.path)) continue;
    const [stem, ext] = splitName(p.name, isDir);
    const next = rule(stem, rankOf.get(p.path)!);
    if (!next?.trim()) continue;
    const name = next + (exts.get(ext.toLowerCase()) || ext);
    if (name === p.name || taken(p, name)) continue;
    // Two files with one name: the examples were read wrongly.
    const at = p.path.slice(0, p.path.length - p.name.length) + name.toLowerCase();
    if (made.has(at)) return null;
    made.add(at);
    out.set(p.path, name);
  }
  return out.size ? out : null;
}

/** The longest run of the latest examples (two at least) that one rule explains. */
export function predict(examples: Example[], order: Item[], taken: (item: Item, name: string) => boolean = () => false): Map<string, string> | null {
  const recent = examples.slice(-6);
  for (let n = recent.length; n >= 2; n--) {
    const found = infer(recent.slice(-n), order, taken);
    if (found) {
      // Renamed by hand earlier: left as they are.
      for (const e of examples) found.delete(e.from.path);
      if (found.size) return found;
    }
  }
  return null;
}

/* ---------- moving by example ---------- */

/**
 * Names moved to one folder in separate steps: which of `rest` belong with them? Those of the same
 * kind (extension) that share every word the moved ones have in common. Null when they have no word
 * in common: "all the PDFs" would be a guess.
 */
export function predictMove(steps: Item[][], rest: Item[]): Item[] | null {
  const moved = steps.flat();
  if (steps.length < 2 || moved.some((i) => i.isDir)) return null;
  const words = (i: Item) => new Set(tokenize(splitName(i.name.normalize("NFC"), false)[0]).filter((t) => t.length > 1 && !/^\d/.test(t)).map((t) => t.toLowerCase()));
  const extOf = (i: Item) => splitName(i.name, false)[1].toLowerCase();
  const exts = new Set(moved.map(extOf));
  const shared = [...words(moved[0])].filter((w) => moved.every((i) => words(i).has(w)));
  if (!shared.length) return null;
  const found = rest.filter((i) => {
    if (i.isDir || !exts.has(extOf(i))) return false;
    const has = words(i);
    return shared.every((w) => has.has(w));
  });
  return found.length ? found : null;
}
