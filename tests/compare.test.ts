import assert from "node:assert/strict";
import { test } from "node:test";
import { colorOf, parseColor } from "../src/colors.ts";
import { align, diffRows, diffWords } from "../src/diff.ts";
import { NEW_RULE, newNames, stamp } from "../src/rename.ts";

const show = (a: string, b: string) => diffRows(a.split(""), b.split("")).map((r) => (r.a === null ? "" : a[r.a]) + (r.same ? "=" : "|") + (r.b === null ? "" : b[r.b])).join(" ");
test("lines stand next to each other", () => {
  assert.equal(show("abcd", "axcde"), "a=a b|x c=c d=d |e");
  assert.equal(show("", "ab"), "|a |b");
  assert.equal(diffRows(["a  b"], ["a b"], true)[0].same, true);
});
test("big texts: every line once, in order", () => {
  const a = Array.from({ length: 6000 }, (_, i) => (i % 7 ? `line ${i}` : "}"));
  const b = a.filter((_, i) => i % 50 !== 3).map((l, i) => (i % 40 === 1 ? l + "!" : l));
  const rows = diffRows(a, b);
  assert.deepEqual(rows.map((r) => r.a).filter((x) => x !== null), a.map((_, i) => i));
  assert.deepEqual(rows.map((r) => r.b).filter((x) => x !== null), b.map((_, i) => i));
  assert.ok(rows.every((r) => !r.same || a[r.a!] === b[r.b!]));
  assert.ok(rows.filter((r) => r.same).length > 5500);
  const c = Array.from({ length: 3000 }, (_, i) => `x${i}`);
  assert.equal(align(c, c.map((x) => x + "y")).length, 0);
});
test("words in a line", () => {
  assert.deepEqual(diffWords("金額 100 円", "金額 250 円"), [[["金額 ", false], ["100", true], [" 円", false]], [["金額 ", false], ["250", true], [" 円", false]]]);
});
test("names", () => {
  const items = [{ name: "IMG_1.JPG", path: "/旅行/IMG_1.JPG", isDir: false, modified: 0, taken: new Date(2026, 4, 3, 9, 8, 7).getTime() }, { name: "ＡＢＣ　１？.txt", path: "/旅行/x", isDir: false, modified: new Date(2026, 0, 2).getTime() }];
  assert.deepEqual(newNames(items, { ...NEW_RULE, mode: "template", template: "{taken:YYYY-MM-DD_hhmmss}_{parent}{ext}" }).names, ["2026-05-03_090807_旅行.JPG", "2026-01-02_000000_旅行.txt"]);
  assert.deepEqual(newNames(items, { ...NEW_RULE, caseMode: "narrow" }).names, ["IMG_1.JPG", "ABC 1？.txt"]);
  assert.deepEqual(newNames(items, { ...NEW_RULE, find: "img", repl: "$&" }).names[0], "$&_1.JPG");
  assert.deepEqual(newNames(items, { ...NEW_RULE, mode: "text" }, "a.jpg\r\nb.txt\n").names, ["a.jpg", "b.txt"]);
  assert.match(newNames(items, { ...NEW_RULE, mode: "text" }, "a.jpg").error, /2 行必要/);
  assert.equal(stamp(new Date(2026, 11, 1, 5, 6).getTime(), "MM-mm"), "12-06");
});
test("colours: the first rule that fits", () => {
  const now = 100 * 86400e3;
  const e = (name: string, days: number, size = 1) => ({ name, ext: name.split(".")[1] ?? "", isDir: false, modified: now - days * 86400e3, size });
  const rules = [{ by: "newer" as const, value: "1", color: "#222222" }, { by: "ext" as const, value: "*.pdf, xls", color: "#333333" }, { by: "larger" as const, value: "100", color: "#444444" }];
  assert.deepEqual([e("a.pdf", 0.5), e("a.pdf", 5), e("a.txt", 5), e("a.txt", 5, 2e8)].map((x) => colorOf(x, rules, now)), ["#222222", "#333333", "", "#444444"]);
  assert.deepEqual(["f80", " #FF8800", "red", "#12345"].map(parseColor), ["#ff8800", "#ff8800", null, null]);
});
