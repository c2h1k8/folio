/** One commit (or stash): its message, its files, and what changed in them. */
import { useEffect, useRef, useState } from "react";
import { api, errText, type GitChange, type GitCommitInfo } from "../api";
import { useStore } from "../store";
import { recordCreated, recordUndo, undoButton, type Step } from "../undo";
import { formatDate } from "../view";
import { FileMark, FileName, MARK, ask, nameOf, nativePath, openMenu, toast, type GitCtx } from "./GitParts";
import { splitLines, useTextDiff } from "./TextDiff";

export interface Shown {
  id: string;
  at: number;
  author?: string;
  email?: string;
  /** The file to start with. */
  path?: string;
}

/** `active`: the keys move among the files. */
/** `from`: not one commit, but what differs from there up to `commit` (id "": up to the files as they are now). */
export function CommitDetail({ ctx, commit, from, stash = false, active, onActive }: { from?: string; ctx: GitCtx; commit: Shown; stash?: boolean; active: boolean; onActive: () => void }) {
  const { root } = ctx.git;
  const { id } = commit;
  const [info, setInfo] = useState<{ id: string; info: GitCommitInfo } | null>(null);
  const [sel, setSel] = useState(0);
  const [now, setNow] = useState(false);
  const [texts, setTexts] = useState<[string[], string[]] | null>(null);
  const [note, setNote] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const diff = useTextDiff(texts, true);
  const files = info?.id === id ? info.info.files : [];
  const file = files[Math.min(sel, files.length - 1)];

  useEffect(() => {
    let alive = true;
    // (Holding j doesn't read every commit on the way.)
    const t = setTimeout(
      () =>
        void (from ? api.gitBetween(root, from, id).then((files) => ({ message: "", files })) : api.gitCommitInfo(root, id, stash)).then(
          (i) => {
            if (!alive) return;
            setInfo({ id, info: i });
            setSel(Math.max(0, i.files.findIndex((f) => f.path === commit.path)));
          },
          (e) => alive && (setInfo(null), setTexts(null), setNote(errText(e))),
        ),
      80,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [root, id, from, stash, commit.path, from && !id && ctx.git]); // eslint-disable-line

  useEffect(() => {
    if (!file) return setTexts(null);
    let alive = true;
    void (from ? api.gitBetweenSides(root, from, id, file) : api.gitCommitSides(root, id, file, now)).then(
      ([a, b]) => {
        if (!alive) return;
        const readable = a !== null && b !== null;
        setNote(readable ? "" : "文字として読めないファイルです");
        setTexts(readable ? [splitLines(a), splitLines(b)] : null);
      },
      (e) => alive && (setTexts(null), setNote(errText(e))),
    );
    return () => {
      alive = false;
    };
  }, [root, id, from, file, now]);
  useEffect(() => list.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" }), [sel, info]);

  /** Where the file is in this commit (a deleted one: in the one before). */
  const spec = (f: GitChange) => (f.index === "D" ? `${id}^1` : f.index === "?" ? `${id}^3` : id);
  const stamp = formatDate(commit.at).slice(0, 10).replace(/\//g, "-");
  const takeOut = (f: GitChange) => {
    const s = useStore.getState();
    const here = s.tab().path;
    const folder = here.includes("://") || /\.zip([\\/]|$)/i.test(here) ? root : here;
    const name = nameOf(f.path);
    const dot = name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    void ctx.run("取り出しています", async () => {
      const made = await api.gitExport(root, spec(f), f.path, nativePath(folder, `${stem}（${stamp} ${id.slice(0, 7)}）${ext}`), false);
      toast(`「${nameOf(made.replace(/\\/g, "/"))}」を、開いているフォルダに取り出しました`, undoButton(recordCreated("昔の版の取り出し", [made])));
    });
  };
  const putBack = (f: GitChange) => {
    const full = nativePath(root, f.path);
    ask({
      title: `「${nameOf(f.path)}」を ${stamp} の版に戻しますか？`,
      message: "今のファイルはゴミ箱に残ります。あとから「元に戻す」で取り消せます。",
      confirmLabel: "この版に戻す",
      onConfirm: () =>
        void ctx.run("戻しています", async () => {
          const steps: Step[] = [];
          const write = () => api.gitExport(root, spec(f), f.path, full, true);
          try {
            await write().catch(async () => {
              // It is there now: out of the way first.
              steps.push({ t: "trash", paths: [full], trashed: await api.trashPaths([full]) });
              await write();
            });
            steps.push({ t: "create", paths: [full] });
          } finally {
            if (steps.length) toast(`「${nameOf(f.path)}」を ${stamp} の版に戻しました`, undoButton(recordUndo("昔の版に戻す", steps)));
          }
        }),
    });
  };
  const menu = (at: Parameters<typeof openMenu>[0], f: GitChange) =>
    id && openMenu(at, [
      { label: "この版を開く", run: () => void ctx.run("開いています", async () => api.openPath(await api.gitExport(root, spec(f), f.path, "", false))) },
      { label: "この版を、開いているフォルダに取り出す", run: () => takeOut(f) },
      { label: "ファイルをこの版に戻す…", run: () => putBack(f) },
      null,
      { label: "行ごとの作者（この版）", disabled: f.index === "D" || f.index === "?", run: () => ctx.blame(f.path, id) },
      { label: "このファイルの履歴", run: () => useStore.getState().set({ gitView: { ...ctx.git, file: f.path } }) },
    ]);

  ctx.keys.current = (e) => {
    if (active) {
      if (e.key === "j" || e.key === "ArrowDown") return setSel(Math.min(sel + 1, files.length - 1)), true;
      if (e.key === "k" || e.key === "ArrowUp") return setSel(Math.max(sel - 1, 0)), true;
      if (e.key === "m" && file) return menu(list.current?.querySelector(".on"), file), true;
    }
    if (e.key === "t" && !from) return setNow(!now), true;
    return diff.key(e.key, false);
  };

  return (
    <div className="git-body">
      <div className="git-side">
        <div className={`git-list${active ? "" : " idle"}`} ref={list} onMouseDown={onActive}>
          {info?.id === id && !from && (
            <div className="git-message">
              <pre>{info.info.message}</pre>
              <span>{commit.author && `${commit.author}${commit.email ? ` <${commit.email}>` : ""} ・ `}{formatDate(commit.at)} ・ {id.slice(0, 10)}</span>
            </div>
          )}
          <div className="git-group"><span>ファイル {files.length}</span></div>
          {files.map((f, i) => (
            <div key={f.index + f.path} className={`git-file${f === file ? " on" : ""}`} title={`${f.old ? `${f.old} → ` : ""}${f.path}（${MARK[f.index]?.[1] ?? f.index}）`} onClick={() => setSel(i)} onContextMenu={(e) => { e.preventDefault(); setSel(i); menu(e, f); }}>
              <FileMark mark={f.index} />
              <FileName file={f} />
            </div>
          ))}
        </div>
      </div>
      <div className="git-diff">
        {file && (
          <div className="git-now">
            <b>{nameOf(file.path)}</b>
            <span>{from ? "左 → 右" : now ? "この版 → 今のファイル" : "ひとつ前 → この版"}</span>
            <span className="git-verdict">{texts ? diff.verdict || "文字は同じです" : ""}</span>
            {!from && <button className={`btn small${now ? " on" : ""}`} onClick={() => setNow(!now)}>今のファイルと比べる <kbd>t</kbd></button>}
            {id && <button className="btn small" onClick={(e) => menu(e.currentTarget, file)}>この版を… <kbd>m</kbd></button>}
          </div>
        )}
        {texts ? diff.body : <div className="diff-none">{note}</div>}
      </div>
    </div>
  );
}
