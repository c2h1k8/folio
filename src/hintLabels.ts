/** Letters to put on `n` things: as short as they can be, none the start of another. */
const LETTERS = "asdfghjklqwertyuiopzxcvbnm";
export function hintLabels(n: number): string[] {
  const l = [""];
  let from = 0;
  while (l.length - from < n || l.length === 1) {
    const end = l[from++];
    for (const c of LETTERS) l.push(c + end);
  }
  // (Built from the last letter back: turned around, no label starts with another.)
  return l
    .slice(from, from + n)
    .map((x) => [...x].reverse().join(""))
    .sort((a, b) => a.length - b.length);
}
