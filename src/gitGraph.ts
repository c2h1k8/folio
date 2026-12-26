/** Where each commit's dot goes in the history, and the lines between them. */
export interface GraphRow {
  lane: number;
  color: number;
  /** Lines in the upper half (from above to the dot or on) and the lower half: from lane, to lane, colour. */
  up: [number, number, number][];
  down: [number, number, number][];
}

/** `commits`: children before their parents. */
export function graph(commits: { id: string; parents: string[] }[]): GraphRow[] {
  /** What each lane goes to next. */
  const lanes: ({ id: string; color: number } | null)[] = [];
  let colors = 0;
  const free = () => {
    const i = lanes.indexOf(null);
    return i < 0 ? lanes.length : i;
  };
  return commits.map(({ id, parents }) => {
    const mine = lanes.flatMap((l, i) => (l?.id === id ? [i] : []));
    const lane = mine[0] ?? free();
    const color = lanes[lane]?.color ?? colors++;
    const up = lanes.flatMap((l, i): [number, number, number][] => (l ? [[i, l.id === id ? lane : i, l.color]] : []));
    for (const i of mine) lanes[i] = null;
    const passing = lanes.flatMap((l, i): [number, number, number][] => (l ? [[i, i, l.color]] : []));
    const down = parents.map((p, n): [number, number, number] => {
      // The first parent goes on in the same lane; lanes that wait for the same commit meet there.
      const there = n === 0 ? -1 : lanes.findIndex((l) => l?.id === p);
      if (there >= 0) return [lane, there, lanes[there]!.color];
      const to = n === 0 ? lane : free();
      lanes[to] = { id: p, color: n === 0 ? color : colors++ };
      return [lane, to, lanes[to]!.color];
    });
    while (lanes.length && !lanes.at(-1)) lanes.pop();
    return { lane, color, up, down: [...passing, ...down] };
  });
}

export const lanesOf = (rows: GraphRow[]) => rows.reduce((m, r) => Math.max(m, r.lane + 1, ...r.up.map((l) => l[0] + 1), ...r.down.map((l) => l[1] + 1)), 1);
