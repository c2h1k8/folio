/** Commits being put in order. No imports: tested on its own. */

export type How = "pick" | "squash" | "fixup" | "edit" | "drop";
export interface TodoItem {
  id: string;
  message: string;
  how: How;
  /** What was typed instead of the message. */
  text?: string;
}

/** The commit an item goes into (itself, when it stays one). `items`: newest first. -1: nowhere to go. */
export function leaderOf(items: TodoItem[], i: number): number {
  if (items[i].how !== "squash" && items[i].how !== "fixup") return i;
  for (let j = i + 1; j < items.length; j++) if (items[j].how === "pick" || items[j].how === "edit") return j;
  return -1;
}

/** The message a commit gets, with what goes into it. */
export function messageOf(items: TodoItem[], i: number): string {
  if (items[i].text !== undefined) return items[i].text;
  const more = items.map((_, j) => j).filter((j) => j < i && items[j].how === "squash" && leaderOf(items, j) === i);
  return [i, ...more.reverse()].map((j) => items[j].message.trim()).join("\n\n");
}

/** As gitedit.rs takes it: oldest first, the message with the last of those that become one. */
export function todoFor(items: TodoItem[]): { id: string; how: string; message: string | null }[] {
  const last = new Map<number, number>();
  const joined = new Set<number>();
  items.forEach((t, i) => {
    if (t.how === "drop") return;
    const l = leaderOf(items, i);
    if (l < 0) return;
    if (!last.has(l)) last.set(l, i); // (newest first: the first seen is the last one in)
    if (t.how === "squash") joined.add(l);
  });
  const says = new Map<number, string>();
  for (const [l, i] of last) if (joined.has(l) || (items[l].text !== undefined && items[l].text!.trim() !== items[l].message.trim())) says.set(i, messageOf(items, l).trim());
  return items.map((t, i) => ({ id: t.id, how: t.how === "squash" ? "fixup" : t.how, message: says.get(i) ?? null })).reverse();
}
