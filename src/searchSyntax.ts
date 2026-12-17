/**
 * How a typed search reads, shared by name search and Grep: no switches to set first.
 * Name search takes each space-separated term on its own (all of them must match):
 *   会議 2024        words, in the name or in a folder above it
 *   *.pdf IMG_????  wildcards for the whole name
 *   projA/          a path
 *   ^IMG_\d+        written like a regex (see `looksLikeRegex`), so a regex
 *   "my notes"      quotes: one term with a space, taken literally
 *   ext:pdf dm:7d size:>1mb type:dir   conditions
 *   re:…            in front: everything after it is one regex
 * The Rust side (search.rs) reads a query the same way; keep the two in step.
 * Grep: one pattern, a regex when written like one; upper case makes it case sensitive.
 */

const FILTER = /^(ext|dm|size|type):\S+$/i;

export interface Token {
  text: string;
  quoted: boolean;
}

/** Space-separated terms; "two words" is one term. */
export function tokens(query: string): Token[] {
  const out: Token[] = [];
  let cur = "";
  let quoted = false;
  let inQuotes = false;
  for (const c of query) {
    if (c === '"') {
      inQuotes = !inQuotes;
      quoted = true;
    } else if (/\s/.test(c) && !inQuotes) {
      if (cur) out.push({ text: cur, quoted });
      cur = "";
      quoted = false;
    } else cur += c;
  }
  if (cur) out.push({ text: cur, quoted });
  return out;
}

/**
 * Written like a regex: ^ at the start, $ at the end, .* / .+, \. , an escape such as \d \w \s \b
 * (not followed by a letter: "work\data" is a Windows path), or |. None of these turn up in file
 * names in practice (Windows doesn't even allow \ or | in one), while "(" "[" "+" do
 * ("report (1).pdf", "[2024] 決算", "C++"), so those alone don't count.
 */
export function looksLikeRegex(t: string): boolean {
  return (
    t.startsWith("^") ||
    /(^|[^\\])\$$/.test(t.length > 1 ? t : "") ||
    /\.[*+]/.test(t) ||
    /\\\./.test(t) ||
    /\\[dwsbDWSB](?![A-Za-z0-9])/.test(t) ||
    t.includes("|")
  );
}

const isFilter = (t: Token) => !t.quoted && FILTER.test(t.text);

export interface ReadQuery {
  /** The text to search for ("re:" taken off). */
  text: string;
  /** "re:" was typed: the rest is one regex. */
  forced: boolean;
  /** Some term reads as a regex (and will be one, unless `literal`). */
  hasRegex: boolean;
  /** Terms that look like a regex are taken as written, because the person asked. */
  literal: boolean;
}

export function readQuery(raw: string, literal: boolean): ReadQuery {
  const lead = raw.match(/^\s*re:/i);
  if (lead) return { text: raw.slice(lead[0].length), forced: true, hasRegex: true, literal: false };
  const hasRegex = tokens(raw).some((t) => !t.quoted && !isFilter(t) && looksLikeRegex(t.text));
  return { text: raw, forced: false, hasRegex, literal: hasRegex && literal };
}

/** What to mark in the results: plain words, and the terms read as regexes. */
export function highlightTerms(read: ReadQuery): { words: string[]; regexes: RegExp[] } {
  const compile = (p: string) => {
    try {
      return [new RegExp(p, "giu")];
    } catch {
      return []; // JS and Rust regex syntax differ slightly: no highlight then
    }
  };
  if (read.forced) return { words: [], regexes: read.text.includes("/") ? [] : compile(read.text.trim()) };
  const words: string[] = [];
  const regexes: RegExp[] = [];
  for (const t of tokens(read.text)) {
    if (isFilter(t)) continue;
    if (!t.quoted && !read.literal && looksLikeRegex(t.text)) {
      if (!t.text.includes("/")) regexes.push(...compile(t.text));
    } else if (t.quoted || !/[*?\\/]/.test(t.text)) words.push(t.text);
  }
  return { words, regexes };
}

/** Grep's pattern: a regex when written like one (or after "re:"), unless taken literally. */
export function readPattern(raw: string, literal: boolean): ReadQuery & { regex: boolean } {
  const lead = raw.match(/^re:/i);
  if (lead) return { text: raw.slice(lead[0].length), forced: true, hasRegex: true, literal: false, regex: true };
  const hasRegex = looksLikeRegex(raw.trim());
  return { text: raw, forced: false, hasRegex, literal: hasRegex && literal, regex: hasRegex && !literal };
}

/** Upper case in what is looked for (escapes like \D \W aside): match case. */
export function smartCase(text: string, regex: boolean): boolean {
  const s = regex ? text.replace(/\\./g, "") : text;
  return s !== s.toLowerCase();
}
