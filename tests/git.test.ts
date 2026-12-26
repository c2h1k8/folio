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

test("git: a clash is read as its two sides", async () => {
  const { readClash, clashAt } = await import("../src/gitConflict.ts");
  const c = readClash(["0", "<<<<<<< HEAD", "a", "||||||| x", "o", "=======", "b", "c", ">>>>>>> y", "1", "<<<<<<< HEAD", "=======", "d", ">>>>>>> y"])!;
  assert.deepEqual([c.ours, c.theirs], [["0", "a", "1"], ["0", "b", "c", "1", "d"]]);
  assert.deepEqual([clashAt(c, { a: 1, b: 1 }), clashAt(c, { a: null, b: 4 }), clashAt(c, { a: 0, b: 0 })], [0, 1, -1]);
  assert.equal(readClash(["<<<<<<< HEAD", "a"]), null);
  assert.equal(readClash(["a", "======="]), null);
});

test("git: only the chosen lines change", async () => {
  const { piecesFor } = await import("../src/gitLines.ts");
  const { diffRows } = await import("../src/diff.ts");
  const [a, b] = [["1", "2", "3"], ["1", "二", "x", "3", "4"]];
  const rows = diffRows(a, b);
  const made = (how: "stage" | "unstage", pick: (string | null)[]) =>
    piecesFor(rows, new Set(rows.filter((r) => pick.includes(r.b === null ? null : b[r.b]))), how).flatMap((p) => (p.side === "a" ? a : b).slice(p.from, p.to)).join("");
  assert.equal(made("stage", ["4"]), "1234");
  assert.equal(made("stage", ["二"]), "1二3");
  assert.equal(made("unstage", ["二"]), "12x34");
  assert.equal(made("stage", ["1", "二", "x", "4"]), "1二x34");
});

test("git: commits put in order", async () => {
  const { todoFor, leaderOf, messageOf } = await import("../src/gitTodo.ts");
  const t = (id: string, how: "pick" | "squash" | "fixup" | "edit" | "drop", text?: string) => ({ id, message: id, how, text });
  // Newest first.
  const items = [t("e", "squash"), t("d", "drop"), t("c", "fixup"), t("b", "pick"), t("a", "pick", "A")];
  assert.equal(messageOf(items, leaderOf(items, 0)), "b\n\ne");
  assert.deepEqual(todoFor(items).map((x) => [x.id, x.how, x.message]), [["a", "pick", "A"], ["b", "pick", null], ["c", "fixup", null], ["d", "drop", null], ["e", "fixup", "b\n\ne"]]);
  assert.equal(leaderOf([t("b", "pick"), t("a", "squash")], 1), -1);
});
