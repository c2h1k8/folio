/**
 * Organizing rules: "files in Downloads ending in .pdf → Documents/PDF", "older than 30 days → trash".
 * Every run is a plan first; the plan is shown for confirmation unless the rule runs by itself.
 */
import { api, errText } from "./api";
import { addTagDef } from "./organize";
import { useStore } from "./store";
import type { Entry, Rule, RulePlanItem } from "./types";
import { recordUndo } from "./undo";

const S = () => useStore.getState();
const DAY = 86_400_000;

export const newRule = (): Rule => ({
  id: Math.random().toString(36).slice(2, 10),
  name: "新しいルール",
  enabled: true,
  folder: "",
  exts: "",
  pattern: "",
  olderDays: 0,
  action: "move",
  target: "{yyyy}-{mm}",
  tag: "",
  auto: false,
});

const sepOf = (p: string) => (p.includes("\\") && !p.includes("/") ? "\\" : "/");
const isAbsolute = (p: string) => p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("~");
const pad = (n: number) => String(n).padStart(2, "0");

/** Turns "*.tmp" or "見積" into a test on the name (case ignored). */
export function nameTest(pattern: string): (name: string) => boolean {
  const p = pattern.trim();
  if (!p) return () => true;
  if (!/[*?]/.test(p)) return (n) => n.toLowerCase().includes(p.toLowerCase());
  const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
  return (n) => re.test(n);
}

export function ruleMatches(rule: Rule, e: Entry, now = Date.now()): boolean {
  if (e.isDir || e.name.startsWith(".")) return false;
  const exts = rule.exts.toLowerCase().split(/[\s,]+/).map((x) => x.replace(/^\./, "")).filter(Boolean);
  if (exts.length && !exts.includes(e.ext.toLowerCase())) return false;
  if (!nameTest(rule.pattern)(e.name)) return false;
  if (rule.olderDays > 0 && now - e.modified < rule.olderDays * DAY) return false;
  return true;
}

/** The folder a matching file moves to: tokens filled in, relative names put inside the rule's folder. */
export function moveTarget(rule: Rule, e: Entry, home = ""): string {
  const d = new Date(e.modified || Date.now());
  const sub = rule.target
    .trim()
    .replace(/\{yyyy\}/g, String(d.getFullYear()))
    .replace(/\{mm\}/g, pad(d.getMonth() + 1))
    .replace(/\{dd\}/g, pad(d.getDate()))
    .replace(/\{ext\}/g, e.ext.toLowerCase() || "その他");
  const sep = sepOf(rule.folder);
  if (sub.startsWith("~") && home) return home + sub.slice(1);
  if (isAbsolute(sub)) return sub;
  return `${rule.folder.replace(/[\\/]+$/, "")}${sep}${sub.replace(/[\\/]+/g, sep)}`;
}

/** What the rules would do now (nothing is changed). A file is handled by the first rule that matches it. */
export async function planRules(rules: Rule[]): Promise<{ plan: RulePlanItem[]; errors: string[] }> {
  const home = await api.homeDir().catch(() => "");
  const plan: RulePlanItem[] = [];
  const errors: string[] = [];
  const taken = new Set<string>();
  for (const rule of rules) {
    if (!rule.enabled || !rule.folder) continue;
    if (rule.action === "move" && !rule.target.trim()) continue;
    if (rule.action === "tag" && !rule.tag.trim()) continue;
    try {
      const listing = await api.listDir(rule.folder);
      for (const e of listing.entries) {
        if (taken.has(e.path) || !ruleMatches(rule, e)) continue;
        if (rule.action === "tag" && e.tags?.some((t) => t.name === rule.tag)) continue;
        taken.add(e.path);
        const item: RulePlanItem = { rule: rule.name, path: e.path, name: e.name, action: rule.action };
        if (rule.action === "move") {
          item.dest = moveTarget(rule, e, home);
          const base = rule.folder.replace(/[\\/]+$/, "");
          item.destLabel = item.dest.startsWith(base + sepOf(base)) ? item.dest.slice(base.length + 1).replace(/\\/g, "/") : item.dest;
        }
        if (rule.action === "tag") item.tag = rule.tag.trim();
        plan.push(item);
      }
    } catch (err) {
      errors.push(`${rule.name}: ${errText(err)}`);
    }
  }
  return { plan, errors };
}

/** Carries out a plan. Returns how many items were handled; one undo step reverses all of it. */
export async function runPlan(plan: RulePlanItem[]): Promise<number> {
  const s = S();
  const undo: (() => Promise<void>)[] = [];
  const redo: (() => Promise<void>)[] = [];
  let done = 0;
  const moves = plan.filter((p) => p.action === "move" && p.dest);
  if (moves.length) {
    const sep = (p: string) => sepOf(p);
    const moved = await api.moveToPaths(moves.map((m) => ({ from: m.path, to: `${m.dest}${sep(m.dest!)}${m.name}` })), true);
    undo.push(async () => void (await api.moveToPaths(moved.map((m) => ({ from: m.to, to: m.from })))));
    redo.push(async () => void (await api.moveToPaths(moved)));
    done += moved.length;
  }
  const trash = plan.filter((p) => p.action === "trash").map((p) => p.path);
  if (trash.length) {
    let items = await api.trashPaths(trash);
    undo.push(() => api.untrash(items));
    redo.push(async () => void (items = await api.trashPaths(trash)));
    done += trash.length;
  }
  const byTag = new Map<string, string[]>();
  for (const p of plan) if (p.action === "tag" && p.tag) byTag.set(p.tag, [...(byTag.get(p.tag) ?? []), p.path]);
  for (const [name, paths] of byTag) {
    let def = s.settings.tagDefs.find((t) => t.name === name);
    if (!def) {
      addTagDef(name, 0);
      def = { name, color: 0 };
    }
    const tag = def;
    await api.setTag(paths, tag, true);
    undo.push(async () => void (await api.setTag(paths, tag, false)));
    redo.push(async () => void (await api.setTag(paths, tag, true)));
    done += paths.length;
  }
  const all = (list: (() => Promise<void>)[]) => async () => void (await Promise.all(list.map((f) => f())));
  if (undo.length) recordUndo("整理ルール", all(undo), all(redo));
  S().panes.forEach((p) => void S().refresh(p.tabs[p.active].id));
  return done;
}

/** Settings / command: show what the rules would do, and ask. */
export async function previewRules(only?: string) {
  const s = S();
  const rules = s.settings.rules.filter((r) => !only || r.id === only);
  if (!rules.some((r) => r.enabled && r.folder)) return s.toast({ kind: "info", text: "有効なルールがありません。設定 → 整理ルール で作成してください" });
  const { plan, errors } = await planRules(rules);
  errors.forEach((text) => s.toast({ kind: "error", text }));
  if (!plan.length) return s.toast({ kind: "info", text: "ルールに当てはまるファイルはありません" });
  s.set({ rulesPlan: plan });
}

/** More files than this to trash in one automatic run: nothing is trashed, the list is offered instead. */
export const AUTO_TRASH_LIMIT = 50;

/** How often the automatic rules can run (minutes). */
export const RULE_INTERVALS: [number, string][] = [
  [5, "5 分"],
  [15, "15 分"],
  [30, "30 分"],
  [60, "1 時間"],
  [180, "3 時間"],
  [360, "6 時間"],
  [1440, "1 日"],
];
export const intervalLabel = (min: number) => RULE_INTERVALS.find(([m]) => m === min)?.[1] ?? `${min} 分`;

/**
 * Turning on "auto" for a rule that trashes: first show what it would trash right now, and turn it on
 * once that is confirmed (and done), so a mistake in the rule is seen before it runs unattended.
 */
export async function enableAutoTrash(rule: Rule) {
  const s = S();
  if (!rule.folder) return s.toast({ kind: "info", text: "先に対象フォルダを決めてください" });
  const { plan, errors } = await planRules([{ ...rule, enabled: true }]);
  errors.forEach((text) => s.toast({ kind: "error", text }));
  if (errors.length) return;
  if (!plan.length) {
    setAuto(rule.id, true);
    return s.toast({ kind: "success", text: `「${rule.name}」を自動にしました（今は当てはまるファイルはありません）` });
  }
  s.set({ rulesPlan: plan, rulesAutoFor: rule.id });
}

export const setAuto = (id: string, auto: boolean) =>
  S().updateSettings((st) => ({ rules: st.rules.map((r) => (r.id === id ? { ...r, auto } : r)) }));

/** Rules marked "auto" run every `minutes`, and a little after start. */
export function startAutoRules(minutes: number) {
  const every = Math.max(1, minutes) * 60_000;
  const tick = async () => {
    const rules = S().settings.rules.filter((r) => r.auto);
    if (!rules.length) return;
    let { plan } = await planRules(rules);
    // Many files at once to trash is more likely a rule gone wrong than a normal day: ask instead.
    const trash = plan.filter((p) => p.action === "trash");
    if (trash.length > AUTO_TRASH_LIMIT) {
      plan = plan.filter((p) => p.action !== "trash");
      S().toast({
        kind: "info",
        sticky: true,
        text: `整理ルールでゴミ箱に入れるファイルが ${trash.length} 個あります（${AUTO_TRASH_LIMIT} 個を超えたので、自動では入れませんでした）`,
        action: { label: "確認する", run: () => S().set({ rulesPlan: trash, rulesAutoFor: null }) },
      });
    }
    if (!plan.length) return;
    try {
      const n = await runPlan(plan);
      S().toast({ kind: "success", text: `整理ルールで ${n} 個のファイルを整理しました（${[...new Set(plan.map((p) => p.rule))].join("、")}）。「元に戻す」（u）で戻せます` });
    } catch (e) {
      S().toast({ kind: "error", text: `整理ルール: ${errText(e)}` });
    }
  };
  const first = setTimeout(() => void tick(), Math.min(3 * 60_000, every));
  const timer = setInterval(() => void tick(), every);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
