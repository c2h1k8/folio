/** = d: what is different in two files (two marked ones, or one in each pane). */
import * as A from "./actions";
import { api, errText } from "./api";
import { isSftp, localCopy } from "./sftp";
import { useStore } from "./store";
import type { Entry } from "./types";
import { formatSize, visibleEntries } from "./view";

export interface FileSide {
  /** Where it can be read (a copy, for a file on a server). */
  read: string;
  entry: Entry;
}

const REMOTE_MAX = 50 * 1024 * 1024;

export async function compareFiles() {
  const s = useStore.getState();
  const tab = s.tab();
  const info = (text: string) => void s.toast({ kind: "info", text });
  const here = visibleEntries(tab, s.settings);
  let pair: (Entry | undefined)[];
  if (tab.marked.length) {
    if (tab.marked.length !== 2) return info("比べるファイルを 2 つマークしてください");
    pair = here.filter((e) => tab.marked.includes(e.path));
  } else {
    const pane = A.otherPane();
    if (pane === null) return info("2 つマークするか、分割表示にして反対側のペインで比べる相手を選んでください");
    const other = s.tab(pane);
    const list = visibleEntries(other, s.settings);
    const mine = here[tab.cursor];
    // The one of the same name, or else the one under the cursor over there.
    const theirs = list.find((e) => e.name === mine?.name && e.path !== mine.path) ?? list[other.cursor];
    // As they stand on screen: left (or top) first.
    pair = pane < s.activePane ? [theirs, mine] : [mine, theirs];
  }
  const files = pair.filter((e): e is Entry => !!e);
  if (files.length !== 2) return info("比べるファイルが 2 つ必要です");
  if (files.some((e) => e.isDir)) return info("比べられるのはファイル同士です。フォルダは「反対側のペインと比較」を使ってください");
  if (files[0].path === files[1].path) return info("同じファイルです。別のファイルを選んでください");
  if (files.some((e) => /\.zip[\\/]/i.test(e.path) || e.path.startsWith("folio://"))) return info("zip の中のファイルは比べられません。取り出してから比べてください");
  const open = async () => {
    try {
      const sides = await Promise.all(files.map(async (entry) => ({ entry, read: isSftp(entry.path) ? await localCopy(entry.path, entry.size, entry.modified, REMOTE_MAX) : entry.path })));
      s.set({ fileDiff: sides as [FileSide, FileSide] });
    } catch (e) {
      s.toast({ kind: "error", text: String(e).includes("TOO_BIG") ? "サーバーのファイルが大きすぎて比べられません（50 MB まで）" : errText(e) });
    }
  };
  const online = await api.cloudOnline(files.map((e) => e.path)).catch(() => null);
  if (!online?.paths.length) return open();
  s.set({ dialog: { title: "ダウンロードして比べますか？", message: `オンラインのみのファイルです。比べるには ${formatSize(online.bytes)} をダウンロードします。`, confirmLabel: "ダウンロードして比べる", onConfirm: () => void open() } });
}
