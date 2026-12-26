/** Around the repository: submodules, subtrees, more working folders, big files, Git Flow, who commits. */
import { useCallback, useEffect, useState } from "react";
import { api, errText, type GitExtras, type GitMore } from "../api";
import { hostOf } from "../gitHost";
import { dirOf } from "../actions";
import { join } from "../platform";
import { useStore } from "../store";
import type { MenuItemDef } from "../types";
import { ask, branchName, nameOf, nativePath, openMenu, toast, type GitCtx } from "./GitParts";

type Items = (MenuItemDef | null)[];
const KIND: Record<string, string> = { feature: "機能（feature）", release: "リリース（release）", hotfix: "緊急の修正（hotfix）" };
export const SUB: Record<string, string> = { new: "未取得", moved: "ずれあり", clash: "競合", "": "" };

export function useExtras(ctx: Pick<GitCtx, "git" | "refs" | "run" | "setErr">, close: () => void, menuAt: () => Element | null | undefined) {
  const { git, refs, run, setErr } = ctx;
  const { root } = git;
  const [extras, setExtras] = useState<GitExtras | null>(null);
  const read = useCallback(() => api.gitExtras(root).then((x) => setExtras((old) => (JSON.stringify(old) === JSON.stringify(x) ? old : x)), () => {}), [root]);
  useEffect(() => void read(), [read, git, refs]);

  const more = async (what: string, action: GitMore, done?: string) => {
    const err = await run(what, async () => {
      await api.gitMore(root, action);
      await read();
    });
    if (!err && done) toast(done);
    return err;
  };
  const show = (items: Items) => openMenu(menuAt(), items);
  const openTab = (path: string) => {
    close();
    useStore.getState().newTab(useStore.getState().activePane, path);
  };
  const openRepo = (path: string) => void api.gitChanges(path).then((g) => useStore.getState().set({ gitView: g }), (e) => setErr(errText(e)));
  const head = refs.branches.find((b) => b.current);
  const web = hostOf((refs.servers.find((s) => head?.upstream.startsWith(`${s.name}/`)) ?? refs.servers.find((s) => s.name === "origin") ?? refs.servers[0])?.url ?? "");
  const openWeb = (url: string) => void api.openPath(url).catch((e) => setErr(errText(e)));

  /* submodules, subtrees */
  const addSubmodule = () =>
    ask({ title: "サブモジュールを追加", message: "URL と、入れるフォルダを空白で区切って入力してください（フォルダは省けます）", input: { value: "", placeholder: "https://github.com/…/….git libs/名前" }, confirmLabel: "追加", onConfirm: (text) => {
      const [url, ...rest] = text.trim().split(/\s+/);
      const path = rest.join(" ") || (url ?? "").replace(/\/+$/, "").replace(/\.git$/, "").split(/[\\/:]/).pop()!;
      if (url) void more("サブモジュールを追加しています", { do: "submoduleAdd", url, path }, `「${path}」を追加しました。コミットすると確定します`);
    } });
  const update = (path: string, latest: boolean) => void more("サブモジュールを取り込んでいます", { do: "submoduleUpdate", path, latest }, latest ? "Remote の最新にしました。コミットすると確定します" : "記録されているコミットに合わせました");
  const dropSubmodule = (path: string) =>
    ask({ title: `サブモジュール「${path}」を外しますか？`, message: "フォルダとその登録を外します。コミットすると確定します。", confirmLabel: "外す", danger: true, onConfirm: () =>
      void more("外しています", { do: "submoduleRemove", path, force: false }, `「${path}」を外しました。コミットすると確定します`).then((e) => {
        if (!/local modifications|use '-f'|contains modified|has changes staged/i.test(e)) return;
        setErr("");
        ask({ title: "コミットしていない変更ごと外しますか？", message: `「${path}」の中に、コミットしていない変更があります。外すと失われます。`, confirmLabel: "変更を捨てて外す", danger: true, onConfirm: () => void more("外しています", { do: "submoduleRemove", path, force: true }, `「${path}」を外しました`) });
      }) });
  const submoduleMenu = (m: GitExtras["submodules"][number]): Items => [
    { label: "このサブモジュールの Git を開く", disabled: m.state === "new", run: () => openRepo(nativePath(root, m.path)) },
    { label: "フォルダを開く", run: () => openTab(nativePath(root, m.path)) },
    { label: m.state === "new" ? "取得する" : "記録されているコミットに合わせる", run: () => update(m.path, false) },
    { label: "Remote の最新にする", run: () => update(m.path, true) },
    null,
    { label: "外す…", danger: true, run: () => dropSubmodule(m.path) },
  ];
  const subtree = (how: "add" | "pull" | "push", path = "") => {
    const last = localStorage.getItem(`folio.subtree:${root}:${path}`) ?? "";
    ask({
      title: { add: "サブツリーを追加", pull: `「${path}」に、元のリポジトリの新しい変更を取り込む`, push: `「${path}」の変更を、元のリポジトリに送る` }[how],
      message: how === "add" ? "入れるフォルダ・URL・ブランチを、空白で区切って入力してください。中身はこのリポジトリのコミットとして入ります" : "元のリポジトリの URL とブランチを、空白で区切って入力してください",
      input: { value: last, placeholder: how === "add" ? "libs/名前 https://github.com/…/….git main" : "https://github.com/…/….git main" },
      confirmLabel: { add: "追加", pull: "取り込む", push: "送る" }[how],
      onConfirm: (text) => {
        const w = text.trim().split(/\s+/);
        const to = how === "add" ? w.shift() ?? "" : path;
        const [url, branch] = w;
        if (!to || !url || !branch) return setErr("フォルダ・URL・ブランチのうち、足りないものがあります");
        void more({ add: "サブツリーを追加しています", pull: "取り込んでいます", push: "送っています" }[how], { do: "subtree", how, path: to, url, branch }, { add: `「${to}」を追加しました`, pull: "取り込みました", push: "送りました" }[how]).then((e) => !e && localStorage.setItem(`folio.subtree:${root}:${to}`, `${url} ${branch}`));
      },
    });
  };
  const partsMenu = async () => {
    const trees = await api.gitSubtrees(root).catch(() => []);
    show([
      { label: "サブモジュールを追加…", run: addSubmodule },
      { label: "すべてのサブモジュールを、記録されているコミットに合わせる", disabled: !extras?.submodules.length, run: () => update("", false) },
      { label: "すべてのサブモジュールを、Remote の最新にする", disabled: !extras?.submodules.length, run: () => update("", true) },
      null,
      { label: "サブツリーを追加…", run: () => subtree("add") },
      ...trees.flatMap((t) => [{ label: `サブツリー「${t}」に取り込む…`, run: () => subtree("pull", t) }, { label: `サブツリー「${t}」の変更を送る…`, run: () => subtree("push", t) }]),
    ]);
  };

  /* more working folders */
  const addWorktree = (branch: string, create = false) =>
    ask({ title: `「${branch}」を別のフォルダで開く`, message: "今のファイルはそのままで、もう 1 つの Worktree を作ります", input: { value: join(dirOf(root), `${nameOf(root.replace(/\\/g, "/"))}-${branch.replace(/[\\/:*?"<>|]+/g, "-")}`) }, confirmLabel: "作る", onConfirm: (path) => {
      if (path.trim()) void more("Worktree を作っています", { do: "worktreeAdd", path: path.trim(), branch, create }).then((e) => !e && (openTab(path.trim()), toast("Worktree を作り、新しいタブで開きました")));
    } });
  const newWorktree = () => ask({ title: "新しいブランチを別のフォルダで始める", input: { value: "", placeholder: "feature/名前" }, confirmLabel: "次へ", onConfirm: (n) => void (n.trim() && setTimeout(() => addWorktree(branchName(n), !refs.branches.some((b) => b.name === branchName(n))), 0)) });
  const worktreeMenu = (w: GitExtras["worktrees"][number]): Items => [
    { label: "このフォルダの Git を開く", disabled: w.here, run: () => openRepo(w.path) },
    { label: "フォルダを開く", run: () => openTab(w.path) },
    null,
    { label: "Worktree を片付ける…", danger: true, disabled: w.main || w.here, run: () =>
      ask({ title: "Worktree を片付けますか？", message: `${w.path}\n\nフォルダを削除します。ブランチ「${w.branch}」とコミットは残ります。`, confirmLabel: "片付ける", danger: true, onConfirm: () =>
        void more("片付けています", { do: "worktreeRemove", path: w.path, force: false }, "Worktree を片付けました").then((e) => {
          if (!/modified or untracked/.test(e)) return;
          setErr("");
          ask({ title: "コミットしていない変更ごと削除しますか？", message: `${w.path}\n\nコミットしていない変更や新しいファイルがあります。削除すると元に戻せません。`, confirmLabel: "変更ごと削除", danger: true, onConfirm: () => void more("片付けています", { do: "worktreeRemove", path: w.path, force: true }, "Worktree を片付けました") });
        }) }) },
  ];

  /* Git Flow */
  const flow = extras?.flow;
  const flowNow = flow && head ? (["feature", "release", "hotfix"] as const).filter((k) => flow[k] && head.name.startsWith(flow[k])).map((k) => ({ kind: k, name: head.name.slice(flow[k].length) }))[0] : undefined;
  const initFlow = () => {
    const main = ["main", "master"].find((n) => refs.branches.some((b) => b.name === n)) ?? head?.name ?? "main";
    ask({ title: "Git Flow を使う", message: "公開用と開発用のブランチを、空白で区切って入力してください。開発用のブランチがなければ作ります。", input: { value: flow ? `${flow.main} ${flow.develop}` : `${main} develop`, hint: "機能は feature/、リリースは release/、緊急の修正は hotfix/ で始まるブランチになります" }, confirmLabel: "設定する", onConfirm: (t) => {
      const [m, d] = t.trim().split(/\s+/);
      if (m && d) void more("設定しています", { do: "flowInit", flow: { feature: "feature/", release: "release/", hotfix: "hotfix/", tag: "", ...flow, main: m, develop: d } }, "Git Flow を使えるようにしました");
    } });
  };
  const startFlow = (kind: string) => ask({ title: `${KIND[kind]}を始める`, message: `「${kind === "hotfix" ? flow!.main : flow!.develop}」から新しいブランチを作って切り替えます`, input: { value: "", placeholder: kind === "feature" ? "検索の追加" : "1.2.0" }, confirmLabel: "始める", onConfirm: (n) => void (n.trim() && more("始めています", { do: "flowStart", kind, name: branchName(n) }, `${KIND[kind]}「${branchName(n)}」を始めました`)) });
  const endFlow = (f: { kind: "feature" | "release" | "hotfix"; name: string }) =>
    ask({
      title: `${KIND[f.kind]}「${f.name}」を仕上げますか？`,
      message: f.kind === "feature" ? `「${flow!.develop}」にマージして、このブランチを削除します。` : `「${flow!.main}」と「${flow!.develop}」にマージし、タグ「${flow!.tag}${f.name}」を付けて、このブランチを削除します。Remote への Push はしません。`,
      confirmLabel: "仕上げる",
      onConfirm: () => void more("仕上げています", { do: "flowFinish", ...f }, `${KIND[f.kind]}「${f.name}」を仕上げました`).then((e) => /conflict/i.test(e) && setErr(`途中で競合しました。解決して「続ける」を押したあと、ブランチ「${flow![f.kind]}${f.name}」に切り替えて、もう一度「仕上げる」を行ってください。残りの手順から続けます。`)),
    });
  const flowMenu = (): Items =>
    flow
      ? [
          { label: flowNow ? `${KIND[flowNow.kind]}「${flowNow.name}」を仕上げる…` : "仕上げる（feature・release・hotfix のブランチで使えます）", disabled: !flowNow || !!refs.state, run: () => flowNow && endFlow(flowNow) },
          null,
          ...Object.keys(KIND).map((k) => ({ label: `${KIND[k]}を始める…`, disabled: !!refs.state, run: () => startFlow(k) })),
          null,
          { label: "ブランチの設定を変える…", run: initFlow },
        ]
      : [{ label: "Git Flow を使う…", run: initFlow }];

  /* big files */
  const lfsMenu = (): Items =>
    extras?.lfs
      ? [
          { label: "大きなファイルの種類を追加…", run: () => ask({ title: "LFS で扱うファイル", message: "これから加えるファイルのうち、この形の名前のものを LFS で扱います", input: { value: "", placeholder: "*.psd" }, confirmLabel: "追加", onConfirm: (p) => void (p.trim() && more("設定しています", { do: "lfsTrack", pattern: p.trim() }, `「${p.trim()}」を LFS で扱います。.gitattributes をコミットしてください`)) }) },
          { label: "ファイルの中身を Remote から取得", run: () => void more("取得しています", { do: "lfsPull" }, "取得しました") },
          ...(extras.lfsPatterns.length ? [null, ...extras.lfsPatterns.map((p) => ({ label: `「${p}」をやめる`, run: () => void more("設定しています", { do: "lfsUntrack", pattern: p }, `「${p}」を LFS の対象から外しました`) }))] : []),
        ]
      : [{ label: "Git LFS がインストールされていません（入手先を開く）", run: () => openWeb("https://git-lfs.com") }];

  const setUser = () =>
    ask({ title: "このリポジトリで使う名前とメールアドレス", message: `今は「${extras?.name || "未設定"} <${extras?.email || "未設定"}>」${extras?.own ? "（このリポジトリだけの設定）" : "（すべてのリポジトリ共通の設定）"}です。空にすると共通の設定に戻ります。`, input: { value: extras?.own ? `${extras.name} <${extras.email}>` : "", placeholder: "名前 <mail@example.com>" }, confirmLabel: "設定する", onConfirm: (t) => {
      const m = t.trim().match(/^(.+?)\s*<([^<>\s]+@[^<>\s]+)>$/);
      if (t.trim() && !m) return setErr("「名前 <mail@example.com>」の形で入力してください");
      void more("設定しています", { do: "user", name: m?.[1] ?? "", email: m?.[2] ?? "" }, m ? "このリポジトリだけの設定にしました" : "共通の設定に戻しました");
    } });
  const cleanUp = async () => {
    const l = await api.gitMerged(root).catch((): string[] => []);
    if (!l.length) return void toast("片付けるブランチはありません");
    const old = refs.branches.filter((b) => l.includes(b.name));
    ask({ title: `マージ済みのブランチ ${l.length} 件を削除しますか？`, message: `${l.slice(0, 12).map((n) => `・${n}`).join("\n")}${l.length > 12 ? `\n・ほか ${l.length - 12} 件` : ""}\n\nどれも、${head ? `「${head.name}」` : "今いる場所"}に入っています。Remote のブランチは残ります。`, confirmLabel: "削除する", danger: true, onConfirm: () =>
      void run("削除しています", async () => {
        for (const b of old) await api.gitDo(root, { do: "delete", name: b.name, force: true });
      }).then((e) => !e && toast(`${old.length} 件のブランチを削除しました`, { label: "元に戻す", run: () => void run("戻しています", async () => {
        for (const b of old) await api.gitDo(root, { do: "create", name: b.name, at: b.id, switch: false });
      }) })) });
  };

  const menu: Items = [
    { label: `${web?.name ?? "サイト"} で開く`, disabled: !web, run: () => web && openWeb(web.repo) },
    { label: "プルリクエストを作る（ブラウザで）", disabled: !web?.propose || !head, run: () => (head!.upstream ? openWeb(web!.propose!(head!.upstream.split("/").slice(1).join("/"))) : setErr("先に「Push」（⇧P）で、このブランチを Remote に送ってください")) },
    { label: "プルリクエストの一覧", disabled: !web?.proposals, run: () => openWeb(web!.proposals!) },
    null,
    { label: "Git Flow…", run: () => show(flowMenu()) },
    { label: "サブモジュール・サブツリー…", run: () => void partsMenu() },
    { label: "ブランチを別のフォルダで開く…（Worktree）", run: newWorktree },
    { label: "大きなファイル（LFS）…", run: () => show(lfsMenu()) },
    { label: "マージ済みのブランチをまとめて削除…", run: () => void cleanUp() },
    { label: "使う名前とメールアドレス…", run: setUser },
  ];
  return { extras, more, web, openWeb, menu, addSubmodule, submoduleMenu, addWorktree, newWorktree, worktreeMenu, openRepo };
}
