/**
 * Windows: the tray and taskbar icons in the accent colour. The same drawing as
 * src-tauri/icons/src/icon.svg, on a 32 × 32 grid so its edges stay sharp at 16, 32, 64…
 */
import { api } from "./api";
import { isWindows } from "./platform";

const DARK = "#0b0d12";

/** The F: dark as in the title bar, or white on an accent too dark for that (contrast under 4.5). */
export function letterColor(accent: string): string {
  const n = parseInt(accent.slice(1), 16);
  const lum = (hex: number) =>
    [16, 8, 0]
      .map((s) => ((hex >> s) & 255) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  return (lum(n) + 0.05) / (lum(parseInt(DARK.slice(1), 16)) + 0.05) >= 4.5 ? DARK : "#ffffff";
}

export function drawIcon(accent: string, size: number): { size: number; rgba: number[] } {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const c = canvas.getContext("2d")!;
  c.scale(size / 32, size / 32);
  c.fillStyle = accent;
  c.beginPath();
  c.roundRect(0, 0, 32, 32, 7);
  c.fill();
  c.fillStyle = letterColor(accent);
  c.fill(new Path2D("M10 6H24V10H16V14H22V18H16V26H10Z"));
  return { size, rgba: Array.from(c.getImageData(0, 0, size, size).data) };
}

let shown = "";
let timer: number | undefined;

/** Shows the icons in `accent` (after a moment: dragging in the colour picker sends many). */
export function applyAppIcon(accent: string) {
  if (!isWindows || accent === shown) return;
  shown = accent;
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    const px = (n: number) => Math.min(256, Math.round(n * Math.max(1, devicePixelRatio)));
    // Not worth a message when it fails: the default icon stays.
    api.setAppIcon(drawIcon(accent, px(16)), drawIcon(accent, px(32))).catch((e) => console.error("app icon", e));
  }, 150);
}
