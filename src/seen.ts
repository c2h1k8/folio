/** A folder as it was when last looked at (no imports, so it can be tested on its own). */
export interface Seen {
  at: number;
  /** By name: [modified, size]; 0 for a folder. */
  items: Record<string, [number, number] | 0>;
}
type Item = { name: string; isDir: boolean; modified: number; size: number };

export function diffSeen(before: Seen, now: Item[]) {
  const added: string[] = [];
  const changed: string[] = [];
  const left = new Set(Object.keys(before.items));
  for (const e of now) {
    const was = Object.hasOwn(before.items, e.name) ? before.items[e.name] : undefined;
    left.delete(e.name);
    if (was === undefined) added.push(e.name);
    // (A folder's date changes for no visible reason: only whether it is there counts.)
    else if (was && !e.isDir && (was[0] !== e.modified || was[1] !== e.size)) changed.push(e.name);
  }
  return { added, changed, removed: [...left] };
}
