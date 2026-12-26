// Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { predict, type Item } from "../src/predict.ts";

const item = (name: string, dir = "/d/", isDir = false): Item => ({ path: dir + name, name, isDir });
/** Renames the first files of the list by hand and gives the names suggested for the others. */
function suggest(names: string[], renames: Record<string, string>, taken: string[] = []) {
  const order = names.map((n) => item(n));
  const got = predict(Object.entries(renames).map(([f, to]) => ({ from: item(f), to })), order, (_, n) => taken.includes(n));
  return got && Object.fromEntries([...got].map(([p, n]) => [p.slice(3), n]));
}

test("numbers of the old name in another width", () => {
  assert.deepEqual(suggest(["IMG_001.jpg", "IMG_002.jpg", "IMG_003.jpg", "IMG_010.jpg", "memo.txt"], { "IMG_001.jpg": "京都_01.jpg", "IMG_002.jpg": "京都_02.jpg" }), {
    "IMG_003.jpg": "京都_03.jpg",
    "IMG_010.jpg": "京都_10.jpg",
  });
});
test("numbered in the order of the list", () => {
  assert.deepEqual(suggest(["IMG_4821.jpg", "IMG_4822.jpg", "IMG_4830.jpg"], { "IMG_4821.jpg": "京都_01.jpg", "IMG_4822.jpg": "京都_02.jpg" }), { "IMG_4830.jpg": "京都_03.jpg" });
  assert.deepEqual(suggest(["海.png", "山道.png", "z.png", "9.png"], { "海.png": "旅1.png", "山道.png": "旅2.png" }), { "z.png": "旅3.png", "9.png": "旅4.png" });
});
test("a piece replaced, whole pieces only", () => {
  assert.deepEqual(suggest(["会議_A.txt", "会議_B社.txt", "議事録.txt", "新会議.txt", "2024会議.txt"], { "会議_A.txt": "定例_A.txt", "会議_B社.txt": "定例_B社.txt" }), null);
  assert.deepEqual(suggest(["会議_A.txt", "会議_B社.txt", "会議_最終版.txt", "議事録.txt"], { "会議_A.txt": "定例_A.txt", "会議_B社.txt": "定例_B社.txt" }), { "会議_最終版.txt": "定例_最終版.txt" });
});
test("something added in front or at the end", () => {
  assert.deepEqual(suggest(["見積 A.pdf", "請求.pdf", "x 9.pdf", "済_y.pdf"], { "見積 A.pdf": "済_見積 A.pdf", "請求.pdf": "済_請求.pdf" }), { "x 9.pdf": "済_x 9.pdf" });
  assert.deepEqual(suggest(["a.pdf", "b2.pdf", "c.pdf"], { "a.pdf": "a_old.pdf", "b2.pdf": "b2_old.pdf" }), { "c.pdf": "c_old.pdf" });
});
test("something removed", () => {
  assert.deepEqual(suggest(["a - コピー.txt", "b - コピー.txt", "c - コピー.txt", "d.txt"], { "a - コピー.txt": "a.txt", "b - コピー.txt": "b.txt" }), { "c - コピー.txt": "c.txt" });
});
test("pieces rearranged", () => {
  assert.deepEqual(suggest(["2024-05-01 会議.md", "2024-06-12 面談.md", "2025-01-03 資料.md"], { "2024-05-01 会議.md": "会議_20240501.md", "2024-06-12 面談.md": "面談_20240612.md" }), {
    "2025-01-03 資料.md": "資料_20250103.md",
  });
});
test("case and extension", () => {
  assert.deepEqual(suggest(["ABC.JPEG", "DEF.JPEG", "GHI.JPEG"], { "ABC.JPEG": "abc.jpg", "DEF.JPEG": "def.jpg" }), { "GHI.JPEG": "ghi.jpg" });
  assert.deepEqual(suggest(["a.htm", "b.htm", "c.htm", "d.css"], { "a.htm": "a.html", "b.htm": "b.html" }), { "c.htm": "c.html" });
});
test("no suggestion when nothing follows", () => {
  assert.equal(suggest(["a.txt", "b.txt", "c.txt"], { "a.txt": "a_x.txt" }), null);
  assert.equal(suggest(["a.txt", "b.txt", "c.txt"], { "a.txt": "報告.txt", "b.txt": "見積.txt" }), null);
  assert.equal(suggest(["a.txt", "b.txt"], { "a.txt": "a_x.txt", "b.txt": "b_x.txt" }), null);
});
test("names in use are left out, an earlier unrelated rename doesn't matter", () => {
  assert.deepEqual(suggest(["a.txt", "b.txt", "c.txt", "d.txt"], { "a.txt": "a_x.txt", "b.txt": "b_x.txt" }, ["c_x.txt"]), { "d.txt": "d_x.txt" });
  assert.deepEqual(suggest(["q.txt", "a.txt", "b.txt", "c.txt"], { "q.txt": "報告.txt", "a.txt": "a_x.txt", "b.txt": "b_x.txt" }), { "c.txt": "c_x.txt" });
});
test("the same name in different folders is fine", () => {
  const order = ["/d/1/", "/d/2/", "/d/3/"].map((d) => item("scan_old.pdf", d));
  const got = predict(order.slice(0, 2).map((from) => ({ from, to: "scan.pdf" })), order);
  assert.deepEqual([...got!], [["/d/3/scan_old.pdf", "scan.pdf"]]);
});
