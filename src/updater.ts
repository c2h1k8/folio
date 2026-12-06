import { relaunch } from "@tauri-apps/plugin-process";
import { check } from "@tauri-apps/plugin-updater";
import { flushAll, useStore } from "./store";

let running = false;

/**
 * Asks GitHub Releases for a newer version; if there is one, downloads and installs it.
 * It takes effect after a restart (offered in a toast, otherwise on the next launch).
 * On Windows the installer closes and restarts the app by itself.
 * `manual` = started from the menu: also report "up to date" and errors.
 */
export async function checkForUpdate(manual = false) {
  const { toast, dismissToast } = useStore.getState();
  if (import.meta.env.DEV) {
    if (manual) toast({ kind: "info", text: "開発版ではアップデートを確認しません" });
    return;
  }
  if (running) return;
  running = true;
  const checking = manual ? toast({ kind: "info", text: "アップデートを確認中…", sticky: true }) : 0;
  try {
    const update = await check();
    if (checking) dismissToast(checking);
    if (!update) {
      if (manual) toast({ kind: "success", text: "最新のバージョンです" });
      return;
    }
    const busy = toast({ kind: "info", text: `新しいバージョン v${update.version} をダウンロード中…`, sticky: true });
    await flushAll(); // the Windows installer may close the app right away
    await update.downloadAndInstall();
    dismissToast(busy);
    toast({
      kind: "success",
      sticky: true,
      text: `v${update.version} に更新しました。再起動すると適用されます`,
      action: { label: "今すぐ再起動", run: () => void flushAll().then(relaunch) },
    });
  } catch (e) {
    if (checking) dismissToast(checking);
    if (manual) toast({ kind: "error", text: `アップデートを確認できません: ${e}` });
    else console.warn("update check failed", e);
  } finally {
    running = false;
  }
}

/** On launch, when enabled in settings. */
export function autoUpdate() {
  if (useStore.getState().settings.autoUpdate) void checkForUpdate(false);
}
