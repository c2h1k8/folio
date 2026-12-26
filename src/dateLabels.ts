/** Headings by date and the rows of thumbnails: only what can be worked out from numbers. */

export interface Head {
  /** The index of the first item under it, and of the one after the last. */
  at: number;
  end: number;
  label: string;
}

/** Height of a heading in the list and between the thumbnails. */
export const HEAD_H = 30;

/** (Weeks start on Sunday, as in Explorer.) Later days always come under an earlier line here, so items in order stay together. */
export function dateLabel(ms: number, now: number): string {
  if (!ms) return "日付なし";
  const n = new Date(now);
  const day = (y: number, m: number, d: number) => new Date(y, m, d).getTime();
  const [y, m, d] = [n.getFullYear(), n.getMonth(), n.getDate()];
  if (ms >= day(y, m, d + 1)) return "明日以降";
  if (ms >= day(y, m, d)) return "今日";
  if (ms >= day(y, m, d - 1)) return "昨日";
  if (ms >= day(y, m, d - n.getDay())) return "今週";
  if (ms >= day(y, m, d - n.getDay() - 7)) return "先週";
  if (ms >= day(y, m, 1)) return "今月";
  if (ms >= day(y, m - 1, 1)) return "先月";
  const t = new Date(ms);
  return t.getFullYear() >= y - 1 ? `${t.getFullYear()}年${t.getMonth() + 1}月` : `${t.getFullYear()}年`;
}

/** The rows of thumbnails: each group starts a new one. */
export function gridRows(count: number, cols: number, heads: Head[]): { start: number; end: number; head?: Head }[] {
  const rows: { start: number; end: number; head?: Head }[] = [];
  for (const g of heads.length ? heads : [{ at: 0, end: count, label: "" }])
    for (let i = g.at; i < g.end; i += cols) rows.push({ start: i, end: Math.min(i + cols, g.end), head: g.label && i === g.at ? g : undefined });
  return rows;
}

/** Up / down by rows, keeping the column. */
export function moveInGrid(rows: { start: number; end: number }[], cursor: number, by: number): number {
  const r = rows.findIndex((x) => cursor < x.end);
  if (r < 0) return cursor;
  const to = rows[Math.max(0, Math.min(rows.length - 1, r + by))];
  return to === rows[r] ? cursor : Math.min(to.start + cursor - rows[r].start, to.end - 1);
}
