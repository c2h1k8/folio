/** Dates of files in fields. No imports: tested on its own. */

/** Local time as a date-and-time field has it; "" when unknown. */
export function dateInput(ms: number | undefined): string {
  if (ms === undefined) return "";
  const d = new Date(ms);
  const n = (v: number, l = 2) => String(v).padStart(l, "0");
  return `${n(d.getFullYear(), 4)}-${n(d.getMonth() + 1)}-${n(d.getDate())}T${n(d.getHours())}:${n(d.getMinutes())}:${n(d.getSeconds())}`;
}
export function dateOfInput(v: string): number | null {
  const t = v ? new Date(v).getTime() : NaN;
  return Number.isNaN(t) ? null : t;
}
/** When a picture was taken, as media_info tells it ("2024-01-02 03:04:05", "@seconds"); 0: unknown. */
export const takenMs = (v: string | null) => (!v ? 0 : v.startsWith("@") ? Number(v.slice(1)) * 1000 : new Date(v.replace(" ", "T")).getTime() || 0);
