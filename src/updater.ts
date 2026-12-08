import { relaunch } from "@tauri-apps/plugin-process";
import { check } from "@tauri-apps/plugin-updater";
import { flushAll, useStore } from "./store";

let running = false;
/** A version already downloaded and installed: waiting for a restart, not fetched again. */
let installed: string | null = null;

/**
 * Asks GitHub Releases for a newer version; if there is one, downloads and installs it.
 * It takes effect after a restart (offered in a toast, otherwise on the next launch).
 * On Windows the installer closes and restarts the app by itself.
 * `manual` = started from the menu: also report "up to date" and errors.
 */
export async function checkForUpdate(manual = false): Promise<boolean> {
  const { toast, dismissToast } = useStore.getState();
  if (import.meta.env.DEV) {
    if (manual) toast({ kind: "info", text: "開発版ではアップデートを確認しません" });
    return true;
  }
  if (running) return true;
  running = true;
  const checking = manual ? toast({ kind: "info", text: "アップデートを確認中…", sticky: true }) : 0;
  try {
    const update = await check();
    if (checking) dismissToast(checking);
    if (!update) {
      if (manual) toast({ kind: "success", text: "最新のバージョンです" });
      return true;
    }
    if (update.version === installed) {
      if (manual) toast({ kind: "info", text: `v${installed} は更新済みです。再起動すると適用されます`, action: { label: "今すぐ再起動", run: () => void flushAll().then(relaunch) } });
      return true;
    }
    const busy = toast({ kind: "info", text: `新しいバージョン v${update.version} をダウンロード中…`, sticky: true });
    await flushAll(); // the Windows installer may close the app right away
    try {
      await update.downloadAndInstall();
    } finally {
      dismissToast(busy);
    }
    installed = update.version;
    toast({
      kind: "success",
      sticky: true,
      text: `v${update.version} に更新しました。再起動すると適用されます`,
      action: { label: "今すぐ再起動", run: () => void flushAll().then(relaunch) },
    });
    return true;
  } catch (e) {
    if (checking) dismissToast(checking);
    if (manual) toast({ kind: "error", text: `アップデートを確認できません: ${e}` });
    else console.warn("update check failed", e);
    return false;
  } finally {
    running = false;
  }
}

/**
 * Once on launch, when enabled in settings. If GitHub can't be reached (Folio often starts with
 * Windows, before the network is up), a toast offers to try again: no check runs on its own later.
 */
export function autoUpdate() {
  if (!useStore.getState().settings.autoUpdate) return;
  void checkForUpdate(false).then((ok) => {
    if (ok) return;
    useStore.getState().toast({
      kind: "info",
      sticky: true,
      text: "起動時にアップデートを確認できませんでした",
      action: { label: "もう一度確認", run: () => void checkForUpdate(true) },
    });
  });
}
