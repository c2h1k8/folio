/** Dialogs for organizing: photos into dated folders, and confirming what the rules will do. */
import { useEffect, useMemo, useState } from "react";
import { api, errText } from "../api";
import { composing } from "../platform";
import { AUTO_TRASH_LIMIT, intervalLabel, runPlan, setAuto } from "../rules";
import { useStore } from "../store";
import { recordUndo } from "../undo";
import { formatSize } from "../view";

const pad = (n: number) => String(n).padStart(2, "0");
const FOLDERS: [string, string][] = [
  ["{yyyy}/{mm}", "2026/03"],
  ["{yyyy}/{yyyy}-{mm}-{dd}", "2026/2026-03-14"],
  ["{yyyy}-{mm}", "2026-03"],
  ["", "作らない"],
];
const NAMES: [string, string][] = [
  ["keep", "そのまま"],
  ["date", "撮影日時（2026-03-14_093012）"],
  ["date-name", "撮影日時＋元の名前"],
];

interface Plan {
  from: string;
  to: string;
  /** Shown in the list: "2026/03/IMG_0001.jpg". */
  label: string;
  noDate: boolean;
}

const sepOf = (p: string) => (p.includes("\\") && !p.includes("/") ? "\\" : "/");
const parentOf = (p: string) => p.replace(/[\\/][^\\/]+$/, "");
const nameOf = (p: string) => p.slice(p.replace(/\\/g, "/").lastIndexOf("/") + 1);

/** Photos → folders by the date they were taken (from EXIF; the file's date when there is none). */
export function PhotoOrganize() {
  const paths = useStore((s) => s.photoOrganize);
  const [folder, setFolder] = useState("{yyyy}/{mm}");
  const [naming, setNaming] = useState("keep");
  const [fallback, setFallback] = useState(true);
  const [dates, setDates] = useState<(string | null)[] | null>(null);
  const [mtimes, setMtimes] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  /** Online-only photos: left where they are unless the user has them downloaded to read the date. */
  const [online, setOnline] = useState<{ paths: Set<string>; bytes: number } | null>(null);

  useEffect(() => {
    let alive = true;
    setDates(null);
    setOnline(null);
    setBusy(false);
    if (!paths) return;
    const tab = useStore.getState().tab();
    setMtimes(Object.fromEntries((tab.listing?.entries ?? []).map((e) => [e.path, e.modified])));
    void (async () => {
      const o = await api.cloudOnline(paths).catch(() => ({ paths: [] as string[], bytes: 0 }));
      const held = new Set(o.paths);
      const here = paths.filter((p) => !held.has(p));
      const found = await api.photoDates(here).catch(() => here.map(() => null));
      if (!alive) return;
      const byPath = new Map(here.map((p, i) => [p, found[i]]));
      setOnline(held.size ? { paths: held, bytes: o.bytes } : null);
      setDates(paths.map((p) => byPath.get(p) ?? null));
    })();
    return () => {
      alive = false;
    };
  }, [paths]);

  const download = () => {
    if (!paths) return;
    setDates(null);
    setOnline(null);
    void api.photoDates(paths).then(
      (d) => useStore.getState().photoOrganize === paths && setDates(d),
      () => useStore.getState().photoOrganize === paths && setDates(paths.map(() => null)),
    );
  };

  const plan = useMemo<Plan[]>(() => {
    if (!paths || !dates) return [];
    const out: Plan[] = [];
    paths.forEach((p, i) => {
      if (online?.paths.has(p)) return;
      let d: Date | null = null;
      const exif = dates[i];
      if (exif) d = new Date(exif.replace(" ", "T"));
      else if (fallback && mtimes[p]) d = new Date(mtimes[p]);
      if (!d || Number.isNaN(d.getTime())) return;
      const sep = sepOf(p);
      const y = String(d.getFullYear()), m = pad(d.getMonth() + 1), dd = pad(d.getDate());
      const sub = folder.replace(/\{yyyy\}/g, y).replace(/\{mm\}/g, m).replace(/\{dd\}/g, dd).replace(/\//g, sep);
      const name = nameOf(p);
      const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
      const stamp = `${y}-${m}-${dd}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
      const newName = naming === "date" ? `${stamp}${ext.toLowerCase()}` : naming === "date-name" ? `${stamp}_${name}` : name;
      const rel = sub ? `${sub}${sep}${newName}` : newName;
      out.push({ from: p, to: `${parentOf(p)}${sep}${rel}`, label: rel.replace(/\\/g, "/"), noDate: !exif });
    });
    return out;
  }, [paths, dates, folder, naming, fallback, mtimes, online]);

  if (!paths) return null;
  const skipped = dates ? paths.length - plan.length : 0;
  const close = () => !busy && useStore.getState().set({ photoOrganize: null });
  const run = async () => {
    if (!plan.length) return;
    setBusy(true);
    const s = useStore.getState();
    try {
      const moved = await api.moveToPaths(plan.filter((p) => p.from !== p.to).map(({ from, to }) => ({ from, to })), true);
      recordUndo(
        "写真の整理",
        async () => void (await api.moveToPaths(moved.map((m) => ({ from: m.to, to: m.from })))),
        async () => void (await api.moveToPaths(moved)),
      );
      s.toast({ kind: "success", text: `${moved.length} 枚を撮影日で整理しました` });
      s.panes.forEach((p) => void s.refresh(p.tabs[p.active].id));
    } catch (e) {
      s.toast({ kind: "error", text: errText(e) });
    }
    useStore.getState().set({ photoOrganize: null });
  };
  const fromExif = dates ? dates.filter(Boolean).length : 0;
  return (
    <div className="overlay center" onMouseDown={close}>
      <div
        className="dialog batch"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (composing(e)) return;
          if (e.key === "Escape") close();
          if (e.key === "Enter" && !busy) void run();
        }}
        tabIndex={-1}
        ref={(el) => el?.focus()}
      >
        <h3>{paths.length} 個の写真を撮影日で整理</h3>
        <div className="form-grid">
          <span>フォルダ</span>
          <div className="segments small">
            {FOLDERS.map(([v, l]) => (
              <button key={v} className={folder === v ? "on" : ""} onClick={() => setFolder(v)}>{l}</button>
            ))}
          </div>
          <span>名前</span>
          <div className="segments small">
            {NAMES.map(([v, l]) => (
              <button key={v} className={naming === v ? "on" : ""} onClick={() => setNaming(v)}>{l}</button>
            ))}
          </div>
          <span>撮影日がない</span>
          <label className="check">
            <input type="checkbox" checked={fallback} onChange={(e) => setFallback(e.target.checked)} />
            ファイルの更新日を使う（オフなら動かさない）
          </label>
        </div>
        <div className="batch-preview">
          {!dates && <div className="batch-row"><span className="batch-old">撮影日を読み取っています…</span></div>}
          {plan.map((p) => (
            <div key={p.from} className="batch-row changed">
              <span className="batch-old" title={p.from}>{nameOf(p.from)}</span>
              <span className="batch-arrow">→</span>
              <span className="batch-new" title={p.to}>
                {p.label}
                {p.noDate && <span className="photo-nodate">更新日</span>}
              </span>
            </div>
          ))}
        </div>
        <p className="dialog-hint">
          {dates ? `撮影日あり ${fromExif} 枚・なし ${paths.length - fromExif - (online?.paths.size ?? 0)} 枚${online ? `・オンラインのみ ${online.paths.size} 枚` : ""}${skipped ? `（${skipped} 枚は動かしません）` : ""}。` : ""}
          このフォルダの中に作ります。同じ名前があるときは番号を付けます。「元に戻す」で戻せます。
        </p>
        <div className="dialog-buttons">
          {online && dates && <button className="btn" disabled={busy} onClick={download}>ダウンロードして撮影日を読む（{formatSize(online.bytes)}）</button>}
          <button className="btn" disabled={busy} onClick={close}>キャンセル</button>
          <button className="btn primary" disabled={busy || !plan.length} onClick={() => void run()}>{busy ? "移動中…" : `${plan.length} 個を移動`}</button>
        </div>
      </div>
    </div>
  );
}

const VERB = { move: "移動", trash: "ゴミ箱へ", tag: "タグ" } as const;

/** What the rules are about to do, for a yes / no. */
export function RulesConfirm() {
  const plan = useStore((s) => s.rulesPlan);
  const autoFor = useStore((s) => (s.rulesAutoFor ? s.settings.rules.find((r) => r.id === s.rulesAutoFor) : undefined));
  const interval = useStore((s) => s.settings.rulesInterval);
  const [busy, setBusy] = useState(false);
  useEffect(() => setBusy(false), [plan]);
  if (!plan) return null;
  const close = () => !busy && useStore.getState().set({ rulesPlan: null, rulesAutoFor: null });
  const run = async () => {
    setBusy(true);
    const s = useStore.getState();
    try {
      const n = await runPlan(plan);
      if (autoFor) setAuto(autoFor.id, true);
      s.toast({ kind: "success", text: `${n} 個のファイルを整理しました${autoFor ? `。「${autoFor.name}」は以後 ${intervalLabel(interval)}ごとに自動で実行します` : ""}。「元に戻す」で戻せます` });
    } catch (e) {
      s.toast({ kind: "error", text: errText(e) });
    }
    useStore.getState().set({ rulesPlan: null, rulesAutoFor: null });
  };
  const trash = plan.filter((p) => p.action === "trash").length;
  return (
    <div className="overlay center" onMouseDown={close}>
      <div
        className="dialog batch"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (composing(e)) return;
          if (e.key === "Escape") close();
          if (e.key === "Enter" && !busy) void run();
        }}
        tabIndex={-1}
        ref={(el) => el?.focus()}
      >
        <h3>{autoFor ? `「${autoFor.name}」を自動にする前に確認（${plan.length} 個）` : `整理ルールを実行（${plan.length} 個）`}</h3>
        <div className="batch-preview">
          {plan.map((p) => (
            <div key={p.path} className={`batch-row rule-row ${p.action}`}>
              <span className="batch-old" title={p.path}>{p.name}</span>
              <span className={`rule-verb ${p.action}`}>{VERB[p.action]}</span>
              <span className="batch-new" title={p.dest ?? p.tag}>{p.action === "move" ? p.destLabel ?? p.dest : p.action === "tag" ? p.tag : ""}</span>
              <span className="rule-name">{p.rule}</span>
            </div>
          ))}
        </div>
        <p className="dialog-hint">
          {autoFor ? `今当てはまるファイルを実行し、以後は ${intervalLabel(interval)}ごとに確認なしで実行します（一度に ${AUTO_TRASH_LIMIT} 個を超えるときだけ確認します）。` : ""}
          {trash ? `${trash} 個をゴミ箱に入れます。` : ""}移動先に同じ名前があるときは番号を付けます。「元に戻す」でまとめて戻せます。
        </p>
        <div className="dialog-buttons">
          <button className="btn" disabled={busy} onClick={close}>キャンセル</button>
          <button className="btn primary" disabled={busy} onClick={() => void run()}>{busy ? "実行中…" : autoFor ? "実行して自動にする" : "実行"}</button>
        </div>
      </div>
    </div>
  );
}
