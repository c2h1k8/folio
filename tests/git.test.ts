import assert from "node:assert/strict";
import { test } from "node:test";
import { graph, lanesOf } from "../src/gitGraph.ts";

const c = (id: string, ...parents: string[]) => ({ id, parents });
test("a line of commits stays in one lane", () => {
  const g = graph([c("3", "2"), c("2", "1"), c("1")]);
  assert.deepEqual(g.map((r) => r.lane), [0, 0, 0]);
  assert.deepEqual([g[0].up, g[0].down, g[2].up, g[2].down], [[], [[0, 0, 0]], [[0, 0, 0]], []]);
});
test("a merged branch leaves and comes back", () => {
  const g = graph([c("m", "b", "x"), c("x", "a"), c("b", "a"), c("a")]);
  assert.deepEqual(g.map((r) => r.lane), [0, 1, 0, 0]);
  assert.deepEqual(g[0].down, [[0, 0, 0], [0, 1, 1]]);
  // Both go to "a", where the second lane ends.
  assert.deepEqual(g[3].up, [[0, 0, 0], [1, 0, 1]]);
  assert.equal(lanesOf(g), 2);
});
test("two tips; a freed lane is used again", () => {
  const g = graph([c("p", "a"), c("q", "a"), c("a"), c("r")]);
  assert.deepEqual(g.map((r) => r.lane), [0, 1, 0, 0]);
  assert.deepEqual(g[3].up, []);
});
