/**
 * SFTP folders (sftp://user@host/path): the password prompt, and copying / moving between a
 * server and this computer. The server side lives in src-tauri/src/sftp.rs.
 */
import { api, errText } from "./api";
import type { JobDone } from "./api";
import { runJob } from "./jobs";
import { onAuthNeeded, paneCount, useStore } from "./store";

const paneCountOf = (s: ReturnType<typeof useStore.getState>) => paneCount(s.layout);

const S = () => useStore.getState();

export const isSftp = (p: string) => /^sftp:\/\//i.test(p);

/** "SFTP_AUTH|user@host:22" from the server side: no key or agent let us in. */
const AUTH = "SFTP_AUTH|";
export const needsPassword = (e: unknown) => errText(e).startsWith(AUTH);

/** Asks for the password of the server `url` is on, logs in, then runs `retry`. */
export function askPassword(url: string, retry: () => void, failed = false) {
  const who = url.replace(/^sftp:\/\//i, "").split("/")[0];
  S().set({
    dialog: {
      title: `${who} にログイン`,
      message: failed
        ? "ユーザー名かパスワードが違います。もう一度入力してください。"
        : "SSH の鍵やエージェントではログインできませんでした。パスワードを入力してください（Folio を終了するまで覚えておき、保存はしません）。",
      input: { value: "", placeholder: "パスワード", hint: "ユーザー名を変えるときは、アドレスを sftp://ユーザー名@サーバ/… にしてください" },
      confirmLabel: "ログイン",
      password: true,
      onConfirm: (pw) => {
        if (!pw) return;
        const busy = S().toast({ kind: "info", text: `${who} にログイン中…`, sticky: true });
        api.sftpLogin(url, pw).then(
          () => {
            S().dismissToast(busy);
            retry();
          },
          (e) => {
            S().dismissToast(busy);
            if (errText(e).includes("パスワードが違います")) askPassword(url, retry, true);
            else S().toast({ kind: "error", text: errText(e) });
          },
        );
      },
    },
  });
}
onAuthNeeded(askPassword);

/**
 * Copy / move with a server on either side, as a job (progress, pause, cancel in the job list).
 * A taken name gets " 2". Moved local originals go to the trash afterwards.
 */
export async function sftpTransfer(paths: string[], dest: string, move: boolean): Promise<JobDone> {
  const verb = move ? "移動" : "コピー";
  const d = await runJob(`${paths.length} 項目を${verb}`, () => api.sftpJob(paths, dest, move));
  const localMoved = move ? d.moved.map(([from]) => from).filter((p) => !isSftp(p)) : [];
  if (localMoved.length) await api.trashPaths(localMoved);
  return d;
}

/** Removes what a copy created (undo): server items for good, local ones to the trash. */
export async function removeCreated(paths: string[]) {
  const remote = paths.filter(isSftp);
  const local = paths.filter((p) => !isSftp(p));
  if (remote.length) await api.sftpRemove(remote);
  if (local.length) await api.trashPaths(local);
}

/* ---------- local copies for previews ---------- */

const fetched = new Map<string, Promise<string>>();

/**
 * A local copy of a server file (cached while Folio runs), for the preview and thumbnails.
 * Rejects files over `max` bytes.
 */
export function localCopy(path: string, size: number, modified: number, max: number): Promise<string> {
  if (size > max) return Promise.reject(new Error("TOO_BIG"));
  const key = `${path}|${size}|${modified}`;
  let p = fetched.get(key);
  if (!p) {
    p = queued(() => api.sftpFetch(path, max));
    p.catch(() => fetched.delete(key));
    fetched.set(key, p);
  }
  return p;
}

// A few downloads at a time, so a folder of photos doesn't open dozens at once.
let running = 0;
const waiting: (() => void)[] = [];
async function queued<T>(f: () => Promise<T>): Promise<T> {
  if (running >= 3) await new Promise<void>((r) => waiting.push(r));
  running++;
  try {
    return await f();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

/* ---------- noticing changes on the server ---------- */

const stamps = new Map<string, string>();

/** Folders on a server can't be watched: the shown ones are checked every few seconds. */
export function watchServers() {
  setInterval(async () => {
    if (document.visibilityState !== "visible") return;
    const s = S();
    const shown = s.panes.slice(0, paneCountOf(s)).map((p) => p.tabs[p.active]).filter((t) => !!t);
    for (const t of shown) {
      if (!isSftp(t.path) || t.loading || t.renaming || !t.listing) continue;
      const key = `${t.id}|${t.listing.path}`;
      const now = await api.sftpStamp(t.listing.path).catch(() => null);
      if (!now) continue;
      const before = stamps.get(key);
      stamps.set(key, now);
      if (before && before !== now) void S().refresh(t.id);
    }
  }, 5000);
}
