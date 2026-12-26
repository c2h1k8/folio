/**
 * Everything by keyboard, on every screen:
 *  - Tab goes through what can be used in the dialog in front, and stays in it. (Done here: the web
 *    view of macOS skips buttons.) A row of buttons that is one choice is one stop, ← → change it.
 *  - Enter on a button is that button only, not also the dialog's own Enter.
 *  - Hints (; or Ctrl+; / ⌘;): letters on everything that can be clicked. Typing them clicks it,
 *    with Shift it is a right click.
 */
import { bindingsOf, chordOf } from "./commands";
import { hintLabels } from "./hintLabels";
import { composing } from "./platform";
import { useStore } from "./store";
import { resizeTerminal, useTerminal } from "./terminal";

const USABLE = "button, a[href], input, select, textarea, video[controls], audio[controls], [role=button], [tabindex]";
/** Buttons that are one choice. */
const CHOICE = ".segments, .swatches, .keys-tabs, .settings-nav, .group-colors, .theme-cards";
const TEXT = "textarea, select, input:not([type=checkbox]):not([type=radio]):not([type=button])";

/** Focuses it when it appears. (As a ref: the same function each time, so not again after each change.) */
export const focusOnce = (el: HTMLElement | null) => el?.focus();

const shown = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";

/** The dialog in front; null on the main screen (and under the large preview, which lets keys through). */
export function dialogInFront(): HTMLElement | null {
  const bubble = document.querySelector<HTMLElement>(".group-editor");
  if (bubble) return bubble;
  const z = (el: Element) => Number(getComputedStyle(el).zIndex) || 0;
  let top: HTMLElement | null = null;
  for (const o of document.querySelectorAll<HTMLElement>(".overlay")) if (shown(o) && !o.querySelector(".preview-modal") && (!top || z(o) >= z(top))) top = o;
  return top;
}

function stops(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(USABLE)].filter((el) => {
    if (el.tabIndex < 0 || el.matches(":disabled") || !shown(el)) return false;
    if (el instanceof HTMLInputElement && el.type === "radio" && !el.checked) return ![...root.querySelectorAll<HTMLInputElement>("input[type=radio]")].some((r) => r.name === el.name && r.checked);
    const group = el.tagName === "BUTTON" ? el.closest(CHOICE) : null;
    const on = group?.querySelector("button.on");
    return !on || on === el;
  });
}

/** Tab, and the arrows along a choice. True when it did something. */
function moveFocus(e: KeyboardEvent, root: HTMLElement): boolean {
  const at = document.activeElement as HTMLElement | null;
  if (e.key === "Tab") {
    const all = stops(root);
    if (!all.length) return true;
    const i = all.indexOf(at!);
    let to = e.shiftKey ? (i < 0 ? all.length - 1 : i - 1) : i + 1;
    // From something that is no stop itself (a list, a button chosen by the mouse): the next one after it.
    if (i < 0 && at && root.contains(at)) {
      const next = all.findIndex((x) => at.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING);
      to = next < 0 ? (e.shiftKey ? all.length - 1 : 0) : e.shiftKey ? next - 1 : next;
    }
    const el = all[(to + all.length) % all.length];
    el.focus();
    if (el instanceof HTMLInputElement && el.matches(TEXT)) el.select();
    el.scrollIntoView({ block: "nearest" });
    return true;
  }
  const group = at?.tagName === "BUTTON" ? at.closest<HTMLElement>(CHOICE) : null;
  if (!group) return false;
  const nav = group.matches(".settings-nav");
  // (↑ ↓ along a row go to the next one of the settings: nothing is changed on the way past.)
  const by = e.key === (nav ? "ArrowDown" : "ArrowRight") ? 1 : e.key === (nav ? "ArrowUp" : "ArrowLeft") ? -1 : 0;
  // From the list of settings into the one that is open.
  if (nav && e.key === "ArrowRight") {
    stops(root).find((x) => x.closest(".settings-body") && !x.matches(".settings-close"))?.focus();
    return true;
  }
  if (!by) return false;
  const all = [...group.querySelectorAll<HTMLElement>("button")].filter((b) => !b.matches(":disabled"));
  const to = all[all.indexOf(at!) + by];
  to?.focus();
  to?.click();
  return true;
}

/** Before anything on the page sees the key. */
export function onCapture(e: KeyboardEvent) {
  // (Settings waiting for a key to assign.)
  if (composing(e) || !useStore.getState().ready || document.querySelector(".key-recording")) return;
  const done = () => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  if (hints) return done(), typeHint(e);
  const target = e.target as HTMLElement;
  const chord = chordOf(e);
  const is = (id: string) => !!chord && bindingsOf(id).includes(chord);
  const text = !!target.closest?.(TEXT) || !!target.closest?.(".term-panel");
  if (useTerminal.getState().open && (is("terminal-taller") || is("terminal-shorter"))) return done(), resizeTerminal(is("terminal-taller") ? 60 : -60);
  const root = dialogInFront();
  // What had the focus is gone (the last item of a list was deleted, say): the screen in front takes the key.
  const left = root && target === document.body && !e.metaKey && !e.ctrlKey && !e.altKey && !useStore.getState().menu ? root.querySelector<HTMLElement>(".dialog[tabindex]") : null;
  if (left) {
    done();
    left.focus();
    left.dispatchEvent(new KeyboardEvent("keydown", { key: e.key, code: e.code, shiftKey: e.shiftKey, repeat: e.repeat, bubbles: true, cancelable: true }));
    return;
  }
  if (is("hints") && (/^(mod|ctrl|alt)\+/.test(chord!) || (root && !text))) return done(), showHints();
  if (!root || !root.contains(target === document.body ? root : target)) return;
  if (useStore.getState().menu) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  // (The box of the folder chooser has its own use for Tab.)
  if ((e.key === "Tab" && !root.querySelector(".picker")) || (e.key.startsWith("Arrow") && !e.shiftKey)) {
    if (moveFocus(e, root)) done();
    return;
  }
  // The browser still clicks it.
  if (e.key === "Enter" && target.closest("button, a, [role=button]") && !target.closest(".dialog.git")) e.stopImmediatePropagation();
}

/** What nothing else made use of, in the dialog in front: scrolling, and moving about in the settings. */
export function onRest(e: KeyboardEvent) {
  if (e.defaultPrevented || composing(e) || e.metaKey || e.ctrlKey || e.altKey || useStore.getState().menu) return;
  const root = dialogInFront();
  const target = e.target as HTMLElement;
  if (!root || target.closest("textarea, select, input[type=number], input[type=range], input[type=radio]")) return;
  const body = root.querySelector<HTMLElement>(".settings-body");
  if (body && (e.key === "ArrowDown" || e.key === "ArrowUp" || (e.key === "ArrowLeft" && !target.matches(TEXT)))) {
    const all = stops(root);
    const inside = all.filter((x) => body.contains(x) && !x.matches(".settings-close"));
    const nav = root.querySelector<HTMLElement>(".settings-nav button.on");
    const i = inside.indexOf(target);
    let to: HTMLElement | null | undefined;
    if (e.key === "ArrowLeft") to = nav;
    else if (i < 0) to = e.key === "ArrowDown" ? (nav ?? inside[0]) : null;
    else to = inside[i + (e.key === "ArrowDown" ? 1 : -1)];
    to?.focus();
    to?.scrollIntoView({ block: "nearest" });
    e.preventDefault();
    return;
  }
  const by = { PageDown: 0.9, PageUp: -0.9, ArrowDown: 0.12, ArrowUp: -0.12 }[e.key];
  const box = by && scroller(root);
  if (!box) return;
  box.scrollBy({ top: box.clientHeight * by });
  e.preventDefault();
}

/** The largest thing in it that scrolls. */
function scroller(root: Element): HTMLElement | null {
  let best: HTMLElement | null = null;
  for (const el of [root, ...root.querySelectorAll("*")] as HTMLElement[]) {
    if (el.scrollHeight <= el.clientHeight + 1 || !/auto|scroll/.test(getComputedStyle(el).overflowY)) continue;
    if (!best || el.clientWidth * el.clientHeight > best.clientWidth * best.clientHeight) best = el;
  }
  return best;
}

const previewRoot = () => document.querySelector(".preview-modal") ?? document.querySelector(".preview");
/** The preview up or down, by parts of its height. */
export function scrollPreview(by: number) {
  const box = previewRoot() && scroller(previewRoot()!);
  box?.scrollBy({ top: box.clientHeight * by });
}
/** Starts or stops the video or sound in the preview. */
export function playPreview() {
  const m = previewRoot()?.querySelector<HTMLMediaElement>("video, audio");
  if (!m) return void useStore.getState().toast({ kind: "info", text: "プレビューに動画や音声がありません（i でプレビューを表示できます）" });
  if (m.paused) void m.play();
  else m.pause();
}

/* ---------- hints ---------- */

let hints: { box: HTMLElement; list: { el: HTMLElement; tag: HTMLElement; label: string }[]; typed: string; back: Element | null } | null = null;

/** The handlers React put on an element. */
function handlersOf(el: Element): Record<string, unknown> {
  const k = Object.keys(el).find((x) => x.startsWith("__reactProps$"));
  return k ? ((el as unknown as Record<string, Record<string, unknown>>)[k] ?? {}) : {};
}

function clickable(el: HTMLElement): boolean {
  if (el.matches(":disabled") || el.closest(".click-hints")) return false;
  // (The rows of the file lists are what the cursor is for.)
  if (el.closest(".flist-scroll, .col") && !el.matches("input, .date-head, .empty-actions button")) return false;
  if (el.matches("button, a[href], input, select, textarea, [role=button], video[controls], audio[controls]")) return true;
  const h = handlersOf(el);
  const big = el.offsetWidth * el.offsetHeight > (window.innerWidth * window.innerHeight) / 5;
  return !big && !!(h.onClick || h.onDoubleClick || (h.onContextMenu && el.offsetHeight < 60));
}

/** On screen, and nothing in front of it. */
function visibleAt(el: HTMLElement): DOMRect | null {
  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) return null;
  for (const [x, y] of [[r.left + r.width / 2, r.top + r.height / 2], [r.left + Math.min(8, r.width / 2), r.top + r.height / 2]]) {
    const hit = document.elementFromPoint(x, y);
    if (hit && (el.contains(hit) || (hit.closest("label")?.contains(el) ?? false))) return r;
  }
  return null;
}

export function showHints() {
  closeHints();
  const found = [...document.querySelectorAll<HTMLElement>("body *")].flatMap((el) => {
    const at = clickable(el) ? visibleAt(el) : null;
    return at ? [{ el, at }] : [];
  });
  if (!found.length) return;
  const labels = hintLabels(found.length);
  const box = document.createElement("div");
  box.className = "click-hints";
  const list = found.map(({ el, at }, i) => {
    const tag = document.createElement("span");
    tag.textContent = labels[i].toUpperCase();
    tag.style.left = `${Math.max(0, Math.min(at.left - 2, window.innerWidth - 26))}px`;
    tag.style.top = `${Math.max(0, at.top - 4)}px`;
    box.append(tag);
    return { el, tag, label: labels[i] };
  });
  document.body.append(box);
  const back = document.activeElement;
  // (So that Japanese input isn't on for the letters.)
  if (back instanceof HTMLElement) back.blur();
  hints = { box, list, typed: "", back };
  for (const ev of ["mousedown", "wheel", "resize", "blur"]) window.addEventListener(ev, giveUp, { capture: true, once: true });
}

function closeHints() {
  hints?.box.remove();
  hints = null;
  for (const ev of ["mousedown", "wheel", "resize", "blur"]) window.removeEventListener(ev, giveUp, { capture: true });
}

function giveUp() {
  const back = hints?.back;
  closeHints();
  if (back instanceof HTMLElement && back.isConnected) back.focus();
}

function typeHint(e: KeyboardEvent) {
  const h = hints!;
  if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(e.key)) return;
  if (e.key === "Backspace") h.typed = h.typed.slice(0, -1);
  else {
    const c = e.code.match(/^Key([A-Z])$/) && !/^[a-z]$/i.test(e.key) ? e.code.slice(3) : e.key;
    const typed = h.typed + c.toLowerCase();
    if (c.length !== 1 || !h.list.some((x) => x.label.startsWith(typed))) return giveUp();
    h.typed = typed;
  }
  const hit = h.list.find((x) => x.label === h.typed);
  if (hit) {
    closeHints();
    return press(hit.el, e.shiftKey);
  }
  for (const x of h.list) {
    const on = x.label.startsWith(h.typed);
    x.tag.hidden = !on;
    x.tag.innerHTML = `<i>${x.label.slice(0, h.typed.length).toUpperCase()}</i>${x.label.slice(h.typed.length).toUpperCase()}`;
  }
}

/** As a click with the mouse in its middle would do. */
function press(el: HTMLElement, right: boolean) {
  const r = el.getBoundingClientRect();
  const at = { bubbles: true, cancelable: true, view: window, clientX: r.left + Math.min(r.width / 2, 40), clientY: r.top + r.height / 2 };
  if (right) {
    el.dispatchEvent(new MouseEvent("contextmenu", { ...at, button: 2 }));
    // The menu can then be used at once.
    const { menu, set } = useStore.getState();
    if (menu) set({ menu: { ...menu, keyboard: true } });
    return;
  }
  if (el.matches(TEXT) || el.matches("video, audio")) {
    el.focus();
    if (el instanceof HTMLInputElement || el instanceof HTMLSelectElement) {
      try {
        if (el.matches("select, [type=color]")) el.showPicker();
        else if (el.matches("[type=text], :not([type])")) (el as HTMLInputElement).select();
      } catch {
        // (Not on this system: it has the keyboard, Space opens it.)
      }
    }
    return;
  }
  const main = !dialogInFront();
  el.dispatchEvent(new MouseEvent("mousedown", at));
  window.dispatchEvent(new MouseEvent("mouseup", at));
  if (!main) el.focus();
  el.click();
  // On the main screen the keys go on to the list.
  if (main && document.activeElement === el) el.blur();
}
