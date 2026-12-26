import assert from "node:assert/strict";
import { test } from "node:test";
import { chain, expand } from "../src/placeholders.ts";
import { diffSeen } from "../src/seen.ts";
import { predictMove, type Item } from "../src/predict.ts";

const ctx = { files: ["/a b/it's.txt", "/a b/{dir}.tar.gz"], dir: "/a b", other: "/o", input: "x y" };

test("files go in quoted for the shell", () => {
  assert.deepEqual(expand("cat {files} > {dir}/out", ctx, "sh"), [`cat '/a b/it'\\''s.txt' '/a b/{dir}.tar.gz' > '/a b'/out`]);
  assert.deepEqual(expand("code {files}", { ...ctx, files: ["C:\\My Docs\\a&b.txt"] }, "cmd"), [`code "C:\\My Docs\\a&b.txt"`]);
  assert.deepEqual(expand("x {dir}", { ...ctx, dir: "C:\\" }, "cmd"), [`x "C:\\\\"`]);
  assert.deepEqual(expand("x {input}", { ...ctx, input: "it's" }, "powershell"), [`x 'it''s'`]);
});
test("once for each file; other braces are left alone", () => {
  const lines = expand("conv {file} {stem}.png {other} ${HOME} {foo}", ctx, "sh");
  assert.deepEqual(lines, [`conv '/a b/it'\\''s.txt' 'it'\\''s'.png '/o' \${HOME} {foo}`, `conv '/a b/{dir}.tar.gz' '{dir}.tar'.png '/o' \${HOME} {foo}`]);
  assert.equal(chain(["a", "b"], "cmd"), "a & b");
});
test("moving the rest: same kind and the words in common", () => {
  const i = (name: string, isDir = false): Item => ({ path: "/d/" + name, name, isDir });
  const rest = [i("請求書_C社.pdf"), i("請求書_C社.xlsx"), i("見積書_C社.pdf"), i("請求書", true), i("2026請求書.pdf")];
  assert.deepEqual(predictMove([[i("請求書_A社.pdf")], [i("請求書_B社.pdf")]], rest)?.map((x) => x.name), ["請求書_C社.pdf", "2026請求書.pdf"]);
  assert.equal(predictMove([[i("請求書_A社.pdf"), i("請求書_B社.pdf")]], rest), null, "one step is no pattern");
  assert.equal(predictMove([[i("a.pdf")], [i("b.pdf")]], rest), null, "nothing in common but the kind");
});
test("what changed since a folder was last seen", () => {
  const f = (name: string, modified: number, size = 1, isDir = false) => ({ name, modified, size, isDir });
  const before = { at: 0, items: { "a.txt": [1, 1] as [number, number], "b.txt": [1, 1] as [number, number], "gone.txt": [1, 1] as [number, number], dir: 0 as const } };
  assert.deepEqual(diffSeen(before, [f("a.txt", 1), f("b.txt", 2), f("dir", 9, 0, true), f("constructor", 1)]), { added: ["constructor"], changed: ["b.txt"], removed: ["gone.txt"] });
});

test("hints: short, and none the start of another", async () => {
  const { hintLabels } = await import("../src/hintLabels.ts");
  for (const n of [1, 5, 26, 27, 80, 700]) {
    const l = hintLabels(n);
    assert.equal(new Set(l).size, n);
    assert.ok(!l.some((a) => l.some((b) => a !== b && b.startsWith(a))), String(n));
  }
  assert.ok(hintLabels(26).every((x) => x.length === 1));
  assert.ok(hintLabels(80).filter((x) => x.length === 1).length > 15);
});
