/**
 * Tab groups: a named, coloured run of tabs in one pane that folds into a chip in the tab bar.
 * A group's tabs always sit next to each other; it goes away with its last tab.
 */
import { pruneGroups, useStore } from "./store";
import type { Pane, Tab, TabGroup } from "./types";

const S = () => useStore.getState();

/** Group colours (index stored in TabGroup.color: only ever append, so saved groups keep theirs). */
export const GROUP_COLORS = ["#8ea2ff", "#5fd4a8", "#f2cf4a", "#ff6464", "#b48cff", "#4cc9f0", "#9a9aa0", "#ff8cc8", "#ff9a48"];
export const GROUP_COLOR_NAMES = ["青", "緑", "黄", "赤", "紫", "水色", "グレイ", "ピンク", "オレンジ"];
/** The order colours are offered in (round the colour wheel, grey last), and new groups take the first unused. */
export const GROUP_COLOR_ORDER = [0, 5, 1, 2, 8, 3, 7, 4, 6];

function updatePane(paneIdx: number, f: (p: Pane) => Pane) {
  S().set({ panes: S().panes.map((p, i) => (i === paneIdx ? pruneGroups(f(p)) : p)) });
}

/** Moves tab `tabIdx` to sit right after the last tab of `groupId` (or stays if already there). */
function placeInGroup(p: Pane, tabIdx: number, groupId: string): Pane {
  const tab = p.tabs[tabIdx];
  const activeId = p.tabs[p.active]?.id;
  const rest = p.tabs.filter((_, i) => i !== tabIdx);
  let at = -1;
  rest.forEach((t, i) => t.group === groupId && (at = i));
  const tabs = [...rest];
  tabs.splice(at < 0 ? Math.min(tabIdx, tabs.length) : at + 1, 0, { ...tab, group: groupId });
  return { ...p, tabs, active: Math.max(0, tabs.findIndex((t) => t.id === activeId)) };
}

/** Takes a tab out of its group; it moves to just after the group so the group stays together. */
function leaveGroup(p: Pane, tabIdx: number): Pane {
  const tab = p.tabs[tabIdx];
  if (!tab.group) return p;
  const activeId = p.tabs[p.active]?.id;
  const rest = p.tabs.filter((_, i) => i !== tabIdx);
  let at = -1;
  rest.forEach((t, i) => t.group === tab.group && (at = i));
  const tabs = [...rest];
  tabs.splice(at < 0 ? tabIdx : at + 1, 0, { ...tab, group: undefined });
  return { ...p, tabs, active: Math.max(0, tabs.findIndex((t) => t.id === activeId)) };
}

/** How a group is named in menus: its name, or its tab count when it has none. */
export function groupLabel(p: Pane, g: TabGroup): string {
  return g.name || `${p.tabs.filter((t) => t.group === g.id).length} 個のタブ`;
}

/** Opens the group's bubble (name and colour) under its label. */
export function editGroup(paneIdx: number, groupId: string) {
  S().set({ menu: null, groupEditor: { pane: paneIdx, group: groupId } });
}

/** Puts the tab in a new, unnamed group right away and opens its bubble to name it. */
export function newGroup(paneIdx: number, tabIdx: number) {
  const pane = S().panes[paneIdx];
  if (!pane?.tabs[tabIdx]) return;
  const used = new Set(pane.groups.map((g) => g.color));
  const color = GROUP_COLOR_ORDER.find((i) => !used.has(i)) ?? GROUP_COLOR_ORDER[0];
  const g: TabGroup = { id: crypto.randomUUID(), name: "", color, collapsed: false };
  const id = pane.tabs[tabIdx].id;
  updatePane(paneIdx, (p) => {
    const i = p.tabs.findIndex((t) => t.id === id);
    if (i < 0) return p;
    // Out of its old group first (that one stays together), then into the new one.
    const left = leaveGroup(p, i);
    return placeInGroup({ ...left, groups: [...left.groups, g] }, left.tabs.findIndex((t) => t.id === id), g.id);
  });
  editGroup(paneIdx, g.id);
}

/** A new tab at the end of the group (it opens the folder of the tab in front, like the + button). */
export function newTabInGroup(paneIdx: number, groupId: string) {
  const s = S();
  const pane = s.panes[paneIdx];
  let last = -1;
  pane?.tabs.forEach((t, i) => t.group === groupId && (last = i));
  if (last < 0) return;
  const path = s.tab(paneIdx).path;
  if (pane.groups.find((g) => g.id === groupId)?.collapsed) patchGroup(paneIdx, groupId, { collapsed: false });
  s.activateTab(paneIdx, last);
  // A new tab opens next to the tab in front and joins its group.
  S().newTab(paneIdx, path, undefined, true);
}

export function addToGroup(paneIdx: number, tabIdx: number, groupId: string) {
  updatePane(paneIdx, (p) => {
    const id = p.tabs[tabIdx]?.id;
    if (!id) return p;
    const left = leaveGroup(p, tabIdx);
    return placeInGroup(left, left.tabs.findIndex((t) => t.id === id), groupId);
  });
}

export function ungroup(paneIdx: number, tabIdx: number) {
  updatePane(paneIdx, (p) => (p.tabs[tabIdx] ? leaveGroup(p, tabIdx) : p));
}

export function patchGroup(paneIdx: number, groupId: string, patch: Partial<TabGroup>) {
  updatePane(paneIdx, (p) => ({ ...p, groups: p.groups.map((g) => (g.id === groupId ? { ...g, ...patch } : g)) }));
}

export function toggleGroup(paneIdx: number, groupId: string) {
  const g = S().panes[paneIdx]?.groups.find((x) => x.id === groupId);
  if (g) patchGroup(paneIdx, groupId, { collapsed: !g.collapsed });
}

/** Dissolves the group: its tabs stay, ungrouped. */
export function dissolveGroup(paneIdx: number, groupId: string) {
  updatePane(paneIdx, (p) => ({ ...p, tabs: p.tabs.map((t) => (t.group === groupId ? { ...t, group: undefined } : t)) }));
}

/** Closes every tab of the group (pinned ones stay). */
export function closeGroup(paneIdx: number, groupId: string) {
  const s = S();
  const pane = s.panes[paneIdx];
  const closing = pane.tabs.filter((t) => t.group === groupId && !t.pinned);
  if (closing.length === pane.tabs.length) {
    // Keep one tab in the pane.
    closing.pop();
  }
  for (const t of closing) {
    const i = S().panes[paneIdx].tabs.findIndex((x) => x.id === t.id);
    if (i >= 0) S().closeTab(paneIdx, i);
  }
  dissolveGroup(paneIdx, groupId);
}

/** The tabs a tab bar shows: a folded group shows only its chip (and the tab in front, if it's in there). */
export function shownInBar(p: Pane, i: number): boolean {
  const t: Tab = p.tabs[i];
  if (!t.group) return true;
  const g = p.groups.find((x) => x.id === t.group);
  return !g?.collapsed || i === p.active;
}

/** The nth tab as the tab bar shows them (-1: the last). */
export function goToTab(n: number) {
  const s = S();
  const p = s.panes[s.activePane];
  const i = p.tabs.map((_, k) => k).filter((k) => shownInBar(p, k)).at(n);
  if (i !== undefined) s.activateTab(s.activePane, i);
}

/* commands: on the active tab */
const activeTab = () => {
  const s = S();
  return { pi: s.activePane, ti: s.panes[s.activePane].active, tab: s.tab() };
};
export const newGroupFromActive = () => {
  const { pi, ti } = activeTab();
  newGroup(pi, ti);
};
export const toggleActiveGroup = () => {
  const { pi, tab } = activeTab();
  if (tab.group) toggleGroup(pi, tab.group);
  else S().toast({ kind: "info", text: "このタブはグループに入っていません" });
};
export const ungroupActive = () => {
  const { pi, ti } = activeTab();
  ungroup(pi, ti);
};

export const editActiveGroup = () => {
  const s = useStore.getState();
  const id = s.tab().group;
  if (id) return editGroup(s.activePane, id);
  s.toast({ kind: "info", text: "このタブはグループに入っていません（t g で新しいグループに入れられます）" });
};
