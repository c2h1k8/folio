/** g s: the Git repository of the folder on screen: changes, history, branches, tags and stashes. */
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { current, otherPane } from "../actions";
import { api, errText, type GitAction, type GitBranch, type GitChanges, type GitNamed, type GitRefs, type GitStash } from "../api";
import { bindingsOf, chordOf } from "../commands";
import { composing } from "../platform";
import { terminalHere, toggleTerminal, useTerminal } from "../terminal";
import { useStore } from "../store";
import { formatDate } from "../view";
import { Changes } from "./GitChanges";
import { CommitDetail } from "./GitCommit";
import { GitLog } from "./GitLog";
import { ask, nameOf, openMenu, toast, type GitCtx } from "./GitParts";

type View = { kind: "changes" } | { kind: "log"; rev: string; file: string } | { kind: "stash"; id: string };
/** Whether new files go into a stash of everything, as chosen last. */
const UNTRACKED = "folio.stashUntracked";
const PATCH = ["patch", "diff", "mbox"];
const NO_REFS: GitRefs = { branches: [], remotes: [], tags: [], stashes: [], state: "" };
const DOING: Record<string, string> = { merge: "マージ", "cherry-pick": "チェリーピック", revert: "打ち消し", rebase: "リベース", am: "パッチの適用" };
/** "WIP on main: 1a2b3c4 subject" / "On main: what was typed" */
const stashName = (s: GitStash) => s.message.replace(/^On [^:]+: /, "").replace(/^WIP on ([^:]+): \w+ /, "$1 の途中: ");

/** `file`: the history of the item under the cursor. */
/** Applies the patch under the cursor: to the repository on screen, or else the one in the other pane. */
export async function openPatch() {
  const s = useStore.getState();
  const { entry } = current();
  if (!entry || entry.isDir || !PATCH.includes(entry.ext)) return void s.toast({ kind: "info", text: "パッチ（.patch / .diff）を選んでください" });
  const other = otherPane();
  for (const path of [s.tab().path, other === null ? "" : s.tab(other).path]) {
    const git = path && !path.includes("://") ? await api.gitChanges(path).catch(() => null) : null;
    if (git) return s.set({ gitView: { ...git, patch: entry.path } });
  }
  s.toast({ kind: "info", text: "適用先のリポジトリを、このペインか反対側のペインで開いてください" });
}

export async function openGit(file = false) {
  const s = useStore.getState();
  const { path } = s.tab();
  const { entry } = current();
  if (path.includes("://") || /\.zip([\\/]|$)/i.test(path)) return void s.toast({ kind: "info", text: "このフォルダでは Git を使えません" });
  if (file && !entry) return;
  try {
    const git = await api.gitChanges(path);
    // (In the flat view, an item may be deeper than the folder on screen.)
    const inner = entry?.path.slice(path.length).replace(/\\/g, "/").replace(/^\//, "");
    s.set({ gitView: { ...git, file: file ? git.prefix + inner + (entry!.isDir ? "/" : "") : undefined } });
  } catch (e) {
    s.toast({ kind: "info", text: errText(e) });
  }
}

/** The marks in the panes, after something was staged or committed (no file changed, so nothing tells them). */
function refreshMarks() {
  const s = useStore.getState();
  if (!s.settings.gitStatus) return;
  for (const p of s.panes) {
    const { id, path } = p.tabs[p.active];
    if (!path.includes("://")) void api.gitStatus(path).then((git) => useStore.getState().patchTab(id, { git }), () => {});
  }
}

export function GitView() {
  const start = useStore((s) => s.gitView);
  return start && <Git key={start.root + (start.file ?? "") + (start.patch ?? "")} start={start} />;
}

function Git({ start }: { start: GitChanges & { file?: string; patch?: string } }) {
  const [git, setGit] = useState<GitChanges>(start);
  const [refs, setRefs] = useState(NO_REFS);
  const [view, setView] = useState<View>(start.file ? { kind: "log", rev: "", file: start.file } : { kind: "changes" });
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [message, setMessage] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const keys = useRef<GitCtx["keys"]["current"]>(null);
  const working = useRef(false);
  const { root } = git;
  const focus = useCallback(() => box.current?.focus(), []);

  const close = useCallback(() => {
    useStore.getState().set({ gitView: null });
    refreshMarks();
  }, []);
  // Back here after a question or a menu.
  const covered = useStore((s) => !!s.dialog);
  useEffect(() => {
    if (!covered) focus();
  }, [covered, focus]);
  useEffect(() => void api.gitRefs(root).then(setRefs, (e) => setErr(errText(e))), [root]);

  const run = useCallback(
    async (what: string, f?: () => Promise<unknown>) => {
      if (working.current) return "いま別の操作をしています";
      working.current = true;
      setBusy(what);
      setErr("");
      let err = "";
      try {
        await f?.();
      } catch (e) {
        err = errText(e);
      }
      // How things stand now (also when it failed half way).
      try {
        const [g, r] = await Promise.all([api.gitChanges(root), api.gitRefs(root)]);
        setGit(g);
        setRefs(r);
        if (err && g.files.some((x) => x.work === "U")) {
          setView({ kind: "changes" });
          setErr(
            /resolve your current index|unmerged|not possible because|needs merge/.test(err)
              ? "競合しているファイルが残っています。先に解決してから、もう一度行ってください。"
              : `同じところが両方で変わっていて、自動では決められないファイルがあります。「競合」のファイルを 1 つずつ解決して${r.state ? "から「続ける」を押して" : ""}ください。${r.state ? "" : ""}`,
          );
          working.current = false;
          setBusy("");
          return err;
        }
      } catch (e) {
        err ||= errText(e);
      }
      setErr(err);
      working.current = false;
      setBusy("");
      return err;
    },
    [root],
  );
  /** Reads how things stand without a word: after a command in the terminal, or back from another app. */
  const reload = useCallback(async () => {
    if (working.current) return;
    const [g, r] = await Promise.all([api.gitChanges(root), api.gitRefs(root)]);
    if (working.current) return;
    // (The same as before stays the same object: nothing is drawn or read again.)
    setGit((old) => (JSON.stringify(old) === JSON.stringify(g) ? old : g));
    setRefs((old) => (JSON.stringify(old) === JSON.stringify(r) ? old : r));
  }, [root]);
  useEffect(() => {
    let t = 0;
    const soon = (ms: number) => {
      clearTimeout(t);
      t = window.setTimeout(() => void reload().catch(() => {}), ms);
    };
    const onFocus = () => soon(100);
    const off = listen("term-data", () => useTerminal.getState().ran && soon(500));
    window.addEventListener("focus", onFocus);
    return () => {
      clearTimeout(t);
      window.removeEventListener("focus", onFocus);
      void off.then((f) => f());
    };
  }, [reload]);

  const termOn = useStore((s) => s.settings.terminal);
  const term = useTerminal((s) => s.open) && termOn;
  const termHeight = useTerminal((s) => s.height);
  useEffect(() => {
    if (!term) focus();
  }, [term, focus]);
  const terminal = () => {
    if (term) toggleTerminal();
    else terminalHere(root);
  };

  const act = useCallback(
    async (what: string, action: GitAction, done?: string) => {
      const err = await run(what, () => api.gitDo(root, action));
      if (!err && done) toast(done);
      return err;
    },
    [run, root],
  );
  const makePatch = useCallback<GitCtx["makePatch"]>(
    async (name, { id = "", stash = false, files = [] }) => {
      const dest = await saveDialog({ defaultPath: `${name.replace(/[\\/:*?"<>|\s]+/g, "-").slice(0, 60)}.patch`, filters: [{ name: "パッチ", extensions: ["patch"] }] });
      focus();
      if (dest) void run("パッチを作っています", () => api.gitPatch(root, id, stash, files, dest)).then((e) => !e && toast(`パッチを保存しました: ${dest}`));
    },
    [root, run, focus],
  );
  const applyPatch = async (file?: string | null) => {
    file ??= await openDialog({ filters: [{ name: "パッチ", extensions: PATCH }] });
    focus();
    if (!file) return;
    try {
      const p = await api.gitPatchInfo(root, file);
      ask({
        title: "パッチを適用しますか？",
        message: `${p.subject ? `「${p.subject}」\n` : ""}${p.files.slice(0, 10).join("\n")}${p.files.length > 10 ? `\nほか ${p.files.length - 10} 件` : ""}\n\n${p.clean ? "そのまま適用できます。" : "今のファイルとぶつかるところがあります。競合になったら、1 つずつ選んで解決できます。"}`,
        checkbox: p.commit ? { label: "コミットとして取り込む（作者とメッセージもそのまま）", checked: true } : undefined,
        confirmLabel: "適用する",
        onConfirm: (_, commit) => {
          commit &&= p.commit;
          void act("適用しています", { do: "applyPatch", file, commit, reverse: false }).then((e) => {
            if (e) return;
            setView(commit ? { kind: "log", rev: "", file: "" } : { kind: "changes" });
            toast("パッチを適用しました", commit || !p.clean ? undefined : { label: "元に戻す", run: () => void act("戻しています", { do: "applyPatch", file, commit: false, reverse: true }) });
          });
        },
      });
    } catch (e) {
      setErr(errText(e));
    }
  };
  useEffect(() => {
    if (start.patch) void applyPatch(start.patch);
  }, []); // eslint-disable-line
  const ctx = useMemo<GitCtx>(() => ({ git, refs, busy, run, act, setErr, keys, focus, makePatch }), [git, refs, busy, run, act, focus, makePatch]);

  const head = refs.branches.find((b) => b.current);
  const conflicts = git.files.filter((f) => f.work === "U").length;
  const localOf = (remote: string) => remote.slice(remote.indexOf("/") + 1);

  const switchTo = async (name: string, remote: boolean) => {
    const local = remote ? refs.branches.find((b) => b.name === localOf(name)) : undefined;
    if (local?.current) return void toast(`すでに「${local.name}」にいます`);
    const action: GitAction = remote && !local ? { do: "track", name } : { do: "switch", name: local?.name ?? name };
    const label = local?.name ?? (remote ? localOf(name) : name);
    const err = await act("切り替えています", action, `「${label}」に切り替えました`);
    if (!/would be overwritten/.test(err)) return;
    setErr("");
    ask({
      title: "変更を退避して切り替えますか？",
      message: `まだコミットしていない変更が、「${label}」のファイルとぶつかります。変更をいったん退避し、切り替えたあとに戻します。`,
      confirmLabel: "退避して切り替える",
      onConfirm: () =>
        void run("切り替えています", async () => {
          await api.gitDo(root, { do: "stashPush", message: `「${label}」への切り替え`, files: [], untracked: true });
          const [kept] = (await api.gitRefs(root)).stashes;
          try {
            await api.gitDo(root, action);
          } finally {
            // Clashes stay in the files, and the stash is kept then.
            await api.gitDo(root, { do: "stashApply", index: 0, id: kept.id, drop: true });
          }
          toast(`「${label}」に切り替えました`);
        }),
    });
  };
  const newBranch = (at: string, label: string) =>
    ask({ title: "新しいブランチ", message: `${label}から作ります`, input: { value: "", placeholder: "feature/名前" }, checkbox: { label: "作ったら切り替える", checked: true }, confirmLabel: "作る", onConfirm: (name, go) => void (name.trim() && act("作っています", { do: "create", name: name.trim(), at, switch: go }, `「${name.trim()}」を作りました`)) });
  const remove = async (b: GitBranch) => {
    const undo = { label: "元に戻す", run: () => void act("戻しています", { do: "create", name: b.name, at: b.id, switch: false }) };
    const err = await run("削除しています", () => api.gitDo(root, { do: "delete", name: b.name, force: false }));
    if (!err) return toast(`ブランチ「${b.name}」を削除しました`, undo);
    if (!/not fully merged/.test(err)) return;
    setErr("");
    const only = await api.gitLog(root, { rev: `HEAD..refs/heads/${b.name}`, file: "", query: "", by: "message", skip: 0, limit: 100 }).catch(() => []);
    ask({
      title: `「${b.name}」を削除しますか？`,
      message: `${head ? `「${head.name}」` : "今いる場所"}に入っていないコミットが ${only.length === 100 ? "100 件以上" : `${only.length} 件`}あります。\n${only.slice(0, 8).map((c) => `・${c.subject}`).join("\n")}${only.length > 8 ? "\n・ほか" : ""}`,
      confirmLabel: "それでも削除",
      danger: true,
      onConfirm: () => void run("削除しています", () => api.gitDo(root, { do: "delete", name: b.name, force: true })).then((e) => !e && toast(`ブランチ「${b.name}」を削除しました`, undo)),
    });
  };
  const merge = (name: string) => void act("マージしています", { do: "merge", name }, `「${name}」を${head ? `「${head.name}」に` : ""}マージしました`);

  /** Moves the branch back. With `hard` the files too: what isn't committed is put in a stash first. */
  const reset = (id: string, hard: boolean) =>
    run("戻しています", async () => {
      if (hard && (await api.gitChanges(root)).files.length) await api.gitDo(root, { do: "stashPush", message: "戻す前の変更", files: [], untracked: true });
      await api.gitDo(root, { do: "reset", id, mode: hard ? "hard" : "mixed" });
    });
  const resetTo = async (id: string, label: string, hard: boolean) => {
    const [from] = await api.gitLog(root, { rev: "HEAD", file: "", query: "", by: "message", skip: 0, limit: 1 });
    const lost = await api.gitLog(root, { rev: `${id}..HEAD`, file: "", query: "", by: "message", skip: 0, limit: 100 }).catch(() => []);
    ask({
      title: `${head ? `「${head.name}」` : "今いる場所"}を「${label}」まで戻しますか？`,
      message:
        `${lost.length ? `外れるコミットは ${lost.length === 100 ? "100 件以上" : `${lost.length} 件`}です。\n${lost.slice(0, 8).map((c) => `・${c.subject}`).join("\n")}${lost.length > 8 ? "\n・ほか" : ""}\n` : ""}` +
        (hard ? `ファイルも「${label}」の状態になります。${git.files.length ? "まだコミットしていない変更は、スタッシュに退避します。" : ""}` : "外れたコミットの変更は、コミットしていない変更として残ります。") +
        (git.upstream ? "\nサーバーに送信済みのコミットを外すと、そのままでは送信できなくなります。" : ""),
      confirmLabel: "戻す",
      danger: hard,
      onConfirm: () => void reset(id, hard).then((e) => !e && from && toast(`「${label}」まで戻しました`, { label: "元に戻す", run: () => void reset(from.id, hard) })),
    });
  };

  /** `files`: only these (none: everything). */
  const stash = (files: string[] = []) => {
    const fresh = git.files.filter((f) => f.work === "?").length;
    const names = files.slice(0, 6).map((f) => `・${nameOf(f)}`).join("\n") + (files.length > 6 ? `\n・ほか ${files.length - 6} 件` : "");
    ask({
      title: files.length ? `選んだ ${files.length} 件を退避（スタッシュ）` : "すべての変更を退避（スタッシュ）",
      message: files.length ? `${names}\nほかの変更はそのまま残ります。` : "コミットしていない変更をすべてしまい、前回のコミットの状態に戻します。",
      input: { value: "", placeholder: "スタッシュの名前（空でもよい）" },
      // (Files that were chosen are taken, new ones or not.)
      checkbox: files.length || !fresh ? undefined : { label: `未追跡のファイル（新しいファイル ${fresh} 件）も含める`, checked: localStorage.getItem(UNTRACKED) !== "0" },
      confirmLabel: "退避する",
      onConfirm: (m, all) => {
        const asked = !files.length && fresh > 0;
        if (asked) localStorage.setItem(UNTRACKED, all ? "1" : "0");
        void act("退避しています", { do: "stashPush", message: m, files, untracked: !asked || all }, files.length ? `${files.length} 件を退避しました` : asked && !all ? "変更を退避しました（未追跡のファイルは残しています）" : "変更をすべて退避しました");
      },
    });
  };
  const unstash = (s: GitStash, drop: boolean) =>
    void act("戻しています", { do: "stashApply", index: s.index, id: s.id, drop }, drop ? "退避した変更を戻しました" : "退避した変更を適用しました（スタッシュは残しています）").then((e) => (e ? setErr((m) => `${m}\n退避した変更は、スタッシュに残っています。`) : setView({ kind: "changes" })));
  const drop = (s: GitStash) =>
    ask({
      title: `「${stashName(s)}」を捨てますか？`,
      message: `${formatDate(s.at)} に退避した変更です。`,
      confirmLabel: "捨てる",
      danger: true,
      onConfirm: () => void run("捨てています", () => api.gitDo(root, { do: "stashDrop", index: s.index, id: s.id })).then((e) => !e && (setView({ kind: "changes" }), toast("スタッシュを捨てました", { label: "元に戻す", run: () => void act("戻しています", { do: "stashStore", id: s.id, message: s.message }) }))),
    });

  const branchMenu = (b: GitBranch) => [
    { label: "切り替える", disabled: b.current, run: () => void switchTo(b.name, false) },
    { label: `${head ? `「${head.name}」` : "今いる場所"}にマージする`, disabled: b.current, run: () => merge(b.name) },
    { label: "ここから新しいブランチ…", run: () => newBranch(b.name, `「${b.name}」`) },
    null,
    { label: "名前を変更…", run: () => ask({ title: "ブランチの名前を変更", input: { value: b.name }, confirmLabel: "変更", onConfirm: (to) => void (to.trim() && to.trim() !== b.name && act("変更しています", { do: "rename", from: b.name, to: to.trim() })) }) },
    { label: "削除", danger: true, disabled: b.current, run: () => void remove(b) },
  ];
  const remoteMenu = (r: GitNamed) => [
    { label: "切り替える（手元にブランチを作る）", run: () => void switchTo(r.name, true) },
    { label: `${head ? `「${head.name}」` : "今いる場所"}にマージする`, run: () => merge(r.name) },
    { label: "ここから新しいブランチ…", run: () => newBranch(r.name, `「${r.name}」`) },
  ];
  const tagMenu = (t: GitNamed) => [
    { label: "ここから新しいブランチ…", run: () => newBranch(`refs/tags/${t.name}`, `「${t.name}」`) },
    { label: "サーバーに送信", run: () => void act("送信しています", { do: "pushTag", name: t.name }, `タグ「${t.name}」を送信しました`) },
    null,
    { label: "手元から削除", danger: true, run: () => void run("削除しています", () => api.gitDo(root, { do: "deleteTag", name: t.name })).then((e) => !e && toast(`タグ「${t.name}」を削除しました`, { label: "元に戻す", run: () => void act("戻しています", { do: "tag", name: t.name, at: t.object }) })) },
  ];
  const stashMenu = (s: GitStash) => [
    { label: "適用（スタッシュは残す）", run: () => unstash(s, false) },
    { label: "適用して、スタッシュから消す", run: () => unstash(s, true) },
    { label: "パッチを作る…", run: () => ctx.makePatch(stashName(s), { id: s.id, stash: true }) },
    null,
    { label: "捨てる…", danger: true, run: () => drop(s) },
  ];

  const sync = (push: boolean) =>
    void run(push ? "送信しています" : "取り込んでいます", () => api.gitSync(root, push, git.upstream)).then((e) => {
      if (!e) toast(push ? "送信しました（push）" : "取り込みました（pull）");
      else if (push && /rejected/.test(e)) setErr("サーバーに、まだ取り込んでいないコミットがあります。先に「取り込む」を行ってください。\n" + e);
      else if (!push && /fast-forward/.test(e)) setErr(`手元とサーバーの両方に新しいコミットがあります。左の「サーバー」から「${head?.upstream ?? "相手のブランチ"}」を右クリックして、マージしてください。\n` + e);
    });

  const goOn = () => void act("続けています", { do: "continue", state: refs.state }, `${DOING[refs.state]}が終わりました`);
  const giveUp = () => ask({ title: `${DOING[refs.state]}をやめますか？`, message: "始める前の状態に戻ります。ここまでに解決した競合は失われます。", confirmLabel: "やめて元に戻す", danger: true, onConfirm: () => void act("元に戻しています", { do: "abort", state: refs.state }) });
  const more = [
    { label: "パッチを適用…", run: () => void applyPatch() },
    { label: "すべての変更を退避…", disabled: !git.files.length || !!refs.state, run: () => stash() },
    { label: "新しいブランチ…", run: () => newBranch("HEAD", "今いる場所") },
    null,
    { label: "読み直す", run: () => void run("読み直しています") },
    { label: "キーの一覧（?）", run: () => setHelp(true) },
  ];
  const menus = useRef(new Map<string, (el: Element) => void>());
  const [help, setHelp] = useState(false);

  /** The keys while the list on the left has them: j k move, Enter shows, m its menu, l or Esc back. */
  const sideKey = (e: React.KeyboardEvent) => {
    const here = (e.target as HTMLElement).closest<HTMLElement>(".git-refs button");
    if (!here) return false;
    const all = [...box.current!.querySelectorAll<HTMLElement>(".git-refs button:not(.git-add)")];
    const to = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 }[e.key];
    if (to) all[Math.max(0, Math.min(all.indexOf(here) + to, all.length - 1))].focus();
    else if (e.key === "g" || e.key === "Home") all[0].focus();
    else if (e.key === "G" || e.key === "End") all.at(-1)!.focus();
    else if (e.key === "m") (menus.current.get(here.dataset.key ?? "") ?? (() => {}))(here);
    else if (e.key === "o" && here.classList.contains("git-item")) here.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    else if (["l", "ArrowRight", "Escape", "h", "ArrowLeft"].includes(e.key)) focus();
    else return false;
    return true;
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (composing(e)) return;
    if (bindingsOf("terminal-panel").includes(chordOf(e.nativeEvent) ?? "")) return e.preventDefault(), terminal();
    const typing = (e.target as HTMLElement).closest("textarea, select, input:not([type=checkbox])");
    if (!typing && (e.metaKey || e.ctrlKey || e.altKey)) return;
    // (Enter and Space on a button press that button.)
    if (help) return e.preventDefault(), setHelp(false);
    if (!typing && (e.key === "Enter" || e.key === " ") && (e.target as HTMLElement).closest("button, input")) return;
    if (sideKey(e)) return e.preventDefault();
    if (keys.current?.(e)) return e.preventDefault();
    if (typing) return;
    const side = box.current?.querySelector(".git-refs");
    if (e.key === "Escape") close();
    else if (e.key === "?") setHelp(true);
    else if (e.key === "h" || e.key === "ArrowLeft") (side?.querySelector<HTMLElement>(".git-item.on") ?? side?.querySelector<HTMLElement>("button"))?.focus();
    else if (e.key === ".") openMenu(box.current?.querySelector(".git-more"), more);
    else if (e.key === "C" && refs.state && !conflicts) goOn();
    else if (e.key === "X" && refs.state) giveUp();
    else if (e.key === "1") setView({ kind: "changes" });
    else if (e.key === "2") setView({ kind: "log", rev: "", file: "" });
    else if (e.key === "r") void run("読み直しています");
    else if (e.key === "T") terminal();
    else if (e.key === "P") sync(true);
    else if (e.key === "F") sync(false);
    else if (e.key === "f") void act("サーバーを確認しています", { do: "fetch" });
    else if (e.key === "b") openMenu(side, [...refs.branches.map((b) => ({ label: b.name, disabled: b.current, run: () => void switchTo(b.name, false) })), null, { label: "新しいブランチ…", run: () => newBranch("HEAD", "今いる場所") }]);
    else if (e.key === "S") git.files.length && !refs.state && stash();
    else if (e.key === "u" && refs.stashes.length) openMenu(side, refs.stashes.map((s) => ({ label: `適用して消す: ${stashName(s)}`, run: () => unstash(s, true) })));
    else return;
    e.preventDefault();
  };

  const item = (key: string, label: React.ReactNode, on: boolean, click: () => void, extra: { title?: string; menu?: Parameters<typeof openMenu>[1]; open?: () => void; bold?: boolean } = {}) => {
    menus.current.set(key, (el) => extra.menu && openMenu(el, extra.menu));
    return (
    <button key={key} data-key={key} tabIndex={-1} className={`git-item${on ? " on" : ""}${extra.bold ? " now" : ""}`} title={extra.title} onClick={() => { click(); focus(); }} onDoubleClick={extra.open} onContextMenu={(e) => { e.preventDefault(); if (extra.menu) openMenu(e, extra.menu); }}>
      {label}
    </button>
    );
  };
  const log = (rev: string) => setView({ kind: "log", rev, file: "" });
  const at = view.kind === "log" ? view.rev : null;
  const kept = view.kind === "stash" ? refs.stashes.find((s) => s.id === view.id) : undefined;

  return (
    <div className="overlay center" onMouseDown={close}>
      <div ref={box} className={`dialog diff git${term ? " with-term" : ""}`} style={term ? { height: `calc(94vh - ${termHeight + 10}px)` } : undefined} tabIndex={-1} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
        <div className="git-head">
          <b>{head?.name ?? git.branch}</b>
          {git.ahead > 0 && <span className="git-ab" title="まだ送信していないコミット">↑{git.ahead}</span>}
          {git.behind > 0 && <span className="git-ab" title="まだ取り込んでいないコミット（前回の確認時点）">↓{git.behind}</span>}
          <span className="git-root">{busy ? <><span className="spin" /> {busy}…</> : git.root}</span>
          <button className="btn small" disabled={!!busy} title="サーバーに新しいコミットがあるか確かめます。手元のファイルは変わりません（fetch）" onClick={() => void act("サーバーを確認しています", { do: "fetch" })}>確認 <kbd>f</kbd></button>
          <button className="btn small" disabled={!!busy || !git.upstream} title={git.upstream ? "サーバーの新しいコミットを取り込みます（pull）" : "このブランチはまだサーバーにありません"} onClick={() => sync(false)}>取り込む <kbd>⇧F</kbd></button>
          <button className="btn small" disabled={!!busy || (git.upstream && !git.ahead)} title={git.upstream ? "コミットをサーバーへ送ります（push）" : "このブランチをサーバーに作って送ります（push）"} onClick={() => sync(true)}>送信 <kbd>⇧P</kbd></button>
          <button className={`btn small${term ? " on" : ""}`} title="このリポジトリでターミナルを開きます。コマンドのあと、この画面も新しくなります" onClick={terminal}>ターミナル <kbd>⇧T</kbd></button>
          <button className="btn small git-more" title="ほかの操作" onClick={(e) => openMenu(e.currentTarget, more)}>… <kbd>.</kbd></button>
          <button className="btn small ghost" title="閉じる（Esc）" onClick={close}>×</button>
        </div>
        {refs.state && (
          <div className="git-state">
            <span>{DOING[refs.state]}の途中です。{conflicts ? `解決していない競合が ${conflicts} 件あります` : "競合はすべて解決しました"}</span>
            <button className="btn small" disabled={!!busy} onClick={giveUp}>やめる… <kbd>⇧X</kbd></button>
            <button className="btn small primary" disabled={!!busy || conflicts > 0} onClick={goOn}>続ける <kbd>⇧C</kbd></button>
          </div>
        )}
        {err && <pre className="git-err">{err}</pre>}
        {help && <Keys />}
        <div className="git-main">
          <div className="git-refs">
            {item("changes", <><span className="git-item-name">変更 {git.files.length || ""}</span><kbd>1</kbd></>, view.kind === "changes", () => setView({ kind: "changes" }))}
            {item("log", <><span className="git-item-name">履歴</span><kbd>2</kbd></>, at === "", () => log(""))}
            <Section title="ブランチ" hint="b" count={refs.branches.length} add={() => newBranch("HEAD", "今いる場所")}>
              {refs.branches.map((b) => item(b.name, <><span className="git-item-name">{b.name}</span><Track track={b.track} /></>, at === `refs/heads/${b.name}`, () => log(`refs/heads/${b.name}`), { title: `${b.name}${b.current ? "（今のブランチ）" : "\nダブルクリックで切り替え"}`, menu: branchMenu(b), open: () => !b.current && void switchTo(b.name, false), bold: b.current }))}
            </Section>
            <Section title="スタッシュ" hint="u" count={refs.stashes.length}>
              {refs.stashes.map((s) => item(s.id, <span className="git-item-name">{stashName(s)}</span>, kept === s, () => setView({ kind: "stash", id: s.id }), { title: `${formatDate(s.at)}\n${s.message}`, menu: stashMenu(s) }))}
            </Section>
            <Section title="サーバー" count={refs.remotes.length} shut={refs.remotes.length > 12}>
              {refs.remotes.map((r) => item(r.name, <span className="git-item-name">{r.name}</span>, at === `refs/remotes/${r.name}`, () => log(`refs/remotes/${r.name}`), { title: `${r.name}\nダブルクリックで切り替え`, menu: remoteMenu(r), open: () => void switchTo(r.name, true) }))}
            </Section>
            <Section title="タグ" count={refs.tags.length} shut={refs.tags.length > 5}>
              {refs.tags.map((t) => item(t.name, <span className="git-item-name">{t.name}</span>, at === `refs/tags/${t.name}`, () => log(`refs/tags/${t.name}`), { title: t.name, menu: tagMenu(t) }))}
            </Section>
          </div>
          <div className="git-view">
            {view.kind === "changes" ? (
              <Changes ctx={ctx} message={message} setMessage={setMessage} close={close} stash={stash} />
            ) : view.kind === "log" ? (
              <GitLog ctx={ctx} rev={view.rev} file={view.file} onAll={() => log("")} newBranch={newBranch} resetTo={(id, label, hard) => void resetTo(id, label, hard).catch((e) => setErr(errText(e)))} switchTo={(n, r) => void switchTo(n, r)} />
            ) : kept ? (
              <>
                <div className="git-stash">
                  <b>{stashName(kept)}</b>
                  <button className="btn small primary" disabled={!!busy} onClick={() => unstash(kept, true)}>適用して消す</button>
                  <button className="btn small" disabled={!!busy} onClick={() => unstash(kept, false)}>適用（残す）</button>
                  <button className="btn small" disabled={!!busy} onClick={() => drop(kept)}>捨てる…</button>
                </div>
                <CommitDetail ctx={ctx} commit={kept} stash active onActive={() => {}} />
              </>
            ) : (
              <div className="git-clean">このスタッシュはもうありません</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const KEYS: [string, [string, string][]][] = [
  ["どこでも", [["1 / 2", "変更 / 履歴"], ["h ←", "左の一覧へ"], ["b", "ブランチを切り替える"], ["u", "スタッシュを適用"], ["⇧S", "すべて退避"], ["f", "サーバーを確認"], ["⇧F / ⇧P", "取り込む / 送信"], ["⇧T", "ターミナル"], [".", "ほかの操作（パッチを適用など）"], ["⇧C / ⇧X", "マージなどを続ける / やめる"], ["r", "読み直す"], ["Esc", "閉じる"]]],
  ["左の一覧", [["j k", "移動"], ["Enter", "履歴や中身を見る"], ["o", "そのブランチに切り替える"], ["m", "メニュー（マージ・名前の変更・削除など）"], ["l →", "戻る"]]],
  ["変更", [["j k", "移動（⇧ で複数選択）"], ["Space", "ステージする / 外す"], ["a", "すべてステージ / 外す"], ["c", "メッセージを書く（⌘/Ctrl+Enter でコミット）"], ["⇧A", "直前のコミットを直す"], ["s", "選んだものを退避"], ["x", "変更を取り消す"], ["[ / ]", "競合：今のブランチ側 / 取り込む側"], ["m", "メニュー（パッチを作るなど）"], ["Enter", "Folio の一覧で表示"]]],
  ["履歴", [["j k", "移動（⇧ で複数選択）"], ["g / ⇧G", "最初 / 最後"], ["l h", "ファイルへ / コミットへ"], ["/", "探す（Tab で探す対象）"], ["m", "メニュー（取り込む・打ち消す・戻すなど）"], ["t", "今のファイルと比べる"]]],
  ["差分", [["n / p", "次 / 前の違い"], ["o", "違うところだけ"], ["w", "空白の違いを無視"]]],
];
function Keys() {
  return (
    <div className="git-keys">
      {KEYS.map(([title, l]) => (
        <section key={title}>
          <h4>{title}</h4>
          {l.map(([k, what]) => <div key={k}><kbd>{k}</kbd><span>{what}</span></div>)}
        </section>
      ))}
    </div>
  );
}

function Section({ title, hint, count, shut = false, add, children }: { title: string; hint?: string; count: number; shut?: boolean; add?: () => void; children: React.ReactNode }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const on = open ?? !shut;
  if (!count && !add) return null;
  return (
    <>
      <div className="git-section">
        <button tabIndex={-1} onClick={() => setOpen(!on)}>{on ? "▾" : "▸"} {title} {!on && count}</button>
        {hint && <kbd>{hint}</kbd>}
        {add && <button tabIndex={-1} className="git-add" title="新しいブランチ" onClick={add}>＋</button>}
      </div>
      {on && children}
    </>
  );
}

function Track({ track }: { track: string }) {
  if (!track) return null;
  if (track === "gone") return <span className="git-dir" title="サーバーのブランチはもうありません">なし</span>;
  const n = (w: string) => track.match(new RegExp(`${w} (\\d+)`))?.[1];
  return <span className="git-ab">{n("ahead") && `↑${n("ahead")}`}{n("behind") && `↓${n("behind")}`}</span>;
}
