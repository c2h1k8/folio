/** Colour themes: the surfaces and text; the accent is chosen on its own. */
export interface Palette {
  /** "" = the standard one, which is in styles.css. */
  id: string;
  label: string;
  bg: string;
  bg2: string;
  panel: string;
  panel2: string;
  line: string;
  line2: string;
  text: string;
  text2: string;
  dim: string;
}

const p = (id: string, label: string, c: string): Palette => {
  const [bg, bg2, panel, panel2, line, line2, text, text2, dim] = c.split(" ").map((x) => `#${x}`);
  return { id, label, bg, bg2, panel, panel2, line, line2, text, text2, dim };
};

export const PALETTES: Record<"dark" | "light", Palette[]> = {
  dark: [
    p("", "標準", "0f1116 13161c 171a21 1e222b 252a35 323847 e6e9f0 a5acbc 7d859a"),
    p("ink", "墨", "121212 171717 1c1c1c 252525 2d2d2d 3c3c3c ececec b0b0b0 8c8c8c"),
    p("indigo", "藍", "0b1524 0f1b2d 132237 1a2c45 203550 2e4768 e3ecf8 a3b5cd 8296b1"),
    p("forest", "森", "0f1512 131b17 18221d 202d26 28372f 384b41 e5efe9 a6b8ad 82968b"),
    p("coffee", "珈琲", "17120f 1d1713 241d18 2f2620 392e27 4c3e35 f2e9e1 c0b0a2 9c8b7b"),
    p("black", "漆黒", "000000 070707 0b0b0b 161616 242424 363636 ffffff c4c4c4 959595"),
  ],
  light: [
    p("", "標準", "eef0f5 e4e7ee ffffff f1f3f8 e1e4ec cfd4df 1d2230 4b5367 666d80"),
    p("white", "白", "f7f7f7 efefef ffffff f5f5f5 e4e4e4 cfcfcf 1a1a1a 4d4d4d 6b6b6b"),
    p("paper", "紙", "f1ebdf e8e0d0 fbf7ee f3ecdd e5dcc9 d2c6ae 33291c 5c4f3d 6d5e44"),
    p("sky", "空", "e6eff8 d9e6f3 fbfdff eef5fb d7e4f0 bfd1e3 172433 42566c 53667a"),
    p("leaf", "若葉", "eaf1e8 dee8dc fcfefb f0f6ee dbe6d8 c3d3bf 1c2a1d 475a48 566857"),
  ],
};

const VARS: [string, keyof Palette][] = [
  ["--bg", "bg"], ["--bg-2", "bg2"], ["--panel", "panel"], ["--panel-2", "panel2"], ["--line", "line"],
  ["--line-2", "line2"], ["--text", "text"], ["--text-2", "text2"], ["--dim", "dim"],
];

export const paletteOf = (dark: boolean, id: string): Palette => {
  const all = PALETTES[dark ? "dark" : "light"];
  return all.find((x) => x.id === id) ?? all[0];
};

export function applyPalette(root: HTMLElement, dark: boolean, id: string) {
  const c = paletteOf(dark, id);
  for (const [name, key] of VARS) {
    if (c.id) root.style.setProperty(name, c[key]);
    else root.style.removeProperty(name);
  }
  if (c.id) root.style.setProperty("--glass", `color-mix(in srgb, ${dark ? c.panel2 : c.panel} 96%, transparent)`);
  else root.style.removeProperty("--glass");
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const mix = (a: number[], b: number[], part: number) => a.map((v, i) => v * part + b[i] * (1 - part));
const light = (c: number[]) => {
  const [r, g, b] = c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a: number[], b: number[]) => {
  const [x, y] = [light(a), light(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
/** What accent-coloured text stands on: the theme's surfaces, plain and tinted with the accent. */
export const accentGrounds = (accent: string, on: Palette) => [on.bg2, on.panel, on.panel2].flatMap((c) => [rgb(c), mix(rgb(accent), rgb(c), 0.16)]);

/** The accent for text and icons: darker (or lighter, on dark) by as much as it takes to be read. */
export function accentText(accent: string, on: Palette): string {
  const to = light(rgb(on.panel)) > 0.4 ? [0, 0, 0] : [255, 255, 255];
  const grounds = accentGrounds(accent, on);
  let c = rgb(accent);
  for (let part = 1; part >= 0; part -= 0.04) {
    c = mix(rgb(accent), to, part).map(Math.round);
    if (grounds.every((g) => contrast(c, g) >= 4.5)) break;
  }
  return `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}
