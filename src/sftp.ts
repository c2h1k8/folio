/**
 * SFTP folders (sftp://user@host/path): the password prompt, and copying / moving between a
 * server and this computer. The server side lives in src-tauri/src/sftp.rs.
 */
import { api, errText } from "./api";
import { onAuthNeeded, useStore } from "./store";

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
 * Copy / move when a server is on either side. Returns the new paths, or null when this is not
 * an SFTP transfer (the local job queue takes it).
 */
export async function sftpTransfer(paths: string[], dest: string, move: boolean): Promise<string[] | null> {
  const fromServer = paths.some(isSftp);
  const toServer = isSftp(dest);
  if (!fromServer && !toServer) return null;
  if (fromServer && !paths.every(isSftp)) throw new Error("サーバの項目とこのコンピュータの項目は、別々にコピーしてください");
  const verb = move ? "移動" : "コピー";
  const busy = S().toast({ kind: "info", text: `${paths.length} 項目を${verb}中…`, sticky: true });
  try {
    if (fromServer && toServer) {
      if (!move) throw new Error("サーバの中でのコピーはできません（いったんこのコンピュータへコピーしてください）");
      return (await api.sftpMove(paths, dest)).map(([, to]) => to);
    }
    if (fromServer) {
      const out = await api.sftpDownload(paths, dest);
      if (move) await api.sftpRemove(paths);
      return out;
    }
    const out = await api.sftpUpload(paths, dest);
    // Moved up: the local originals go to the trash (they can be taken back from there).
    if (move) await api.trashPaths(paths);
    return out;
  } finally {
    S().dismissToast(busy);
  }
}
