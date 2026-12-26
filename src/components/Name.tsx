import { matchRanges } from "../view";

/** Characters of the name (without the extension) that stay visible at the end. */
const TAIL = 6;

/** Text with the matched ranges marked; `offset` is where the text starts in the whole name. */
function Marked({ text, offset, ranges }: { text: string; offset: number; ranges: [number, number][] }) {
  const out: React.ReactNode[] = [];
  let at = 0;
  for (const [a, b] of ranges) {
    const from = Math.max(at, a - offset);
    const to = Math.min(text.length, b - offset);
    if (to <= from) continue;
    if (from > at) out.push(text.slice(at, from));
    out.push(<mark key={from}>{text.slice(from, to)}</mark>);
    at = to;
  }
  out.push(text.slice(at));
  return <>{out}</>;
}

/**
 * An item's name. When it doesn't fit it is shortened in the middle, so the end ("_v3.xlsx"),
 * which is what tells versions apart, stays. What the filter matched is marked.
 */
export function EntryName({ name: raw, isDir, filter = "" }: { name: string; isDir: boolean; filter?: string }) {
  // (macOS keeps か + ゛ apart: composed, the split can't come between them.)
  const name = raw.normalize("NFC");
  const ranges = filter ? matchRanges(name, filter) : [];
  const dot = isDir ? -1 : name.lastIndexOf(".");
  const stemEnd = dot > 0 && name.length - dot <= 8 ? dot : name.length;
  const stem = Array.from(name.slice(0, stemEnd));
  // (Of a short name only the extension is kept.)
  const cut = stem.length > TAIL * 2 ? stem.slice(0, -TAIL).join("").length : stemEnd;
  // What matched stays visible too when it lies in the part that gets shortened.
  const hit = ranges.find(([a, b]) => a < cut && b <= cut && b - a <= 12);
  const pieces: [from: number, to: number, keep: boolean][] =
    cut === name.length ? [[0, cut, false]] : hit ? [[0, hit[0], false], [hit[0], hit[1], true], [hit[1], cut, false], [cut, name.length, true]] : [[0, cut, false], [cut, name.length, true]];
  return (
    <span className="name" title={raw}>
      {pieces.map(([from, to, keep]) =>
        from < to ? (
          <span key={from} className={keep ? "name-keep" : to - from > 2 ? "name-cut" : "name-cut short"}>
            <Marked text={name.slice(from, to)} offset={from} ranges={ranges} />
          </span>
        ) : null,
      )}
    </span>
  );
}
