import { COMMAND_BY_ID } from "./commands";
import { isMac } from "./platform";
import { useStore } from "./store";
export { DEFAULT_GESTURES } from "./settings";

/**
 * Mouse gestures (Tablacus style): hold the right button, draw, release. Directions are
 * U / D / L / R, e.g. "DR" = down then right. A right click without movement still opens the
 * context menu.
 */

export const ARROWS: Record<string, string> = { U: "↑", D: "↓", L: "←", R: "→" };
export const gestureLabel = (g: string) => [...g].map((c) => ARROWS[c] ?? c).join("");

const STEP = 24; // px before a stroke counts

let tracking: { x: number; y: number; path: string; points: [number, number][]; target: EventTarget | null } | null = null;
let suppressMenu = false;
let replaying = false;
let svg: SVGSVGElement | null = null;
let label: HTMLDivElement | null = null;

function overlay() {
  if (!svg) {
    svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "gesture-trail");
    label = document.createElement("div");
    label.className = "gesture-label";
    document.body.append(svg, label);
  }
  return { svg, label: label! };
}

function draw(x: number, y: number) {
  if (!tracking) return;
  const { svg, label } = overlay();
  svg.innerHTML = `<polyline points="${tracking.points.map((p) => p.join(",")).join(" ")}" />`;
  const s = useStore.getState().settings;
  const cmd = COMMAND_BY_ID.get(s.gestures[tracking.path] ?? "");
  label.textContent = tracking.path ? `${gestureLabel(tracking.path)}  ${cmd?.title ?? "（なし）"}` : "";
  label.style.transform = `translate(${x + 14}px, ${y + 14}px)`;
  label.style.display = tracking.path ? "block" : "none";
}

function clear() {
  if (svg) svg.innerHTML = "";
  if (label) label.style.display = "none";
}

export function installGestures() {
  window.addEventListener(
    "mousedown",
    (e) => {
      if (e.button !== 2 || !useStore.getState().settings.gesturesEnabled) return;
      if (!(e.target as HTMLElement).closest(".grid")) return; // the panes only
      tracking = { x: e.clientX, y: e.clientY, path: "", points: [[e.clientX, e.clientY]], target: e.target };
    },
    true,
  );
  window.addEventListener(
    "mousemove",
    (e) => {
      if (!tracking) return;
      tracking.points.push([e.clientX, e.clientY]);
      const dx = e.clientX - tracking.x;
      const dy = e.clientY - tracking.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) >= STEP) {
        const dir = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? "R" : "L") : dy > 0 ? "D" : "U";
        if (!tracking.path.endsWith(dir)) tracking.path += dir;
        tracking.x = e.clientX;
        tracking.y = e.clientY;
      }
      draw(e.clientX, e.clientY);
    },
    true,
  );
  window.addEventListener(
    "mouseup",
    (e) => {
      if (!tracking || e.button !== 2) return;
      const { path, target } = tracking;
      tracking = null;
      clear();
      if (path) {
        suppressMenu = true;
        const id = useStore.getState().settings.gestures[path];
        COMMAND_BY_ID.get(id ?? "")?.run();
        return;
      }
      // macOS opens context menus on mouse down; with gestures on it waits for mouse up instead.
      // (Windows sends the contextmenu event after mouse up anyway.)
      if (isMac && target instanceof Element) {
        replaying = true;
        target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: e.clientX, clientY: e.clientY, button: 2 }));
        replaying = false;
      }
    },
    true,
  );
  window.addEventListener(
    "contextmenu",
    (e) => {
      if (replaying) return;
      if (tracking || suppressMenu) {
        e.preventDefault();
        e.stopPropagation();
        suppressMenu = false;
      }
    },
    true,
  );
}
