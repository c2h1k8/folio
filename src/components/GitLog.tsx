/** The history as a graph, and what is done with a commit. */
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errText, type GitCommit, type GitLogOpts } from "../api";
import { graph, lanesOf, type GraphRow } from "../gitGraph";
import { mod } from "../platform";
import { formatDate } from "../view";
import { CommitDetail } from "./GitCommit";
import { ask, nameOf, openMenu, toast, type GitCtx } from "./GitParts";

const PAGE = 300;
const ROW = 26;
const LANE = 13;
const COLORS = ["#6ea8fe", "#f2a65a", "#6fcf97", "#eb7fb0", "#b48cff", "#e2c04a", "#4fc9c4", "#f2777a"];
const BY: [GitLogOpts["by"], string][] = [["message", "メッセージ"], ["author", "作者"], ["file", "ファイル名"], ["text", "変更した文字"]];

export function GitLog({ ctx, rev, file, onAll, newBranch, resetTo, switchTo, compare, rewrite, rebase, openFolder, last: lastSel }: {
  ctx: GitCtx;
  /** Only what leads here ("" for everything). */
  rev: string;
  file: string;
  onAll: () => void;
  newBranch: (at: string, label: string) => void;
  resetTo: (id: string, label: string, hard: boolean) => void;
  switchTo: (name: string, remote: boolean) => void;
  compare: (from: [string, string], to: [string, string]) => void;
  rewrite: (c: GitCommit) => void;
  rebase: (onto: string, label: string) => void;
  openFolder: (c: GitCommit, zip: boolean) => void;
  /** The commit that was chosen when the history was last on show. */
  last: React.RefObject<string>;
}) {
  const { root } = ctx.git;
  const [query, setQuery] = useState("");
  const [by, setBy] = useState<GitLogOpts["by"]>("message");
  const [list, setList] = useState<GitCommit[] | null>(null);
  const [more, setMore] = useState(false);
  const [sel, setSel] = useState(lastSel.current);
  useEffect(() => void (sel && (lastSel.current = sel)), [sel, lastSel]);
  /** More than one, chosen with ⇧↑↓, ⇧click or ⌘/Ctrl+click. */
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef(0);
  const [inFiles, setInFiles] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const loading = useRef(false);
  const turn = useRef(0);
  const count = useRef(PAGE);

  // Read again after anything was done, as far as it had been read.
  useEffect(() => {
    const mine = ++turn.current;
    const t = setTimeout(
      () => {
        const limit = Math.max(PAGE, count.current);
        void api.gitLog(root, { rev, file, query, by, skip: 0, limit }).then(
          (l) => mine === turn.current && (setList(l), setMore(l.length === limit)),
          (e) => mine === turn.current && (setList([]), ctx.setErr(errText(e))),
        );
      },
      query ? 250 : 0,
    );
    return () => clearTimeout(t);
  }, [root, rev, file, query, by, ctx.refs]); // eslint-disable-line
  const begun = useRef(false);
  useEffect(() => {
    if (!begun.current) return void (begun.current = true);
    count.current = PAGE;
    setSel("");
    setPicked(new Set());
    scroll.current?.scrollTo(0, 0);
  }, [rev, file, query, by]);

  const rows = list ?? [];
  const at = Math.max(0, rows.findIndex((c) => c.id === sel));
  const now: GitCommit | undefined = rows[at];
  // Only a whole history hangs together.
  const drawn = !query && !file;
  const lines = useMemo(() => (drawn ? graph(rows) : null), [list, drawn]); // eslint-disable-line
  const width = lines ? Math.min(12, lanesOf(lines)) * LANE + 8 : 0;
  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scroll.current, estimateSize: () => ROW, overscan: 15 });
  const items = virt.getVirtualItems();
  const last = items.at(-1)?.index ?? 0;
  useEffect(() => {
    if (!more || loading.current || last < rows.length - 40) return;
    loading.current = true;
    const mine = turn.current;
    void api
      .gitLog(root, { rev, file, query, by, skip: rows.length, limit: PAGE })
      .then((l) => {
        if (mine !== turn.current) return;
        count.current = rows.length + l.length;
        setList([...rows, ...l]);
        setMore(l.length === PAGE);
      }, () => setMore(false))
      .finally(() => (loading.current = false));
  }, [last, more, list]); // eslint-disable-line

  // Back from somewhere else: at the same commit.
  const shown = useRef(false);
  useEffect(() => {
    if (!list || shown.current) return;
    shown.current = true;
    if (at) virt.scrollToIndex(at, { align: "center" });
  }, [list]); // eslint-disable-line

  const go = (to: number, extend = false) => {
    const i = Math.max(0, Math.min(to, rows.length - 1));
    if (!rows[i]) return;
    if (!extend) anchor.current = i;
    const [a, b] = [Math.min(anchor.current, i), Math.max(anchor.current, i)];
    setPicked(new Set(extend ? rows.slice(a, b + 1).map((c) => c.id) : []));
    setSel(rows[i].id);
    virt.scrollToIndex(i);
  };
  const toggle = (i: number) => {
    const next = new Set(picked.size ? picked : now ? [now.id] : []);
    if (!next.delete(rows[i].id)) next.add(rows[i].id);
    anchor.current = i;
    setPicked(next);
    setSel(rows[i].id);
  };
  const head = ctx.refs.branches.find((b) => b.current);
  const headId = head?.id ?? rows.find((c) => c.refs.some((r) => r.kind === "head"))?.id;
  const where = head ? `「${head.name}」` : "今いる場所";
  const menu = (to: Parameters<typeof openMenu>[0], c: GitCommit) => {
    const short = c.id.slice(0, 7);
    const merge = c.parents.length > 1;
    // (Newest first on screen; taken in oldest first.)
    const many = picked.size > 1 && picked.has(c.id) ? rows.filter((r) => picked.has(r.id)).reverse() : [c];
    const what = many.length > 1 ? `${many.length} 件のコミット` : `「${c.subject}」`;
    const pick = (label: string, keep: "commit" | "staged" | "files", done: string) => ({
      label: `${where}に取り込む：${label}`,
      disabled: many.some((m) => m.id === headId) || (many.length > 1 && many.some((m) => m.parents.length > 1)),
      run: () => void ctx.act("取り込んでいます", { do: "cherryPick", ids: many.map((m) => m.id), merge, keep }, `${what}を${done}`),
    });
    const picks = [pick("コミットする（チェリーピック）", "commit", "取り込みました"), pick("ステージまで（コミットしない）", "staged", "ステージに取り込みました"), pick("作業ファイルだけ", "files", "作業ファイルに取り込みました")];
    const side = (c: GitCommit): [string, string] => [c.id, `${c.id.slice(0, 7)} ${c.subject}`];
    if (many.length > 1) return openMenu(to, [...picks, null, { label: `この 2 つを比べる${many.length > 2 ? "（最初と最後）" : ""}`, run: () => compare(side(many[0]), side(many.at(-1)!)) }]);
    openMenu(to, [
      ...c.refs.filter((r) => (r.kind === "branch" && !r.current) || r.kind === "remote").map((r) => ({ label: `「${r.name}」に切り替える`, run: () => switchTo(r.name, r.kind === "remote") })),
      null,
      ...picks,
      null,
      { label: "この変更を打ち消すコミットを作る（revert）", run: () => void ctx.act("打ち消しています", { do: "revert", id: c.id, merge }, `「${c.subject}」を打ち消しました`) },
      null,
      { label: "今のファイルと比べる", run: () => compare(side(c), ["", "今のファイル"]) },
      { label: "この時点の全ファイルをフォルダで開く", run: () => openFolder(c, false) },
      { label: "この時点の全ファイルを zip に書き出す…", run: () => openFolder(c, true) },
      null,
      { label: "ここから新しいブランチ…", run: () => newBranch(c.id, `「${c.subject}」`) },
      { label: "タグを付ける…", run: () => ask({ title: "タグを付ける", message: `「${c.subject}」に付けます`, input: { value: "", placeholder: "v1.0.0" }, confirmLabel: "付ける", onConfirm: (name) => void (name.trim() && ctx.act("タグを付けています", { do: "tag", name: name.trim(), at: c.id })) }) },
      { label: "この時点に切り替える（ブランチなし）", run: () => void ctx.act("切り替えています", { do: "detach", id: c.id }) },
      null,
      { label: "ここから新しいほうのコミットを整理…（並べ替え・まとめる・直す）", disabled: merge || !!ctx.refs.state, run: () => rewrite(c) },
      { label: `${where}を、この上に載せ替える（rebase）…`, disabled: c.id === headId || !!ctx.refs.state, run: () => rebase(c.id, c.subject) },
      { label: `${where}をここまで戻す（変更は残す）…`, disabled: c.id === headId, run: () => resetTo(c.id, c.subject, false) },
      { label: `${where}をここまで戻す（変更も外す）…`, danger: true, disabled: c.id === headId, run: () => resetTo(c.id, c.subject, true) },
      null,
      { label: "パッチを作る…", disabled: merge, run: () => ctx.makePatch(c.subject, { id: c.id }) },
      { label: `${ctx.web?.name ?? "サイト"} でこのコミットを開く`, disabled: !ctx.web, run: () => ctx.openWeb(ctx.web!.commit(c.id)) },
      { label: `コミット ID をコピー（${short}）`, run: () => void navigator.clipboard.writeText(c.id).then(() => toast(`${short} をコピーしました`)) },
    ]);
  };

  // (The detail below sets its keys first, as it is drawn: this one goes before them.)
  const detail = useRef<GitCtx["keys"]["current"]>(null);
  const inner = useMemo(() => ({ ...ctx, keys: detail }), [ctx]);
  ctx.keys.current = (e) => {
    if (e.key === "/") return search.current?.focus(), true;
    if (inFiles && (e.key === "h" || e.key === "ArrowLeft")) return setInFiles(false), true;
    if (!inFiles) {
      if (e.key === "j" || e.key === "J" || e.key === "ArrowDown") return go(at + 1, e.shiftKey), true;
      if (e.key === "k" || e.key === "K" || e.key === "ArrowUp") return go(at - 1, e.shiftKey), true;
      if (e.key === "Escape" && picked.size) return setPicked(new Set()), true;
      if (e.key === "PageDown") return go(at + 10), true;
      if (e.key === "PageUp") return go(at - 10), true;
      if (e.key === "g" || e.key === "Home") return go(0), true;
      if (e.key === "G" || e.key === "End") return go(rows.length - 1), true;
      if ((e.key === "l" || e.key === "ArrowRight" || e.key === "Enter") && now) return setInFiles(true), true;
      if (e.key === "m" && now) return menu(scroll.current?.querySelector(".git-commit.on"), now), true;
    }
    return detail.current?.(e) ?? false;
  };

  return (
    <div className="git-log">
      <div className="git-search">
        <input
          ref={search}
          className="text-input small sans"
          value={query}
          placeholder="履歴を探す（/）"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || (e.key !== "Escape" && e.key !== "Enter")) return;
            e.stopPropagation();
            e.preventDefault();
            if (e.key === "Escape") setQuery("");
            ctx.focus();
          }}
        />
        <select className="text-input small sans" value={by} onChange={(e) => setBy(e.target.value as GitLogOpts["by"])}>
          {BY.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        {(rev || file) && <button className="btn small" title="すべての履歴に戻る" onClick={onAll}>{file ? `「${nameOf(file)}」の履歴` : rev.replace(/^refs\/(heads|remotes|tags)\//, "")} ×</button>}
      </div>
      <div className={`git-commits${inFiles ? " idle" : ""}`} ref={scroll} onMouseDown={() => setInFiles(false)}>
        {list && !rows.length && <div className="git-clean">{query ? "見つかりませんでした" : "まだコミットはありません"}</div>}
        <div style={{ height: virt.getTotalSize(), position: "relative" }}>
          {items.map((v) => {
            const c = rows[v.index];
            if (!c) return null;
            return (
              <div key={v.key} className={`git-commit${c === now ? " on" : ""}${picked.has(c.id) ? " picked" : ""}${c.parents.length > 1 ? " merge" : ""}`} style={{ transform: `translateY(${v.start}px)`, height: ROW }} onClick={(e) => (mod(e) ? toggle(v.index) : go(v.index, e.shiftKey))} onContextMenu={(e) => { e.preventDefault(); if (!picked.has(c.id)) go(v.index); menu(e, c); }}>
                {lines?.[v.index] && <Lines row={lines[v.index]} width={width} />}
                {c.refs.map((r) => (
                  <span key={r.kind + r.name} className={`git-ref ${r.kind}${r.current ? " now" : ""}`} title={r.kind === "branch" || r.kind === "remote" ? `${r.name}（ダブルクリックで切り替え）` : r.name} onDoubleClick={() => (r.kind === "branch" && !r.current ? switchTo(r.name, false) : r.kind === "remote" && switchTo(r.name, true))}>
                    {r.name}
                  </span>
                ))}
                <span className="git-subject">{c.subject}</span>
                {c.file?.old && <span className="git-dir">（{nameOf(c.file.old)} から変更）</span>}
                <span className="git-author">{c.author}</span>
                <span className="git-date">{formatDate(c.at)}</span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="git-detail">
        {now && <CommitDetail ctx={inner} commit={{ ...now, path: now.file?.path }} active={inFiles} onActive={() => setInFiles(true)} />}
      </div>
    </div>
  );
}

function Lines({ row, width }: { row: GraphRow; width: number }) {
  const x = (l: number) => l * LANE + LANE / 2 + 2;
  const h = ROW / 2;
  const path = ([a, b]: [number, number, number], y: number) => (a === b ? `M${x(a)} ${y}V${y + h}` : `M${x(a)} ${y}C${x(a)} ${y + h * 0.8} ${x(b)} ${y + h * 0.2} ${x(b)} ${y + h}`);
  return (
    <svg className="git-lines" width={width} height={ROW} aria-hidden>
      {row.up.map((l, i) => <path key={`u${i}`} d={path(l, 0)} stroke={COLORS[l[2] % COLORS.length]} />)}
      {row.down.map((l, i) => <path key={`d${i}`} d={path(l, h)} stroke={COLORS[l[2] % COLORS.length]} />)}
      <circle cx={x(row.lane)} cy={h} r="4" fill={COLORS[row.color % COLORS.length]} />
    </svg>
  );
}
