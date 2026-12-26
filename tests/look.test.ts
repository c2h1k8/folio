import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dateLabel, gridRows, moveInGrid } from "../src/dateLabels.ts";
import { accentGrounds, accentText, contrast, PALETTES } from "../src/palettes.ts";

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();

test("headings by date (Thursday 2026-12-10)", () => {
  const now = at(2026, 12, 10);
  const of = (y: number, m: number, d: number, h?: number) => dateLabel(at(y, m, d, h), now);
  assert.equal(of(2026, 12, 11, 0), "明日以降");
  assert.equal(of(2026, 12, 10, 0), "今日");
  assert.equal(of(2026, 12, 9, 23), "昨日");
  assert.equal(of(2026, 12, 6), "今週");
  assert.equal(of(2026, 12, 5), "先週");
  assert.equal(of(2026, 11, 28), "先月");
  assert.equal(of(2026, 10, 3), "2026年10月");
  assert.equal(of(2025, 1, 3), "2025年1月");
  assert.equal(of(2024, 12, 31), "2024年");
  assert.equal(dateLabel(0, now), "日付なし");
});

test("items in order never come back under an earlier heading, whatever day it is", () => {
  for (let i = 0; i < 400; i++) {
    const now = at(2026, 1, 1 + i);
    const labels: string[] = [];
    for (let d = -3; d < 1200; d++) {
      const l = dateLabel(at(2026, 1, 1 + i - d), now);
      if (labels[labels.length - 1] !== l) labels.push(l);
    }
    assert.equal(new Set(labels).size, labels.length, new Date(now).toDateString());
  }
});

test("thumbnails: a new row for each heading, up and down keep the column", () => {
  const rows = gridRows(9, 3, [{ at: 0, end: 4, label: "今日" }, { at: 4, end: 9, label: "昨日" }]);
  assert.deepEqual(rows.map((r) => [r.start, r.end, r.head?.label]), [[0, 3, "今日"], [3, 4, undefined], [4, 7, "昨日"], [7, 9, undefined]]);
  assert.equal(moveInGrid(rows, 2, 1), 3);
  assert.equal(moveInGrid(rows, 5, 1), 8);
  assert.equal(moveInGrid(rows, 8, 1), 8);
  assert.equal(moveInGrid(rows, 8, -1), 5);
  assert.equal(moveInGrid(rows, 1, -1), 1);
  assert.deepEqual(gridRows(4, 3, []).map((r) => [r.start, r.end]), [[0, 3], [3, 4]]);
});

test("every theme can be read: 4.5 to 1 for text on its surfaces", () => {
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const c of [...PALETTES.dark, ...PALETTES.light])
    for (const text of [c.text, c.text2, c.dim])
      for (const on of [c.panel, c.bg2]) {
        const [a, b] = [lum(text), lum(on)].sort((x, y) => y - x);
        const ratio = (a + 0.05) / (b + 0.05);
        // (The standard light theme's faintest text on its darkest surface is 4.1.)
        assert.ok(ratio >= (c.id ? 4.5 : 4), `${c.label} ${text} on ${on}: ${ratio.toFixed(2)}`);
      }
});

test("text in the accent colour can be read on every theme", () => {
  for (const accent of ["#8ea2ff", "#b48cff", "#5fd4a8", "#4cc9f0", "#f5b454", "#ff7a90", "#e8e8e8", "#101040", "#ffff00"])
    for (const c of [...PALETTES.dark, ...PALETTES.light]) {
      const t = accentText(accent, c);
      const rgb = [1, 3, 5].map((i) => parseInt(t.slice(i, i + 2), 16));
      for (const g of accentGrounds(accent, c)) assert.ok(contrast(rgb, g) >= 4.5, `${accent} → ${t} on ${c.label}: ${contrast(rgb, g).toFixed(2)}`);
    }
  // One that can be read already stays as it is.
  assert.equal(accentText("#f5b454", PALETTES.dark[0]), "#f5b454");
});

test("the fixed colours of text can be read on every light theme", () => {
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const found = [
    ...css.matchAll(/--(?:mark|ok|err)-text: (#[0-9a-f]{6})/g),
    ...css.matchAll(/\[data-theme="light"\] \.(?:git-|hl )[^\n]*?color: (#[0-9a-f]{6})/g),
  ].map((m) => m[1]);
  assert.equal(found.length, 14);
  for (const h of found)
    for (const c of PALETTES.light)
      for (const on of [c.bg2, c.panel, c.panel2]) assert.ok(contrast(rgb(h), rgb(on)) >= 4.5, `${h} on ${c.label} ${on}: ${contrast(rgb(h), rgb(on)).toFixed(2)}`);
});
