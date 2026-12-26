/** What changed since the last commit: stage, take back, settle conflicts, commit. */
import { useEffect, useRef, useState } from "react";
import { dirOf } from "../actions";
import { api, errText, type GitChange } from "../api";
import { composing, isMac, mod } from "../platform";
import { useStore } from "../store";
import { recordUndo, undoButton, type Step } from "../undo";
import { FileMark, FileName, MARK, ask as askFirst, nameOf, nativePath, openMenu, toast, type GitCtx } from "./GitParts";
import { clashAt, readClash, type Clash } from "../gitConflict";
import { piecesFor } from "../gitLines";
import { splitLines, useTextDiff } from "./TextDiff";

type Item = { file: GitChange; staged: boolean };
const keyOf = (i: Item) => `${i.staged ? "s" : "w"}:${i.file.path}`;

/** Kept from one commit to the next. (Leaving the hooks out is for one commit only.) */
const OPTIONS = "folio.commitOptions";
const OPTION: [string, string, string][] = [["noVerify", "コミット前のチェック（フック）を省く。今回だけ", "フックを省く"], ["signoff", "「Signed-off-by」を付ける", "Signed-off-by"], ["sign", "GPG などで署名する", "署名"], ["push", "コミットしたら、すぐ Push する", "すぐ Push"]];

export function Changes({ push, ctx, message, setMessage, close, stash }: { push: () => void; ctx: GitCtx; message: string; setMessage: (m: string) => void; close: () => void; stash: (files?: string[]) => void }) {
  const { git, busy, setErr } = ctx;
  const { state } = ctx.refs;
  const [sift, setSift] = useState("");
  const siftBox = useRef<HTMLInputElement>(null);
  const [options, setOptions] = useState<string[]>(() => (localStorage.getItem(OPTIONS) ?? "").split(",").filter(Boolean));
  const setOption = (o: string) => {
    const next = options.includes(o) ? options.filter((x) => x !== o) : [...options, o];
    setOptions(next);
    localStorage.setItem(OPTIONS, next.filter((x) => x !== "noVerify").join(","));
  };
  const optionMenu = (at: Parameters<typeof openMenu>[0]) => openMenu(at, OPTION.map(([o, label]) => ({ label: `${options.includes(o) ? "✓ " : "　 "}${label}`, run: () => setOption(o) })));
  const every: Item[] = [
    ...git.files.filter((f) => f.work === "U").map((file) => ({ file, staged: false })),
    ...git.files.filter((f) => f.index).map((file) => ({ file, staged: true })),
    ...git.files.filter((f) => f.work && f.work !== "U").map((file) => ({ file, staged: false })),
  ];
  const items = every.filter((i) => i.file.path.toLowerCase().includes(sift.trim().toLowerCase()));
  const staged = every.filter((i) => i.staged).length;
  const isClash = (i: Item) => i.file.work === "U";
  /** What "all" stages: a conflict is settled one by one. */
  const loose = items.filter((i) => !i.staged && !isClash(i));
  const [sel, setSel] = useState(0);
  const now: Item | undefined = items[Math.min(sel, items.length - 1)];
  /** More than one, chosen with ⇧↑↓, ⇧click or ⌘/Ctrl+click. */
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef(0);
  const many = items.filter((i) => picked.has(keyOf(i)));
  /** What the buttons and keys work on. */
  const chosen = many.length ? many : now ? [now] : [];
  const names = (l: Item[]) => (l.length === 1 ? `「${nameOf(l[0].file.path)}」` : `${l.length} 件`);
  const go = (to: number, extend = false) => {
    const i = Math.max(0, Math.min(to, items.length - 1));
    if (!extend) anchor.current = i;
    const [a, b] = [Math.min(anchor.current, i), Math.max(anchor.current, i)];
    setPicked(new Set(extend ? items.slice(a, b + 1).map(keyOf) : []));
    setSel(i);
  };
  const toggle = (i: number) => {
    const next = new Set(many.length ? many.map(keyOf) : now ? [keyOf(now)] : []);
    const k = keyOf(items[i]);
    if (!next.delete(k)) next.add(k);
    anchor.current = i;
    setPicked(next);
    setSel(i);
  };
  const [asking, setAsking] = useState<Item[] | null>(null);
  // (Enter has to answer it, and not press what was chosen on the left.)
  useEffect(() => {
    if (asking) ctx.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!asking]);
  const [amend, setAmend] = useState(false);
  const [texts, setTexts] = useState<[string[], string[]] | null>(null);
  const [note, setNote] = useState("");
  /** The two texts as they came, to say which lines are meant. */
  const raw = useRef<[string, string]>(["", ""]);
  /** A file in conflict: each side whole, clash by clash. */
  const [clash, setClash] = useState<Clash | null>(null);
  const diff = useTextDiff(texts, true, true);
  const { pick } = diff;
  const list = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => list.current?.querySelector(".on")?.scrollIntoView({ block: "nearest" }), [sel, git]);
  const clashes = items.filter(isClash).length;
  useEffect(() => setSel(0), [clashes > 0]); // eslint-disable-line

  // The differences of the chosen file, read again when anything changed.
  const key = now && keyOf(now);
  useEffect(() => {
    if (!now) return setTexts(null);
    let alive = true;
    const t = setTimeout(
      () =>
        void api.gitSides(git.root, now.file, now.staged).then(
          ([a, b]) => {
            if (!alive) return;
            const readable = a !== null && b !== null;
            setNote(readable ? "" : "文字として読めないファイルです");
            const c = readable && isClash(now) ? readClash(splitLines(b)) : null;
            raw.current = [a ?? "", b ?? ""];
            setClash(c);
            setTexts(c ? [c.ours, c.theirs] : readable ? [splitLines(a), splitLines(b)] : null);
          },
          (e) => alive && (setTexts(null), setNote(errText(e))),
        ),
      60,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key, git]); // eslint-disable-line
  useEffect(() => pick.leave(), [key]); // eslint-disable-line

  const paths = (l: Item[]) => l.flatMap((i) => (i.staged && i.file.old ? [i.file.path, i.file.old] : [i.file.path]));
  /** The keyboard goes on where it is: to the next file, as the staged one moves away. */
  const stage = (l: Item[], on: boolean) => {
    if (!l.length) return;
    const next = items.slice(sel + 1).find((i) => i.staged !== on && !l.includes(i)) ?? items.find((i) => i.staged !== on && !l.includes(i));
    void ctx.run(on ? "ステージしています" : "ステージから外しています", () => api.gitStage(git.root, paths(l), on)).then((err) => !err && next && setGoto(keyOf(next)));
  };
  const one = (i: Item) => {
    const marked = isClash(i) && i === now && !!clash;
    if (!marked) return stage([i], !i.staged);
    askFirst({ title: "解決済みにしますか？", message: `「${nameOf(i.file.path)}」には、競合の印（<<<<<<<）がまだ残っています。`, confirmLabel: "それでも解決済みにする", danger: true, onConfirm: () => stage([i], true) });
  };
  /** The chosen lines: staged, taken out of what is staged, or out of the file. */
  const lines = (how: "stage" | "unstage" | "discard") => {
    if (!now || !texts || !pick.chosen.length) return;
    const all = pick.chosen.length === pick.rows.filter((r) => !r.same).length;
    if (all && how !== "discard") return pick.leave(), stage([now], how === "stage");
    const pieces = piecesFor(pick.rows, new Set(pick.chosen), how);
    pick.keep();
    void ctx.run(how === "stage" ? "ステージしています" : how === "unstage" ? "ステージから外しています" : "元に戻しています", async () => {
      const trashed = await api.gitLines(git.root, now.file, how, ...raw.current, pieces);
      const full = nativePath(git.root, now.file.path);
      if (how === "discard") toast(`${pick.chosen.length} 行の変更を取り消しました（取り消す前のファイルはゴミ箱にあります）`, undoButton(recordUndo("行の変更を取り消す", [{ t: "trash", paths: [full], trashed }, { t: "create", paths: [full] }])));
    }).then(() => setGoto(keyOf(now))); // (not on to its other half)
  };
  const askLines = () =>
    now?.staged ? setErr("ステージ済みの行は、先に Space でステージから外してください")
    : now?.file.work === "?" ? setErr("新しいファイルの行は、エディタで消してください")
    : askFirst({ title: `選んだ ${pick.chosen.length} 行の変更を取り消しますか？`, message: "ファイルのその行だけが、変更する前に戻ります。取り消す前のファイルはゴミ箱に残ります。", confirmLabel: "取り消す", danger: true, onConfirm: () => lines("discard") });
  /** Settles the clash the cursor is in. */
  const settle = (how: "ours" | "theirs" | "both" | "swapped") => {
    if (!now || !clash || !pick.chosen.length) return;
    const n = clashAt(clash, pick.chosen[0]);
    if (n < 0) return;
    pick.keep();
    void ctx.run("競合を解決しています", () => api.gitSettle(git.root, now.file.path, n, clash.blocks.length, how)).then((e) => {
      if (!e && clash.blocks.length === 1) {
        pick.leave();
        toast(`「${nameOf(now.file.path)}」の競合をすべて選びました。中身を確かめて、Space で解決済みにしてください`);
      }
    });
  };
  const remerge = (i: Item) => askFirst({ title: "競合を最初からやり直しますか？", message: `「${nameOf(i.file.path)}」で選んだ内容や、エディタで直した内容は失われます。`, confirmLabel: "やり直す", danger: true, onConfirm: () => void ctx.act("競合を作り直しています", { do: "remerge", file: i.file.path }) });
  /** The chosen ones: staged, or taken out when they all are. */
  const flip = () => {
    if (many.length < 2) return chosen[0] && one(chosen[0]);
    const on = many.some((i) => !i.staged);
    stage(many.filter((i) => i.staged !== on && !isClash(i)), on);
    setPicked(new Set());
  };
  const stashChosen = () => {
    if (state || chosen.some(isClash)) return setErr("競合や途中の操作を片付けてから退避してください");
    if (chosen.length) stash([...new Set(chosen.flatMap((i) => (i.file.old ? [i.file.path, i.file.old] : [i.file.path])))]);
  };
  const [goto, setGoto] = useState("");
  useEffect(() => {
    const i = items.findIndex((x) => keyOf(x) === goto);
    if (goto && i >= 0) setSel(i);
    if (goto) setGoto("");
  }, [goto]); // eslint-disable-line

  const discard = (l: Item[]) => {
    setAsking(null);
    void ctx.run("元に戻しています", async () => {
      const at = (i: Item) => nativePath(git.root, i.file.path.replace(/\/$/, ""));
      const gone = l.filter((i) => i.file.work !== "D").map(at);
      const back = l.filter((i) => i.file.work !== "?");
      const steps: Step[] = [];
      if (gone.length) steps.push({ t: "trash", paths: gone, trashed: await api.trashPaths(gone) });
      try {
        if (back.length) {
          await api.gitRestore(git.root, back.map((i) => i.file.path));
          steps.push({ t: "create", paths: back.map(at) });
        }
      } finally {
        if (steps.length) toast(`${names(l)}の変更を取り消しました${gone.length ? "（取り消す前のファイルはゴミ箱にあります）" : ""}`, undoButton(recordUndo("Git の変更を取り消す", steps)));
      }
    });
  };
  /** A file in conflict: takes one side whole (what is there now goes to the trash). */
  const take = (i: Item, ours: boolean) => {
    const full = nativePath(git.root, i.file.path);
    void ctx.run("片方を選んでいます", async () => {
      await api.trashPaths([full]).catch(() => {}); // (one side may have deleted it)
      await api.gitDo(git.root, { do: "take", file: i.file.path, ours });
    });
  };
  // (While a rebase is under way, git calls the two sides the other way round.)
  const turned = state === "rebase";
  const sides: [string, boolean][] = [["すべて今のブランチ側", !turned], ["すべて取り込む側", turned]];
  /** Left and right in the comparison (git's "ours" is on the left). */
  const [left, right] = turned ? ["取り込む側", "今のブランチ側"] : state === "unstash" ? ["切り替え先（今のファイル）", "退避した変更"] : ["今のブランチ側", "取り込む側"];

  const pushed = git.upstream && !git.ahead;
  const commit = () => {
    if (!message.trim() || busy || (!staged && !amend)) return;
    const go = () =>
      void ctx.run("コミットしています", () => api.gitCommit(git.root, message.trim(), amend, options.filter((o) => o !== "push"))).then((err) => {
        if (err) return;
        setMessage(ctx.extras?.template ?? "");
        setOptions(options.filter((o) => o !== "noVerify"));
        setAmend(false);
        ctx.focus();
        if (options.includes("push") && !amend) push();
        else toast(amend ? "直前のコミットを直しました" : "コミットしました");
      });
    if (amend && pushed) askFirst({ title: "Push 済みのコミットを直しますか？", message: "直前のコミットは Remote に Push 済みです。直すと別のコミットになるため、そのままでは Push できなくなります。", confirmLabel: "それでも直す", danger: true, onConfirm: go });
    else go();
  };
  const toggleAmend = () => {
    if (!amend && !message.trim()) void api.gitCommitInfo(git.root, "HEAD", false).then((i) => setMessage(i.message), (e) => setErr(errText(e)));
    setAmend(!amend);
  };
  const show = () => {
    if (!now || now.file.work === "D" || (now.staged && now.file.index === "D")) return;
    close();
    const s = useStore.getState();
    const full = nativePath(git.root, now.file.path.replace(/\/$/, ""));
    void s.navigate(s.activePane, dirOf(full), { focus: nameOf(now.file.path) });
  };
  const ask = () => {
    if (chosen.some((i) => i.staged)) return setErr("ステージ済みの変更は、先に Space でステージから外してください");
    if (chosen.some(isClash)) return setErr("競合しているファイルは、l で 1 か所ずつ選ぶか、エディタで直してからステージしてください");
    if (chosen.length) setAsking(chosen);
  };

  const conflict = now && !now.staged && now.file.work === "U";
  const ignoreMenu = (at: Parameters<typeof openMenu>[0], l: Item[]) => {
    const files = [...new Set(l.map((i) => i.file.path))];
    const kept = [...new Set(l.filter((i) => i.file.work !== "?").map((i) => i.file.path))];
    const add = (what: "file" | "ext" | "folder") =>
      void ctx.run("書き足しています", async () => {
        await api.gitDo(git.root, { do: "ignore", files, what });
        if (kept.length) await api.gitDo(git.root, { do: "untrack", files: kept });
        toast(`.gitignore に書き足しました${kept.length ? "。ファイルは残したまま、Git の管理から外しています" : ""}`);
      });
    const exts = files.map((f) => nameOf(f).match(/[^.]?(\.[^.]+)$/)?.[1]);
    const dirs = files.map((f) => f.replace(/\/$/, "").split("/").slice(0, -1).join("/"));
    openMenu(at, [
      { label: files.length === 1 ? `「${nameOf(files[0])}」だけ` : `選んだ ${files.length} 件だけ`, run: () => add("file") },
      { label: `同じ拡張子すべて（${[...new Set(exts)].map((e) => `*${e ?? ""}`).join(" ")}）`, disabled: exts.some((e) => !e), run: () => add("ext") },
      { label: `フォルダごと${dirs.some((d) => !d) ? "" : `（${[...new Set(dirs)].join("、")}）`}`, disabled: dirs.some((d) => !d), run: () => add("folder") },
      null,
      { label: "無視はせず、Git の管理からだけ外す（ファイルは残す）", disabled: kept.length !== files.length, run: () => void ctx.act("外しています", { do: "untrack", files: kept }, "Git の管理から外しました。コミットすると確定します") },
    ]);
  };
  const menu = (at: Parameters<typeof openMenu>[0], l = chosen) => {
    if (!l.length) return;
    const [{ file }] = l;
    openMenu(at, [
      ...(l.length === 1 ? [{ label: l[0].staged ? "ステージから外す" : isClash(l[0]) ? "解決済みにする" : "ステージする", run: () => one(l[0]) }] : [{ label: "まとめてステージ / 外す", run: flip }]),
      { label: `${names(l)}を退避（スタッシュ）…`, disabled: !!state || l.some(isClash), run: () => stash([...new Set(l.flatMap((i) => (i.file.old ? [i.file.path, i.file.old] : [i.file.path])))]) },
      { label: "パッチを作る…", disabled: l.some(isClash), run: () => ctx.makePatch(l.length === 1 ? nameOf(file.path) : "変更", { files: [...new Set(l.flatMap((i) => (i.file.old ? [i.file.path, i.file.old] : [i.file.path])))] }) },
      ...(l.length === 1 && isClash(l[0]) ? [{ label: "競合を最初からやり直す…", run: () => remerge(l[0]) }] : []),
      ...(l.length === 1
        ? [
            isClash(l[0])
              ? { label: `外部ツールで解決（${ctx.extras?.mergeTool || "git の merge.tool が未設定"}）`, disabled: !ctx.extras?.mergeTool, run: () => void ctx.more("外部ツールで解決しています。ツールを閉じると続きます", { do: "tool", file: file.path, staged: false, merge: true }) }
              : { label: `外部ツールで比べる（${ctx.extras?.diffTool || "git の diff.tool が未設定"}）`, disabled: !ctx.extras?.diffTool || file.work === "?", run: () => void api.gitMore(git.root, { do: "tool", file: file.path, staged: l[0].staged, merge: false }).catch((e) => setErr(errText(e))) },
            { label: `${ctx.web?.name ?? "サイト"} でこのファイルを開く`, disabled: !ctx.web?.file || !git.upstream || file.work === "?" || file.index === "A", run: () => ctx.openWeb(ctx.web!.file!(file.path, ctx.refs.branches.find((b) => b.current)!.upstream.split("/").slice(1).join("/"))) },
          ]
        : []),
      { label: "パスをコピー", run: () => void navigator.clipboard.writeText(l.map((i) => nativePath(git.root, i.file.path)).join("\n")).then(() => toast("パスをコピーしました")) },
      { label: "Git に無視させる…（.gitignore）", disabled: l.some(isClash), run: () => ignoreMenu(at, l) },
      { label: "変更を取り消す…", danger: true, disabled: l.some((i) => i.staged || isClash(i)), run: () => setAsking(l) },
      null,
      ...(l.length === 1 && file.work !== "?" ? [{ label: "このファイルの履歴", run: () => useStore.getState().set({ gitView: { ...git, file: file.path } }) }, { label: "行ごとの作者", disabled: file.work === "D" || file.index === "D" || isClash(l[0]), run: () => ctx.blame(file.path) }] : []),
    ]);
  };

  ctx.keys.current = (e) => {
    if (composing(e)) return false;
    if (e.target === field.current) {
      if (e.key === "Escape") ctx.focus();
      else if (e.key === "Enter" && mod(e)) commit();
      else return false;
      return true;
    }
    if (e.target === siftBox.current) {
      if (e.key !== "Escape" && e.key !== "Enter") return false;
      if (e.key === "Escape") setSift("");
      return ctx.focus(), true;
    }
    if (e.key === "Enter" && mod(e)) return commit(), true;
    if (asking) {
      if (e.key === "Enter") discard(asking);
      else if (e.key === "Escape") setAsking(null);
      return true;
    }
    if (pick.on) {
      if (e.key === " " && !conflict) return lines(now!.staged ? "unstage" : "stage"), true;
      if (e.key === "x" && !conflict) return askLines(), true;
      if (conflict && clash) {
        const how = ({ "[": "ours", "]": "theirs", b: "both", B: "swapped" } as const)[e.key as "["];
        if (how) return settle(how), true;
      }
      if (pick.key(e)) return true;
    }
    if (e.key === "l" || e.key === "ArrowRight") return texts && pick.enter(), true;
    if (e.key === "j" || e.key === "J" || e.key === "ArrowDown") go(sel + 1, e.shiftKey);
    else if (e.key === "k" || e.key === "K" || e.key === "ArrowUp") go(Math.min(sel, items.length - 1) - 1, e.shiftKey);
    else if (e.key === "Escape" && many.length) setPicked(new Set());
    else if (e.key === "m") menu(list.current?.querySelector(".on"));
    else if (e.key === " ") flip();
    else if (e.key === "s") stashChosen();
    else if (e.key === "a") loose.length ? stage(loose, true) : stage(items.filter((i) => i.staged), false);
    else if (e.key === "c") field.current?.focus();
    else if (e.key === "A") toggleAmend();
    else if (e.key === "O") optionMenu(field.current);
    else if (e.key === "/") siftBox.current?.focus();
    else if (e.key === "[" && conflict) take(now, sides[0][1]);
    else if (e.key === "]" && conflict) take(now, sides[1][1]);
    else if (e.key === "x") ask();
    else if (e.key === "Enter") show();
    else return diff.key(e.key, false);
    return true;
  };

  const group = (on: boolean, clash = false) => {
    const l = clash ? items.filter(isClash) : on ? items.filter((i) => i.staged) : loose;
    if (!l.length) return null;
    return (
      <>
        <div className="git-group">
          <span>{clash ? "競合" : on ? "ステージ済み" : "変更"} {l.length}</span>
          {!clash && <button className="btn small ghost" disabled={!!busy} onClick={() => stage(l, !on)}>{on ? "すべて外す" : "すべてステージ"}</button>}
        </div>
        {l.map((i) => {
          const mark = i.staged ? i.file.index : i.file.work;
          return (
            <div key={keyOf(i)} className={`git-file${i === now ? " on" : ""}${many.includes(i) ? " picked" : ""}`} title={`${i.file.old ? `${i.file.old} → ` : ""}${i.file.path}（${MARK[mark]?.[1] ?? mark}）`} onClick={(e) => (mod(e.nativeEvent) ? toggle(items.indexOf(i)) : go(items.indexOf(i), e.shiftKey))} onContextMenu={(e) => { e.preventDefault(); if (!many.includes(i)) go(items.indexOf(i)); menu(e, many.includes(i) ? undefined : [i]); }} onDoubleClick={show}>
              <input type="checkbox" tabIndex={-1} checked={on} disabled={!!busy} title={on ? "ステージから外す" : "ステージする"} onClick={(e) => e.stopPropagation()} onChange={() => one(i)} />
              <FileMark mark={mark} />
              <FileName file={i.file} />
            </div>
          );
        })}
      </>
    );
  };

  return (
    <>
      <div className="git-body">
        <div className="git-side">
          {(every.length > 8 || sift) && <input ref={siftBox} className="text-input small sans" value={sift} placeholder="ファイルを絞り込む（/）" spellCheck={false} onChange={(e) => { setSift(e.target.value); setSel(0); setPicked(new Set()); }} />}
          <div className="git-list" ref={list}>
            {group(false, true)}
            {group(true)}
            {group(false)}
            {!items.length && <div className="git-clean">{sift ? "見つかりませんでした" : "変更はありません"}</div>}
          </div>
          <textarea ref={field} className="text-input" rows={3} value={message} placeholder="コミットメッセージ（c）" onChange={(e) => setMessage(e.target.value)} />
          <label className="check small"><input type="checkbox" checked={amend} onChange={toggleAmend} />直前のコミットを直す（amend）<kbd>⇧A</kbd></label>
          <button className="btn small ghost git-options" onClick={(e) => optionMenu(e.currentTarget)}>{options.length ? OPTION.filter(([o]) => options.includes(o)).map(([, , l]) => l).join("・") : "コミットの設定"} <kbd>⇧O</kbd></button>
          <button className="btn primary" disabled={!!busy || (!staged && !amend) || !message.trim()} title={staged || amend ? "" : "コミットするファイルを、先に Space でステージしてください"} onClick={commit}>
            {amend ? "直前のコミットを直す" : staged ? `${staged} 件をコミット` : "コミット"} <kbd>{isMac ? "⌘" : "Ctrl+"}Enter</kbd>
          </button>
        </div>
        <div className="git-diff">
          {now && (
            <div className="git-now">
              <b>{nameOf(now.file.path)}</b>
              <span>{conflict ? (clash ? `${left} ｜ ${right}　競合 ${clash.blocks.length} か所` : texts ? "競合の印は残っていません。Space で解決済みにできます" : "") : now.staged ? "前回のコミット → ステージ済み" : now.file.work === "?" ? "新しいファイル" : "ステージ済み（なければ前回のコミット）→ 今のファイル"}</span>
              <span className="git-verdict">{texts ? diff.verdict || "文字は同じです" : ""}</span>
            </div>
          )}
          {texts ? diff.body : <div className="diff-none">{note}</div>}
        </div>
      </div>
      <div className="dialog-buttons">
        {asking ? (
          <>
            <span className="set-desc batch-status">
              {asking.every((i) => i.file.work === "?") ? `${names(asking)}をゴミ箱に入れますか？` : `${names(asking)}の変更を取り消しますか？${asking.every((i) => i.file.work === "D") ? "" : "今のファイルはゴミ箱に残ります"}`}
            </span>
            <button className="btn danger" onClick={() => discard(asking)}>{asking.every((i) => i.file.work === "?") ? "ゴミ箱に入れる" : "取り消す"} <kbd>Enter</kbd></button>
            <button className="btn" onClick={() => setAsking(null)}>やめる <kbd>Esc</kbd></button>
          </>
        ) : (
          <>
            {pick.on ? <span className="git-hint"><kbd>j</kbd> <kbd>k</kbd> 行（<kbd>⇧</kbd> で広げる）　<kbd>n</kbd> <kbd>p</kbd> まとまり　<kbd>Esc</kbd> ファイルへ戻る</span> : texts && diff.buttons}
            <span className="git-acts">
              {pick.on && conflict && clash ? (
                <>
                  <button className="btn" disabled={!!busy} onClick={() => settle("ours")}>左を使う <kbd>[</kbd></button>
                  <button className="btn" disabled={!!busy} onClick={() => settle("theirs")}>右を使う <kbd>]</kbd></button>
                  <button className="btn" disabled={!!busy} title="⇧B なら右、左の順" onClick={() => settle("both")}>両方（左、右の順） <kbd>b</kbd></button>
                </>
              ) : pick.on && !conflict ? (
                <>
                  <button className="btn" disabled={!!busy || now?.staged} onClick={askLines}>{pick.chosen.length} 行の変更を取り消す… <kbd>x</kbd></button>
                  <button className="btn primary" disabled={!!busy} onClick={() => lines(now!.staged ? "unstage" : "stage")}>{pick.chosen.length} 行を{now!.staged ? "ステージから外す" : "ステージ"} <kbd>Space</kbd></button>
                </>
              ) : conflict ? (
                sides.map(([label, ours], i) => <button key={label} className="btn" disabled={!!busy} onClick={() => take(now, ours)}>{label} <kbd>{"[]"[i]}</kbd></button>)
              ) : (
                <>
                  <button className="btn" disabled={!items.length || !!busy || !!state} title="変更をいったんしまい、前回のコミットの状態に戻します" onClick={() => stash()}>すべて退避… <kbd>⇧S</kbd></button>
                  <button className="btn" disabled={!chosen.length || !!busy || !!state} title="選んでいるファイルの変更だけをしまいます。⇧↑↓ や ⇧クリックで複数選べます" onClick={stashChosen}>{many.length > 1 ? `${many.length} 件を退避…` : "退避…"} <kbd>s</kbd></button>
                  <button className="btn" disabled={!chosen.length || !!busy} onClick={ask}>変更を取り消す <kbd>x</kbd></button>
                </>
              )}
              {!pick.on && texts && diff.verdict && <button className="btn" title={conflict ? "競合を 1 か所ずつ選びます" : "一部の行だけをステージしたり、取り消したりします"} onClick={pick.enter}>{conflict ? "1 か所ずつ選ぶ" : "行を選ぶ"} <kbd>l</kbd></button>}
              {!pick.on && <button className="btn" disabled={!now || !!busy} onClick={flip}>{chosen.length && chosen.every((i) => i.staged) ? "ステージから外す" : conflict ? "解決済みにする" : "ステージ"} <kbd>Space</kbd></button>}
            </span>
          </>
        )}
      </div>
    </>
  );
}
