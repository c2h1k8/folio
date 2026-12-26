/** g s: the Git repository of the folder on screen: changes, history, branches, tags and stashes. */
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { current, otherPane } from "../actions";
import { api, errText, type GitAction, type GitBranch, type GitChanges, type GitNamed, type GitRefs, type GitServer, type GitStash } from "../api";
import { bindingsOf, chordOf } from "../commands";
import { composing, join } from "../platform";
import { terminalHere, toggleTerminal, useTerminal } from "../terminal";
import { useStore } from "../store";
import { formatDate } from "../view";
import { rememberRepo } from "../gitRepoList";
import { runJob } from "../jobs";
import { Blame } from "./GitBlame";
import { Changes } from "./GitChanges";
import { Rewrite } from "./GitRewrite";
import { CommitDetail } from "./GitCommit";
import { SUB, useExtras } from "./GitExtras";
import { GitLog } from "./GitLog";
import { ask, branchName, nameOf, nativePath, openMenu, pressToast, toast, type GitCtx } from "./GitParts";

type View =
  | { kind: "blame"; at: string; path: string }
  | { kind: "compare"; from: [string, string]; to: [string, string] }
  | { kind: "commit"; commit: { id: string; at: number; author: string; path?: string } }
  | { kind: "rewrite"; base: string; from: string }
  | { kind: "changes" } | { kind: "log"; rev: string; file: string } | { kind: "stash"; id: string };
/** Whether new files go into a stash of everything, as chosen last. */
const UNTRACKED = "folio.stashUntracked";
/** Whether the server is asked again and again. */
const OFTEN = "folio.gitFetchOften";
const PATCH = ["patch", "diff", "mbox"];
const NO_REFS: GitRefs = { branches: [], remotes: [], tags: [], stashes: [], servers: [], state: "" };
const DOING: Record<string, string> = { merge: "マージ", "cherry-pick": "チェリーピック", revert: "打ち消し", rebase: "リベース", am: "パッチの適用", unstash: "退避した変更を戻す操作", patch: "パッチの適用" };
/** "WIP on main: 1a2b3c4 subject" / "On main: what was typed" */
const stashName = (s: GitStash) => s.message.replace(/^On [^:]+: /, "").replace(/^WIP on ([^:]+): \w+ /, "$1 の途中: ");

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

/** Copies a repository from a server into the folder on screen. */
export async function cloneRepo() {
  const s = useStore.getState();
  const parent = s.tab().path;
  if (parent.includes("://") || /\.zip([\\/]|$)/i.test(parent)) return void s.toast({ kind: "info", text: "このフォルダには複製できません" });
  const copied = (await navigator.clipboard.readText().catch(() => "")).trim();
  ask({
    title: "リポジトリを複製（クローン）",
    message: `開いているフォルダの中に作ります: ${parent}`,
    input: { value: /^(https?:\/\/|ssh:\/\/|git@)\S+$/.test(copied) ? copied : "", placeholder: "https://github.com/…/….git" },
    confirmLabel: "複製する",
    onConfirm: (text) => {
      const url = text.trim();
      const name = url.replace(/[\\/]+$/, "").replace(/\.git$/, "").split(/[\\/:]/).pop() ?? "";
      if (!name) return;
      void runJob(`「${name}」を複製`, () => api.gitClone(parent, url, name)).then(
        (d) => {
          if (d.error) s.toast({ kind: "error", text: d.error });
          else if (!d.cancelled) toast(`「${name}」を複製しました`, { label: "開く", run: () => void useStore.getState().navigate(useStore.getState().activePane, join(parent, name)) });
        },
        (e) => s.toast({ kind: "error", text: errText(e) }),
      );
    },
  });
}

/** `how`: "file": the history of the item under the cursor. "blame": who wrote its lines. */
export async function openGit(how: "" | "file" | "blame" = "") {
  const s = useStore.getState();
  const { path } = s.tab();
  const { entry } = current();
  if (path.includes("://") || /\.zip([\\/]|$)/i.test(path)) return void s.toast({ kind: "info", text: "このフォルダでは Git を使えません" });
  if (how && (!entry || (how === "blame" && entry.isDir))) return;
  try {
    const git = await api.gitChanges(path);
    // (In the flat view, an item may be deeper than the folder on screen.)
    const inner = entry?.path.slice(path.length).replace(/\\/g, "/").replace(/^\//, "");
    const item = how ? git.prefix + inner + (entry!.isDir ? "/" : "") : undefined;
    rememberRepo(git.root);
    s.set({ gitView: { ...git, file: how === "file" ? item : undefined, blame: how === "blame" ? item : undefined } });
  } catch (e) {
    if (!how && errText(e).includes("Git で管理されているフォルダではありません"))
      return ask({ title: "ここを Git で管理しますか？", message: `${path}\n\nこのフォルダを Git のリポジトリにします（git init）。中のファイルは変わりません。`, confirmLabel: "Git で管理する", onConfirm: () => void api.gitInit(path).then(() => openGit(), (e) => s.toast({ kind: "error", text: errText(e) })) });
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
  return start && <Git key={start.root + (start.file ?? "") + (start.patch ?? "") + (start.blame ?? "")} start={start} />;
}

function Git({ start }: { start: GitChanges & { file?: string; patch?: string; blame?: string } }) {
  const [git, setGit] = useState<GitChanges>(start);
  const [refs, setRefs] = useState(NO_REFS);
  const [view, putView] = useState<View>(start.blame ? { kind: "blame", at: "", path: start.blame } : start.file ? { kind: "log", rev: "", file: start.file } : { kind: "changes" });
  /** What was on show before a commit, a comparison and so on. */
  const back = useRef<View[]>([]);
  const setView = useCallback((v: View) => {
    back.current = [];
    putView(v);
  }, []);
  const visit = (v: View) => {
    back.current.push(view);
    putView(v);
  };
  const lastCommit = useRef("");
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
              : `同じところが両方で変わっていて、自動では決められないファイルがあります。「競合」のファイルを 1 つずつ解決して${r.state && r.state !== "unstash" && r.state !== "patch" ? "から「続ける」を押して" : ""}ください。`,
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
  const x = useExtras({ git, refs, run, setErr }, close, () => box.current?.querySelector(".git-more"));
  const { extras, web } = x;
  const xRef = useRef(x);
  xRef.current = x;
  const ctx = useMemo<GitCtx>(
    () => ({ git, refs, busy, run, act, setErr, keys, focus, makePatch, extras, web, more: (...a) => xRef.current.more(...a), openWeb: (u) => xRef.current.openWeb(u), blame: (path, at = "") => visitRef.current({ kind: "blame", at, path }) }),
    [git, refs, busy, run, act, focus, makePatch, extras, web?.repo], // eslint-disable-line
  );
  // A commit message starts as the repository wants it.
  const begun = useRef(false);
  useEffect(() => {
    if (!extras || begun.current) return;
    begun.current = true;
    if (extras.template) setMessage((m) => m || extras.template);
  }, [extras]);
  const [often, setOften] = useState(() => localStorage.getItem(OFTEN) === "1");
  useEffect(() => {
    if (!often || !refs.servers.length) return;
    const t = setInterval(() => !working.current && void api.gitDo(root, { do: "fetch" }).then(reload, () => {}), 10 * 60_000);
    return () => clearInterval(t);
  }, [often, root, reload, refs.servers.length]);
  const visitRef = useRef(visit);
  visitRef.current = visit;

  const head = refs.branches.find((b) => b.current);
  const conflicts = git.files.filter((f) => f.work === "U").length;
  const localOf = (remote: string) => {
    const server = refs.servers.map((s) => s.name).filter((n) => remote.startsWith(`${n}/`)).sort((a, b) => b.length - a.length)[0];
    return remote.slice(server ? server.length + 1 : remote.indexOf("/") + 1);
  };
  const here = head ? `「${head.name}」` : "今いる場所";
  const logOf = (rev: string, limit = 100) => api.gitLog(root, { rev, file: "", query: "", by: "message", skip: 0, limit });
  const listOf = (l: { subject: string }[]) => `${l.slice(0, 8).map((c) => `・${c.subject}`).join("\n")}${l.length > 8 ? "\n・ほか" : ""}`;
  /** Something that moves the branch on: can be taken back as long as nothing clashed. */
  const moving = async (what: string, f: () => Promise<unknown>, done: string) => {
    const [from] = await logOf("HEAD", 1).catch(() => []);
    const err = await run(what, f);
    if (err) return err;
    if ((await api.gitRefs(root)).state) return "";
    toast(done, from && { label: "元に戻す", run: () => void act("戻しています", { do: "reset", id: from.id, mode: "keep" }, "元に戻しました") });
    return "";
  };
  const rebase = (onto: string, label: string) =>
    void logOf(`${onto}..HEAD`).then(
      (mine) =>
        ask({
          title: `${here}を「${label}」の上に載せ替えますか？`,
          message: mine.length ? `次の ${mine.length === 100 ? "100 件以上" : `${mine.length} 件`}のコミットを、「${label}」の続きとして作り直します（rebase）。\n${listOf(mine)}${git.upstream && mine.length > git.ahead ? "\n\nPush 済みのコミットも含まれています。載せ替えると、Push するには「強制 Push」が必要になります。" : ""}` : `${here}だけにあるコミットはないので、「${label}」まで進むだけです。`,
          confirmLabel: "載せ替える",
          onConfirm: () => void moving("載せ替えています", () => api.gitDo(root, { do: "rebase", onto }), `「${label}」の上に載せ替えました`),
        }),
      (e) => setErr(errText(e)),
    );
  const openFolder = async (c: { id: string; subject: string }, zip: boolean) => {
    const dest = zip ? await saveDialog({ defaultPath: `${nameOf(root.replace(/\\/g, "/"))}-${c.id.slice(0, 7)}.zip`, filters: [{ name: "zip", extensions: ["zip"] }] }) : "";
    focus();
    if (dest === null) return;
    let made = "";
    const err = await run(zip ? "書き出しています" : "取り出しています", async () => (made = await api.gitFolder(root, c.id, dest)));
    if (err) return;
    if (zip) return toast(`zip に書き出しました: ${made}`);
    close();
    useStore.getState().newTab(useStore.getState().activePane, made);
    toast("この時点のファイルの写しを、新しいタブで開きました（元のリポジトリは変わりません）");
  };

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
        void act("切り替えています", { do: "switchWith", name: action.do === "track" ? name : (local?.name ?? name), track: action.do === "track", message: `「${label}」への切り替え` }, `「${label}」に切り替え、変更を戻しました`),
    });
  };
  const newBranch = (at: string, label: string) =>
    ask({ title: "新しいブランチ", message: `${label}から作ります`, input: { value: "", placeholder: "feature/名前" }, checkbox: { label: "作ったら切り替える", checked: true }, confirmLabel: "作る", onConfirm: (name, go) => void (name.trim() && act("作っています", { do: "create", name: branchName(name), at, switch: go }, `「${branchName(name)}」を作りました`)) });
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
  /** Branches here whose branch on the server is gone (merged there and deleted, mostly): all at once. */
  const tidy = async (look = true) => {
    if (look && (await act("Fetch しています", { do: "fetch" }))) return;
    const all = await api.gitGone(root).catch((e) => (setErr(errText(e)), null));
    if (!all) return;
    if (!all.length) return toast("Remote で消えたブランチは、手元に残っていません");
    const [done, open] = [all.filter((g) => !g.left), all.filter((g) => g.left)];
    const names = (l: typeof all) => l.slice(0, 10).map((g) => `・${g.name}${g.left ? `（${g.left} 件: ${g.subject}）` : ""}`).join("\n") + (l.length > 10 ? `\n・ほか ${l.length - 10} 本` : "");
    const parts = [
      done.length ? `マージ済み ${done.length} 本:\n${names(done)}` : "",
      open.length ? `メインのブランチに見当たらないコミットがある ${open.length} 本:\n${names(open)}` : "",
    ].filter(Boolean);
    ask({
      title: "Remote で消えたブランチを、手元からも削除しますか？",
      message: parts.join("\n\n"),
      ...(done.length && open.length ? { checkbox: { label: `見当たらないコミットがある ${open.length} 本も削除する`, checked: false } } : {}),
      confirmLabel: done.length ? "削除" : "それでも削除",
      danger: true,
      onConfirm: (_, too) => {
        const go = done.length && !too ? done : all;
        void run("削除しています", () => api.gitDo(root, { do: "tidy", branches: go.map((g) => [g.name, g.id]) })).then((e) => {
          if (e) return;
          const back = async () => {
            for (const g of go) await api.gitDo(root, { do: "create", name: g.name, at: g.id, switch: false });
          };
          toast(`ブランチを ${go.length} 本削除しました`, { label: "元に戻す", run: () => void run("戻しています", back) });
        });
      },
    });
  };
  /** After asking the server: says so when some could be tidied up. */
  const told = async (done: string) => {
    const n = (await api.gitGone(root).catch(() => [])).length;
    if (n) toast(`${done}Remote で消えたブランチが、手元に ${n} 本残っています`, { label: "片付ける…", run: () => void tidy(false) });
    else if (done) toast(done);
  };
  const check = () => void act("Fetch しています", { do: "fetch" }).then((e) => void (e || told("")));
  const merge = (name: string) => void moving("マージしています", () => api.gitDo(root, { do: "merge", name }), `「${name}」を${here}にマージしました`);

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
        (git.upstream ? "\nRemote に Push 済みのコミットを外すと、そのままでは Push できなくなります。" : ""),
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
    { label: `${here}を、この上に載せ替える（rebase）…`, disabled: b.current || !!refs.state, run: () => rebase(b.name, b.name) },
    { label: `${here}と比べる`, disabled: b.current, run: () => visit({ kind: "compare", from: ["HEAD", head?.name ?? "今いる場所"], to: [b.name, b.name] }) },
    { label: "ここから新しいブランチ…", run: () => newBranch(b.name, `「${b.name}」`) },
    null,
    { label: "別のフォルダで開く（worktree）…", disabled: b.current || !!extras?.worktrees.some((w) => w.branch === b.name), run: () => x.addWorktree(b.name) },
    { label: `${web?.name ?? "サイト"} でこのブランチを開く`, disabled: !web?.branch || !b.upstream, run: () => x.openWeb(web!.branch!(localOf(b.upstream))) },
    { label: "このブランチのプルリクエストを作る（ブラウザで）", disabled: !web?.propose || !b.upstream, run: () => x.openWeb(web!.propose!(localOf(b.upstream))) },
    { label: "このブランチを Remote に Push", disabled: !refs.servers.length, run: () => pushBranch(b) },
    { label: `相手のブランチを決める…${b.upstream ? `（今は ${b.upstream}）` : ""}`, disabled: !refs.remotes.length, run: () => openMenu(box.current?.querySelector(".git-refs"), [...refs.remotes.map((r) => ({ label: r.name, disabled: r.name === b.upstream, run: () => void act("決めています", { do: "upstream", branch: b.name, to: r.name }, `「${b.name}」の相手を「${r.name}」にしました`) })), null, { label: "相手をなくす", disabled: !b.upstream, run: () => void act("外しています", { do: "upstream", branch: b.name, to: "" }) }]) },
    { label: "名前を変更…", run: () => ask({ title: "ブランチの名前を変更", input: { value: b.name }, confirmLabel: "変更", onConfirm: (to) => void (to.trim() && to.trim() !== b.name && act("変更しています", { do: "rename", from: b.name, to: branchName(to) })) }) },
    { label: "削除", danger: true, disabled: b.current, run: () => void remove(b) },
  ];
  const remoteMenu = (r: GitNamed) => [
    { label: "切り替える（手元にブランチを作る）", run: () => void switchTo(r.name, true) },
    { label: `${head ? `「${head.name}」` : "今いる場所"}にマージする`, run: () => merge(r.name) },
    { label: `${here}を、この上に載せ替える（rebase）…`, disabled: !!refs.state, run: () => rebase(r.name, r.name) },
    { label: `${here}と比べる`, run: () => visit({ kind: "compare", from: ["HEAD", head?.name ?? "今いる場所"], to: [r.name, r.name] }) },
    { label: "ここから新しいブランチ…", run: () => newBranch(r.name, `「${r.name}」`) },
    null,
    { label: "Remote から削除…", danger: true, run: () => deleteRemote(r) },
  ];
  const pushBranch = (b: GitBranch) => {
    const send = (to: string) => void act("Push しています", { do: "pushBranch", name: b.name, to }, `「${b.name}」を ${to} に Push しました`);
    if (refs.servers.length === 1) return send(refs.servers[0].name);
    openMenu(box.current?.querySelector(".git-refs"), refs.servers.map((s) => ({ label: `${s.name} に Push`, run: () => send(s.name) })));
  };
  const deleteRemote = (r: GitNamed) =>
    ask({
      title: `Remote の「${r.name}」を削除しますか？`,
      message: "Remote からブランチがなくなり、ほかの人からも見えなくなります。手元のブランチは残ります。",
      confirmLabel: "Remote から削除",
      danger: true,
      onConfirm: () => void act("削除しています", { do: "deleteRemote", name: r.name }, `Remote の「${r.name}」を削除しました`),
    });
  const serverMenu = (s: GitServer) => [
    { label: "URL を変更…", run: () => ask({ title: `「${s.name}」の URL`, input: { value: s.url }, confirmLabel: "変更", onConfirm: (url) => void (url.trim() && act("変更しています", { do: "remoteUrl", name: s.name, url }, "URL を変更しました")) }) },
    { label: "名前を変更…", run: () => ask({ title: "Remote の名前を変更", input: { value: s.name }, confirmLabel: "変更", onConfirm: (to) => void (to.trim() && to.trim() !== s.name && act("変更しています", { do: "remoteRename", from: s.name, to: to.trim() })) }) },
    { label: "URL をコピー", run: () => void navigator.clipboard.writeText(s.url).then(() => toast("URL をコピーしました")) },
    null,
    { label: "登録を外す…", danger: true, run: () => ask({ title: `「${s.name}」の登録を外しますか？`, message: `${s.url}\n\n手元の登録だけを外します。Remote の中身は変わりません。`, confirmLabel: "外す", danger: true, onConfirm: () => void act("外しています", { do: "remoteRemove", name: s.name }, `「${s.name}」の登録を外しました`) }) },
  ];
  const addServer = () =>
    ask({
      title: "Remote を追加",
      message: refs.servers.length ? "名前と URL を、空白で区切って入力してください" : "GitHub などのリポジトリの URL を入力してください",
      input: { value: refs.servers.length ? "upstream " : "", placeholder: refs.servers.length ? "upstream https://…" : "https://github.com/…/….git" },
      confirmLabel: "追加",
      onConfirm: (text) => {
        const [url, name = refs.servers.length ? "" : "origin"] = text.trim().split(/\s+/).reverse();
        if (!url || !name) return setErr("「upstream https://…」のように、名前と URL を入力してください");
        void act("追加しています", { do: "remoteAdd", name, url }).then((e) => e || act("Fetch しています", { do: "fetch" }, `「${name}」を追加しました`));
      },
    });
  const tagMenu = (t: GitNamed) => [
    { label: "ここから新しいブランチ…", run: () => newBranch(`refs/tags/${t.name}`, `「${t.name}」`) },
    { label: "Remote に Push", run: () => void act("Push しています", { do: "pushTag", name: t.name }, `タグ「${t.name}」を Push しました`) },
    null,
    { label: `${here}と比べる`, run: () => visit({ kind: "compare", from: [`refs/tags/${t.name}`, t.name], to: ["HEAD", head?.name ?? "今いる場所"] }) },
    { label: "Remote から削除…", danger: true, disabled: !refs.servers.length, run: () => ask({ title: `Remote のタグ「${t.name}」を削除しますか？`, message: "ほかの人からも見えなくなります。手元のタグは残ります。", confirmLabel: "Remote から削除", danger: true, onConfirm: () => void act("削除しています", { do: "deleteRemoteTag", name: t.name }, `Remote のタグ「${t.name}」を削除しました`) }) },
    { label: "手元から削除", danger: true, run: () => void run("削除しています", () => api.gitDo(root, { do: "deleteTag", name: t.name })).then((e) => !e && toast(`タグ「${t.name}」を削除しました`, { label: "元に戻す", run: () => void act("戻しています", { do: "tag", name: t.name, at: t.object }) })) },
  ];
  const stashMenu = (s: GitStash) => [
    { label: "適用（スタッシュは残す）", run: () => unstash(s, false) },
    { label: "適用して、スタッシュから消す", run: () => unstash(s, true) },
    { label: "パッチを作る…", run: () => ctx.makePatch(stashName(s), { id: s.id, stash: true }) },
    null,
    { label: "捨てる…", danger: true, run: () => drop(s) },
  ];

  const pull = (how: "rebase" | "merge") => void moving("Pull しています", () => api.gitDo(root, { do: "pull", how }), how === "rebase" ? "Pull して、手元のコミットをその上に載せました" : "Pull して、マージしました");
  const pulls = [
    { label: "Pull して、手元のコミットをその上に載せる（rebase）", disabled: !git.upstream || !!refs.state, run: () => pull("rebase") },
    { label: "Pull して、マージする（merge）", disabled: !git.upstream || !!refs.state, run: () => pull("merge") },
  ];
  const force = async () => {
    const far = refs.remotes.find((r) => r.name === head?.upstream);
    if (!head || !far) return setErr("このブランチは、まだ Remote にありません");
    const lost = await logOf(`HEAD..${far.id}`).catch(() => []);
    ask({
      title: `Remote の「${far.name}」を、手元の状態で置き換えますか？`,
      message: `${lost.length ? `Remote から消えるコミットは ${lost.length === 100 ? "100 件以上" : `${lost.length} 件`}です。\n${listOf(lost)}` : "Remote から消えるコミットはありません。"}\n\n最後に Fetch した後でほかの人が Push していた場合は、置き換えずに止まります。${/^(main|master|develop)$/.test(head.name) ? `\n\n「${head.name}」は共有されることの多いブランチです。` : ""}`,
      confirmLabel: "置き換える",
      danger: true,
      onConfirm: () => void act("Push しています", { do: "forcePush", seen: far.id }, "Remote を手元の状態で置き換えました").then((e) => /stale info/.test(e) && setErr("最後に Fetch した後で、Remote のブランチが変わっています。「Fetch」（f）をしてから、もう一度行ってください。\n" + e)),
    });
  };
  const sync = (push: boolean) =>
    void run(push ? "Push しています" : "Pull しています", () => api.gitSync(root, push, git.upstream)).then((e) => {
      if (!e) push ? toast("Push しました") : void told("Pull しました。");
      else if (push && /rejected/.test(e)) setErr("Remote に、まだ取り込んでいないコミットがあります。先に「Pull」（⇧F）を行ってください。コミットの整理や載せ替えをした後なら、「…」の「強制 Push」で置き換えられます。\n" + e);
      else if (!push && /fast-forward|divergent/i.test(e)) {
        setErr("手元と Remote の両方に新しいコミットがあります。Pull の方法を選んでください。");
        openMenu(box.current?.querySelector(".git-pull"), pulls);
      }
    });

  /** Clashes that git itself knows no way on from: they are settled, and that is it. */
  const loose = refs.state === "unstash" || refs.state === "patch";
  const goOn = async (how: "continue" | "skip" = "continue") => {
    const { state } = refs;
    const err = await act("続けています", { do: how, state });
    if (/No changes - did you forget/.test(err)) return setErr("このパッチの変更が、1 つも残っていません。不要なら「飛ばす」を、必要ならファイルを直してステージしてから「続ける」を押してください。");
    if (!err && !(await api.gitRefs(root)).state) toast(`${DOING[state]}が終わりました`);
  };
  const skip = () => ask({ title: "この 1 つを飛ばしますか？", message: `いま止まっている${refs.state === "am" ? "パッチ" : "コミット"}の変更は取り込まれません。`, confirmLabel: "飛ばす", danger: true, onConfirm: () => void goOn("skip") });
  const canSkip = !!refs.state && refs.state !== "merge" && !loose;
  const giveUp = () => ask({ title: `${DOING[refs.state]}をやめますか？`, message: `${refs.state === "unstash" ? "元のブランチに戻り、退避した変更も元どおりにします。" : "始める前の状態に戻ります。"}ここまでに解決した競合は失われます。`, confirmLabel: "やめて元に戻す", danger: true, onConfirm: () => void act("元に戻しています", { do: "abort", state: refs.state }) });
  const more = [
    ...x.menu,
    null,
    ...pulls,
    { label: "強制 Push（Remote を置き換える）…", disabled: !head?.upstream, run: () => void force() },
    { label: "タグをすべて Push", disabled: !refs.tags.length || !refs.servers.length, run: () => void act("Push しています", { do: "pushTags" }, "タグを Push しました") },
    { label: "Remote で消えたブランチを片付ける（prune）…（⇧D）", disabled: !refs.servers.length, run: () => void tidy() },
    { label: "Remote を追加…", run: addServer },
    null,
    { label: "パッチを適用…", run: () => void applyPatch() },
    { label: "すべての変更を退避…", disabled: !git.files.length || !!refs.state, run: () => stash() },
    { label: "新しいブランチ…", run: () => newBranch("HEAD", "今いる場所") },
    null,
    { label: `${often ? "✓ " : ""}10 分ごとに Fetch する（この画面を開いている間）`, run: () => (localStorage.setItem(OFTEN, often ? "0" : "1"), setOften(!often)) },
    { label: "リポジトリの一覧（⇧R）", run: () => useStore.getState().set({ gitView: null, gitRepos: true }) },
    { label: "読み直す", run: () => void run("読み直しています") },
    { label: "キーの一覧（?）", run: () => setHelp(true) },
  ];
  const [sift, setSift] = useState("");
  const siftBox = useRef<HTMLInputElement>(null);
  const fits = (n: string) => !sift.trim() || n.toLowerCase().includes(sift.trim().toLowerCase());
  const menus = useRef(new Map<string, (el: Element) => void>());
  const menuItems = useRef(new Map<string, Parameters<typeof openMenu>[1]>());
  const [help, setHelp] = useState(false);

  /** The keys while the list on the left has them: j k move, Enter shows, m its menu, l or Esc back. */
  const sideKey = (e: React.KeyboardEvent) => {
    if (e.target === siftBox.current) {
      if (e.key === "Escape") setSift("");
      if (e.key === "Escape") return focus(), true;
      if (e.key !== "Enter" && e.key !== "ArrowDown") return false;
      return box.current!.querySelector<HTMLElement>(".git-refs .git-item.found")?.focus(), true;
    }
    const here = (e.target as HTMLElement).closest<HTMLElement>(".git-refs button");
    if (!here) return false;
    if (e.key === "/") return siftBox.current?.focus(), true;
    const all = [...box.current!.querySelectorAll<HTMLElement>(".git-refs button")];
    const to = { j: 1, ArrowDown: 1, k: -1, ArrowUp: -1 }[e.key];
    if (to) all[Math.max(0, Math.min(all.indexOf(here) + to, all.length - 1))].focus();
    else if (e.key === "g" || e.key === "Home") all[0].focus();
    else if (e.key === "G" || e.key === "End") all.at(-1)!.focus();
    else if (e.key === "m") (menus.current.get(here.dataset.key ?? "") ?? (() => {}))(here);
    else if (e.key === "d") {
      const b = refs.branches.find((x) => x.name === here.dataset.key);
      if (b?.current) toast("今いるブランチは削除できません。先に別のブランチへ切り替えてください");
      else if (b) {
        // (On to the next one: this one is about to go.)
        (all[all.indexOf(here) + 1] ?? all[all.indexOf(here) - 1])?.focus();
        void remove(b);
      } else {
        // Tags, stashes, worktrees…: what their menu has for it, but never what others would lose too.
        const all = menuItems.current.get(here.dataset.key ?? "")?.filter((i) => i?.danger) ?? [];
        const gone = all.find((i) => !i!.label.startsWith("Remote"));
        if (gone && !gone.disabled) gone.run();
        else if (all.length) toast(gone ? "いま開いているもの・元のフォルダは片付けられません" : "Remote からの削除は、m のメニューから行えます");
      }
    }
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
    if (!typing && (e.metaKey || e.ctrlKey || e.altKey) && e.key !== "Enter") return;
    // (Enter and Space on a button press that button.)
    // (Other repositories in the list on the left open with a double click: Enter does the same.)
    const place = e.key === "Enter" && (e.target as HTMLElement).closest('[data-key^="tree:"], [data-key^="sub:"]');
    if (place) return e.preventDefault(), void place.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    if (!typing && (e.key === "Enter" || e.key === " ") && (e.target as HTMLElement).closest("button, input")) return;
    if (sideKey(e)) return e.preventDefault();
    if (keys.current?.(e)) return e.preventDefault();
    if (typing) return;
    const side = box.current?.querySelector(".git-refs");
    if (e.key === "Escape" || e.key === "Backspace") {
      const last = back.current.pop();
      if (last) putView(last);
      else if (e.key === "Escape") close();
    }
    else if (e.key === "?") setHelp(true);
    else if (e.key === "h" || e.key === "ArrowLeft") (side?.querySelector<HTMLElement>(".git-item.on") ?? side?.querySelector<HTMLElement>("button"))?.focus();
    else if (e.key === ".") openMenu(box.current?.querySelector(".git-more"), more);
    else if (e.key === "C" && refs.state && !conflicts && !loose) void goOn();
    else if (e.key === ">" && canSkip) skip();
    else if (e.key === "X" && refs.state) giveUp();
    else if (e.key === "1") setView({ kind: "changes" });
    else if (e.key === "2") setView({ kind: "log", rev: "", file: "" });
    else if (e.key === "r") void run("読み直しています");
    else if (e.key === "T") terminal();
    else if (e.key === "R") useStore.getState().set({ gitView: null, gitRepos: true });
    else if (e.key === "P") sync(true);
    else if (e.key === "F") sync(false);
    else if (e.key === "f") check();
    else if (e.key === "D") void tidy();
    else if (e.key === "z") pressToast();
    else if (e.key === "b") openMenu(side, [...refs.branches.map((b) => ({ label: b.name, disabled: b.current, run: () => void switchTo(b.name, false) })), null, { label: "新しいブランチ…", run: () => newBranch("HEAD", "今いる場所") }]);
    else if (e.key === "S") git.files.length && !refs.state && stash();
    else if (e.key === "u" && refs.stashes.length) openMenu(side, refs.stashes.map((s) => ({ label: `適用して消す: ${stashName(s)}`, run: () => unstash(s, true) })));
    else return;
    e.preventDefault();
  };

  const item = (key: string, label: React.ReactNode, on: boolean, click: () => void, extra: { title?: string; menu?: Parameters<typeof openMenu>[1]; open?: () => void; bold?: boolean } = {}) => {
    menus.current.set(key, (el) => extra.menu && openMenu(el, extra.menu));
    menuItems.current.set(key, extra.menu ?? []);
    return (
    <button key={key} data-key={key} tabIndex={-1} className={`git-item${sift && key !== "changes" && key !== "log" ? " found" : ""}${on ? " on" : ""}${extra.bold ? " now" : ""}`} title={extra.title} onClick={() => { click(); focus(); }} onDoubleClick={extra.open} onContextMenu={(e) => { e.preventDefault(); if (extra.menu) openMenu(e, extra.menu); }}>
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
          {git.ahead > 0 && <span className="git-ab" title="まだ Push していないコミット">↑{git.ahead}</span>}
          {git.behind > 0 && <span className="git-ab" title="まだ Pull していないコミット（前回の Fetch の時点）">↓{git.behind}</span>}
          <span className="git-root">{busy ? <><span className="spin" /> {busy}…</> : git.root}</span>
          <button className="btn small" disabled={!!busy} title="Remote に新しいコミットがあるか確かめます。手元のファイルは変わりません（fetch）" onClick={check}>Fetch <kbd>f</kbd></button>
          <button className="btn small git-pull" disabled={!!busy || !git.upstream} title={git.upstream ? "Remote の新しいコミットを取り込みます（pull）" : "このブランチはまだ Remote にありません"} onClick={() => sync(false)}>Pull <kbd>⇧F</kbd></button>
          <button className="btn small" disabled={!!busy || (git.upstream && !git.ahead)} title={git.upstream ? "コミットを Remote へ送ります（push）" : "このブランチを Remote に作って送ります（push）"} onClick={() => sync(true)}>Push <kbd>⇧P</kbd></button>
          <button className={`btn small${term ? " on" : ""}`} title="このリポジトリでターミナルを開きます。コマンドのあと、この画面も新しくなります" onClick={terminal}>ターミナル <kbd>⇧T</kbd></button>
          <button className="btn small git-more" title="ほかの操作" onClick={(e) => openMenu(e.currentTarget, more)}>… <kbd>.</kbd></button>
          <button className="btn small ghost" title="閉じる（Esc）" onClick={close}>×</button>
        </div>
        {refs.state && (
          <div className="git-state">
            <span>{DOING[refs.state]}の途中です。{conflicts ? `解決していない競合が ${conflicts} 件あります` : "解決していない競合はありません"}</span>
            <button className="btn small" disabled={!!busy} onClick={giveUp}>やめる… <kbd>⇧X</kbd></button>
            {canSkip && <button className="btn small" disabled={!!busy} onClick={skip}>飛ばす… <kbd>&gt;</kbd></button>}
            {!loose && <button className="btn small primary" disabled={!!busy || conflicts > 0} onClick={() => void goOn()}>続ける <kbd>⇧C</kbd></button>}
          </div>
        )}
        {err && <pre className="git-err">{err}</pre>}
        {help && <Keys close={() => { setHelp(false); box.current?.focus(); }} />}
        <div className="git-main">
          <div className="git-refs">
            {item("changes", <><span className="git-item-name">変更 {git.files.length || ""}</span><kbd>1</kbd></>, view.kind === "changes", () => setView({ kind: "changes" }))}
            {item("log", <><span className="git-item-name">履歴</span><kbd>2</kbd></>, at === "", () => log(""))}
            <input ref={siftBox} tabIndex={-1} className="text-input small sans git-sift" value={sift} placeholder="← で移動、/ で絞り込み" spellCheck={false} onChange={(e) => setSift(e.target.value)} />
            <Section title="ブランチ" hint="b" count={refs.branches.length} add={() => newBranch("HEAD", "今いる場所")}>
              {refs.branches.filter((b) => fits(b.name)).map((b) => item(b.name, <><span className="git-item-name">{b.name}</span><Track track={b.track} /></>, at === `refs/heads/${b.name}`, () => log(`refs/heads/${b.name}`), { title: `${b.name}${b.current ? "（今のブランチ）" : "\nダブルクリックで切り替え"}`, menu: branchMenu(b), open: () => !b.current && void switchTo(b.name, false), bold: b.current }))}
            </Section>
            <Section title="スタッシュ" hint="u" count={refs.stashes.length}>
              {refs.stashes.filter((s) => fits(stashName(s))).map((s) => item(s.id, <span className="git-item-name">{stashName(s)}</span>, kept === s, () => setView({ kind: "stash", id: s.id }), { title: `${formatDate(s.at)}\n${s.message}`, menu: stashMenu(s) }))}
            </Section>
            <Section title="Remote" count={refs.remotes.length} shut={refs.remotes.length > 12 && !sift} add={addServer} addTitle="Remote を追加">
              {refs.servers.filter((s) => fits(s.name)).map((s) => item(`server:${s.name}`, <span className="git-item-name">{s.name}<span className="git-url">{s.url}</span></span>, false, () => {}, { title: s.url, menu: serverMenu(s) }))}
              {refs.remotes.filter((r) => fits(r.name)).map((r) => item(r.name, <span className="git-item-name">{r.name}</span>, at === `refs/remotes/${r.name}`, () => log(`refs/remotes/${r.name}`), { title: `${r.name}\nダブルクリックで切り替え`, menu: remoteMenu(r), open: () => void switchTo(r.name, true) }))}
            </Section>
            <Section title="タグ" count={refs.tags.length} shut={refs.tags.length > 5 && !sift}>
              {refs.tags.filter((t) => fits(t.name)).map((t) => item(t.name, <span className="git-item-name">{t.name}</span>, at === `refs/tags/${t.name}`, () => log(`refs/tags/${t.name}`), { title: t.name, menu: tagMenu(t) }))}
            </Section>
            {!!extras?.submodules.length && (
              <Section title="サブモジュール" count={extras.submodules.length} add={x.addSubmodule} addTitle="サブモジュールを追加">
                {extras.submodules.filter((m) => fits(m.path)).map((m) => item(`sub:${m.path}`, <><span className="git-item-name">{m.path}</span>{m.state && <span className="git-ab">{SUB[m.state]}</span>}</>, false, () => {}, { title: `${m.path}\n${m.url}\nダブルクリックでその Git を開く`, menu: x.submoduleMenu(m), open: () => m.state !== "new" && x.openRepo(nativePath(root, m.path)) }))}
              </Section>
            )}
            {(extras?.worktrees.length ?? 0) > 1 && (
              <Section title="Worktree" count={extras!.worktrees.length} add={x.newWorktree} addTitle="Worktree を追加">
                {extras!.worktrees.map((w) => item(`tree:${w.path}`, <><span className="git-item-name">{nameOf(w.path.replace(/\\/g, "/"))}</span><span className="git-dir">{w.branch}</span></>, false, () => {}, { title: `${w.path}\nダブルクリックでその Git を開く`, menu: x.worktreeMenu(w), open: () => !w.here && x.openRepo(w.path), bold: w.here }))}
              </Section>
            )}
          </div>
          <div className="git-view">
            {view.kind === "changes" ? (
              <Changes push={() => sync(true)} ctx={ctx} message={message} setMessage={setMessage} close={close} stash={stash} />
            ) : view.kind === "log" ? (
              <GitLog ctx={ctx} rev={view.rev} file={view.file} onAll={() => log("")} newBranch={newBranch} resetTo={(id, label, hard) => void resetTo(id, label, hard).catch((e) => setErr(errText(e)))} switchTo={(n, r) => void switchTo(n, r)} compare={(from, to) => visit({ kind: "compare", from, to })} rewrite={(c) => visit({ kind: "rewrite", base: c.parents[0] ?? "", from: c.id })} rebase={rebase} openFolder={(c, zip) => void openFolder(c, zip)} last={lastCommit} />
            ) : view.kind === "blame" ? (
              <Blame key={view.at + view.path} ctx={ctx} at={view.at} path={view.path} onCommit={(w) => visit({ kind: "commit", commit: { id: w.id, at: w.at, author: w.author, path: w.path } })} onBefore={(at, path) => visit({ kind: "blame", at, path })} />
            ) : view.kind === "commit" ? (
              <CommitDetail ctx={ctx} commit={view.commit} active onActive={() => {}} />
            ) : view.kind === "compare" ? (
              <>
                <div className="git-now"><b>{view.from[1]}</b><span>→</span><b>{view.to[1]}</b><span className="git-verdict"><kbd>Esc</kbd> 戻る</span></div>
                <CommitDetail ctx={ctx} commit={{ id: view.to[0], at: 0 }} from={view.from[0]} active onActive={() => {}} />
              </>
            ) : view.kind === "rewrite" ? (
              <Rewrite ctx={ctx} base={view.base} from={view.from} onDone={() => putView(back.current.pop() ?? { kind: "changes" })} onRun={(items) => void moving("整理しています", () => api.gitRewrite(root, view.base, items), "コミットを整理しました").then((e) => !e && setView({ kind: "log", rev: "", file: "" }))} />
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
  ["どこでも", [["1 / 2", "変更 / 履歴"], ["h ←", "左の一覧へ"], ["b", "ブランチを切り替える（checkout）・作る"], ["u", "スタッシュを適用（stash pop）"], ["⇧S", "すべて退避（stash）"], ["f", "Fetch：Remote の状態を調べる"], ["⇧F", "Pull：Remote の新しいコミットを取り込む"], ["⇧P", "Push"], ["⇧D", "Remote で消えたブランチを片付ける（prune）"], ["z", "下に出た通知のボタン（元に戻すなど）"], ["⇧T", "ターミナル"], [".", "ほかの操作（GitHub・Git Flow・サブモジュール・取り込み方・パッチなど）"], ["⇧C / ⇧X", "マージなどを続ける / やめる"], [">", "止まっている 1 つを飛ばす"], ["Backspace", "前の画面に戻る"], ["r", "読み直す"], ["⇧R", "リポジトリの一覧"], ["Esc", "閉じる"]]],
  ["左の一覧", [["j k", "移動"], ["Enter", "履歴や中身を見る"], ["o", "そのブランチに切り替える"], ["d", "削除（ブランチは手元だけ。スタッシュ・タグ・Worktree なども）"], ["m", "メニュー（マージ merge・載せ替え rebase・比べる・名前の変更・削除など）"], ["/", "絞り込み"], ["l →", "戻る"]]],
  ["変更", [["j k", "移動（⇧ で複数選択）"], ["Space", "ステージする / 外す"], ["a", "すべてステージ / 外す"], ["c", "メッセージを書く（⌘/Ctrl+Enter でコミット）"], ["⇧A", "直前のコミットを直す（amend）"], ["⇧O", "コミットの設定（フック・署名・すぐ Push）"], ["/", "ファイルを絞り込む"], ["s", "選んだものを退避（stash）"], ["x", "変更を取り消す（discard）"], ["[ / ]", "競合：今のブランチ側 / 取り込む側"], ["m", "メニュー（無視・行ごとの作者・パッチなど）"], ["Enter", "Folio の一覧で表示"]]],
  ["行を選ぶ（変更で l）", [["j k", "行を選ぶ（⇧ で広げる）"], ["n p", "次 / 前のまとまり"], ["Space", "選んだ行だけステージ / 外す"], ["x", "選んだ行の変更を取り消す"], ["[ ]", "競合：左 / 右を使う"], ["b / ⇧B", "競合：両方（左から / 右から）"], ["Esc", "ファイルへ戻る"]]],
  ["履歴", [["j k", "移動（⇧ で複数選択）"], ["g / ⇧G", "最初 / 最後"], ["l h", "ファイルへ / コミットへ"], ["/", "探す（Tab で探す対象）"], ["m", "メニュー（取り込む cherry-pick・整理 rebase・比べる・戻す reset・打ち消す revert など）"], ["t", "今のファイルと比べる"]]],
  ["行ごとの作者", [["n p", "次 / 前のコミットの行"], ["Enter", "その行を変えたコミット"], ["[", "変わる前の版"]]],
  ["コミットの整理", [["p s f e d", "そのまま・まとめる・捨てる・止まる・除く"], ["⇧J ⇧K", "並べ替え"], ["Enter", "メッセージを直す"], ["⌘/Ctrl+Enter", "実行"]]],
  ["差分", [["n / p", "次 / 前の違い"], ["o", "違うところだけ"], ["w", "空白の違いを無視"]]],
];
/** "?": the keys of this screen. Type to narrow them down, as in the list of shortcuts. */
function Keys({ close }: { close: () => void }) {
  const [q, setQ] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const fold = (t: string) => t.normalize("NFKC").toLowerCase();
  const words = fold(q).replace(/shift[\s+]*/g, "⇧").split(/\s+/).filter(Boolean);
  // ("shift s" finds ⇧S, and the name of a group shows all of it.)
  const fits = (group: string, k: string, what: string) => {
    const all = fold(`${group} ${k} ${what}`);
    return words.every((w) => all.includes(w));
  };
  const shown = KEYS.map(([title, l]) => [title, l.filter(([k, what]) => fits(title, k, what))] as const).filter(([, l]) => l.length);
  const scroll: Record<string, number> = { ArrowDown: 60, ArrowUp: -60, PageDown: 400, PageUp: -400 };
  return (
    <div
      className="git-keys"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (composing(e)) return;
        if (e.key === "Escape" || (e.key === "?" && !q)) e.preventDefault(), close();
        else if (scroll[e.key]) e.preventDefault(), list.current?.scrollBy({ top: scroll[e.key] });
      }}
    >
      <div className="git-keys-head">
        <span className="keysheet-title">Git の画面のキー</span>
        <input autoFocus className="text-input keysheet-search" placeholder="絞り込み（操作名やキー）" value={q} spellCheck={false} onChange={(e) => setQ(e.target.value)} />
        <button className="btn small ghost" onClick={close}>閉じる <kbd>Esc</kbd></button>
      </div>
      <div ref={list} className="git-keys-list">
        <div className="git-keys-cols">
          {shown.map(([title, l]) => (
            <section key={title}>
              <h4>{title}</h4>
              {l.map(([k, what]) => <div key={k}><kbd>{k}</kbd><span>{what}</span></div>)}
            </section>
          ))}
        </div>
        {!shown.length && <div className="palette-empty">「{q}」に合うキーはありません</div>}
      </div>
    </div>
  );
}

function Section({ title, hint, count, shut = false, add, addTitle = "新しいブランチ", children }: { title: string; hint?: string; count: number; shut?: boolean; add?: () => void; addTitle?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const on = open ?? !shut;
  if (!count && !add) return null;
  return (
    <>
      <div className="git-section">
        <button tabIndex={-1} onClick={() => setOpen(!on)}>{on ? "▾" : "▸"} {title} {!on && count}</button>
        {hint && <kbd>{hint}</kbd>}
        {add && <button tabIndex={-1} className="git-add" title={addTitle} onClick={add}>＋</button>}
      </div>
      {on && children}
    </>
  );
}

function Track({ track }: { track: string }) {
  if (!track) return null;
  if (track === "gone") return <span className="git-dir" title="Remote のブランチはもうありません。⇧D でまとめて片付けられます">なし</span>;
  const n = (w: string) => track.match(new RegExp(`${w} (\\d+)`))?.[1];
  return <span className="git-ab">{n("ahead") && `↑${n("ahead")}`}{n("behind") && `↓${n("behind")}`}</span>;
}
