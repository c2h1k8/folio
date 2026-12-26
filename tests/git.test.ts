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

test("git: the pages on the site", async () => {
  const { hostOf } = await import("../src/gitHost.ts");
  for (const u of ["https://github.com/o/r.git", "https://me:secret@github.com/o/r", "git@github.com:o/r.git", "ssh://git@github.com:22/o/r.git/"]) assert.equal(hostOf(u)!.repo, "https://github.com/o/r");
  assert.equal(hostOf("git@github.com:o/r.git")!.propose!("feature/検索"), "https://github.com/o/r/compare/feature/%E6%A4%9C%E7%B4%A2?expand=1");
  assert.equal(hostOf("https://gitlab.example.com/a/b/c.git")!.commit("1a"), "https://gitlab.example.com/a/b/c/-/commit/1a");
  assert.equal(hostOf("git@ssh.dev.azure.com:v3/o/p/r")!.repo, "https://dev.azure.com/o/p/_git/r");
  assert.equal(hostOf("https://code.example.com/o/r.git")!.file, null);
  for (const u of ["", "/srv/r.git", "C:\\src\\r", "../r", "file:///srv/r"]) assert.equal(hostOf(u), null, u);
});

test("dates of files in fields", async () => {
  const { dateInput, dateOfInput, takenMs } = await import("../src/fileDates.ts");
  const t = new Date(2024, 1, 3, 4, 5, 6).getTime();
  assert.equal(dateInput(t), "2024-02-03T04:05:06");
  assert.equal(dateOfInput(dateInput(t)), t);
  assert.equal(dateInput(undefined), "");
  assert.equal(dateOfInput(""), null);
  assert.equal(takenMs("2024-02-03 04:05:06"), t);
  assert.equal(takenMs("@5"), 5000);
  assert.equal(takenMs(null), 0);
});
