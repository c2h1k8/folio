/** g r: all repositories at a glance: what isn't committed, sent or taken in yet. */
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useEffect, useRef, useState } from "react";
import { api, errText, type GitGlance } from "../api";
import { hostOf } from "../gitHost";
import { repoList, saveRepos } from "../gitRepoList";
import { composing } from "../platform";
import { useStore } from "../store";
import { formatDate } from "../view";
import { ask, openMenu, pressToast, toast } from "./GitParts";

const nameOf = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

export function GitRepos() {
  return useStore((s) => s.gitRepos) && <Repos />;
}

function Repos() {
  const [roots, setRoots] = useState(repoList);
  const [list, setList] = useState<GitGlance[]>([]);
  const [busy, setBusy] = useState("調べています");
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const turn = useRef(0);
  const focus = () => box.current?.focus();
  const close = () => useStore.getState().set({ gitRepos: false });
  const covered = useStore((s) => !!s.dialog || !!s.menu);
  useEffect(() => {
    if (!covered) focus();
  }, [covered]);

  const read = async (which: string[], fetch = false, what = "調べています") => {
    const mine = ++turn.current;
    setBusy(what);
    const l = await api.gitOverview(which, fetch).catch((e) => (useStore.getState().toast({ kind: "error", text: errText(e) }), null));
    if (mine !== turn.current) return;
    if (l) setList(l);
    setBusy("");
  };
  const change = (l: string[]) => {
    saveRepos(l);
    setRoots(l);
    void read(l);
  };
  useEffect(() => void read(roots), []); // eslint-disable-line

  const shown = list.filter((g) => `${g.root} ${g.branch}`.toLowerCase().includes(q.trim().toLowerCase()));
  const now = shown[Math.min(sel, shown.length - 1)];
  useEffect(() => box.current?.querySelector(".git-repo.on")?.scrollIntoView({ block: "nearest" }), [sel]);

  const open = (g = now) => {
    if (!g) return;
    void api.gitChanges(g.root).then((git) => useStore.getState().set({ gitRepos: false, gitView: git }), (e) => useStore.getState().toast({ kind: "error", text: errText(e) }));
  };
  const folder = (g = now) => {
    if (!g) return;
    close();
    void useStore.getState().navigate(useStore.getState().activePane, g.root);
  };
  const pull = async (g = now) => {
    if (!g) return;
    setBusy(`「${nameOf(g.root)}」を Pull しています`);
    const err = await api.gitSync(g.root, false, true).then(() => "", errText);
    if (err) useStore.getState().toast({ kind: "error", text: /fast-forward|divergent/i.test(err) ? `「${nameOf(g.root)}」は手元と Remote の両方に新しいコミットがあります。Enter で開いて、Pull の方法を選んでください` : err });
    else toast(`「${nameOf(g.root)}」を Pull しました`);
    void read(roots);
  };
  const add = async () => {
    const dir = await openDialog({ directory: true });
    focus();
    if (!dir) return;
    setBusy("リポジトリを探しています");
    const found = (await api.gitFind(dir).catch(() => [])).filter((r) => !roots.includes(r));
    if (!found.length) {
      setBusy("");
      return useStore.getState().toast({ kind: "info", text: "新しく見つかったリポジトリはありません" });
    }
    setBusy("");
    ask({ title: `${found.length} 件のリポジトリを一覧に加えますか？`, message: found.slice(0, 12).map((r) => `・${r}`).join("\n") + (found.length > 12 ? `\n・ほか ${found.length - 12} 件` : ""), confirmLabel: "加える", onConfirm: () => change([...roots, ...found]) });
  };
  const remove = (g = now) => {
    if (!g) return;
    const before = roots;
    change(roots.filter((r) => r !== g.root));
    toast(`「${nameOf(g.root)}」を一覧から外しました（フォルダはそのままです）`, { label: "元に戻す", run: () => (useStore.getState().gitRepos ? change(before) : saveRepos(before)) });
  };
  const fetchAll = () => void read(roots, true, "Fetch しています");
  const menu = (at: Parameters<typeof openMenu>[0], g = now) => {
    if (!g) return;
    const web = hostOf(g.url);
    openMenu(at, [
      { label: "Git の画面を開く", run: () => open(g) },
      { label: "フォルダを開く", run: () => folder(g) },
      { label: "Pull", disabled: !g.behind, run: () => void pull(g) },
      { label: `${web?.name ?? "サイト"} で開く`, disabled: !web, run: () => web && void api.openPath(web.repo) },
      null,
      { label: "一覧から外す", run: () => remove(g) },
    ]);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (composing(e)) return;
    if (e.target === search.current) {
      if (e.key === "Escape") setQ("");
      if (e.key === "Escape" || e.key === "Enter" || e.key === "ArrowDown") {
        e.preventDefault();
        focus();
      }
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const at = Math.min(sel, shown.length - 1);
    if (e.key === "Escape") close();
    else if (e.key === "j" || e.key === "ArrowDown") setSel(Math.min(at + 1, shown.length - 1));
    else if (e.key === "k" || e.key === "ArrowUp") setSel(Math.max(at - 1, 0));
    else if (e.key === "g" || e.key === "Home") setSel(0);
    else if (e.key === "G" || e.key === "End") setSel(shown.length - 1);
    else if (e.key === "Enter" || e.key === "l") open();
    else if (e.key === "o") folder();
    else if (e.key === "f") fetchAll();
    else if (e.key === "z") pressToast();
    else if (e.key === "F") now?.behind && void pull();
    else if (e.key === "a") void add();
    else if (e.key === "x") remove();
    else if (e.key === "m") menu(box.current?.querySelector(".git-repo.on"));
    else if (e.key === "r") void read(roots);
    else if (e.key === "/") search.current?.focus();
    else return;
    e.preventDefault();
  };

  return (
    <div className="overlay center" onMouseDown={close}>
      <div ref={box} className="dialog diff git-repos" tabIndex={-1} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <div className="git-head">
          <b>リポジトリ</b>
          <span className="git-root">{busy ? <><span className="spin" /> {busy}…</> : `${list.length} 件`}</span>
          <input ref={search} className="text-input small sans" value={q} placeholder="絞り込み（/）" spellCheck={false} onChange={(e) => { setQ(e.target.value); setSel(0); }} />
          <button className="btn small ghost" title="閉じる（Esc）" onClick={close}>×</button>
        </div>
        <div className="git-list">
          {shown.map((g, i) => (
            <div key={g.root} className={`git-repo${g === now ? " on" : ""}`} title={g.root} onClick={() => setSel(i)} onDoubleClick={() => open(g)} onContextMenu={(e) => { e.preventDefault(); setSel(i); menu(e, g); }}>
              <span className="repo-name"><b>{nameOf(g.root)}</b><span>{g.error ? g.error : g.root}</span></span>
              <span className="repo-branch">{g.branch}</span>
              <span className="repo-marks">
                {g.clashes > 0 && <em className="clash">競合 {g.clashes}</em>}
                {g.changes > 0 && <em>変更 {g.changes}</em>}
                {g.ahead > 0 && <em title="まだ Push していないコミット">↑{g.ahead}</em>}
                {g.behind > 0 && <em title="まだ Pull していないコミット">↓{g.behind}</em>}
              </span>
              <span className="git-subject">{g.subject}</span>
              <span className="git-date">{g.at ? formatDate(g.at) : ""}</span>
            </div>
          ))}
          {!shown.length && !busy && <div className="git-clean">{q ? "見つかりませんでした" : "まだありません。Git の画面（g s）で開いたリポジトリが、ここに並びます。a でフォルダからまとめて探せます"}</div>}
        </div>
        <div className="dialog-buttons">
          <button className="btn" onClick={() => void add()}>フォルダから探して加える… <kbd>a</kbd></button>
          <button className="btn" disabled={!now} onClick={() => remove()}>一覧から外す <kbd>x</kbd></button>
          <span className="grow" />
          <button className="btn" disabled={!!busy || !roots.length} onClick={fetchAll}>すべて Fetch <kbd>f</kbd></button>
          <button className="btn" disabled={!!busy || !now?.behind} onClick={() => void pull()}>Pull <kbd>⇧F</kbd></button>
          <button className="btn" disabled={!now} onClick={() => folder()}>フォルダを開く <kbd>o</kbd></button>
          <button className="btn primary" disabled={!now} onClick={() => open()}>Git を開く <kbd>Enter</kbd></button>
        </div>
      </div>
    </div>
  );
}
