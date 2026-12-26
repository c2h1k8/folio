import logo from "../assets/logo.svg";
import { getVersion } from "@tauri-apps/api/app";
import { disable as autostartOff, enable as autostartOn, isEnabled as autostartIsOn } from "@tauri-apps/plugin-autostart";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as A from "../actions";
import { api } from "../api";
import { beginDrag } from "../dnd";
import { bindingsOf, chordOf, commandById, allCommands, formatBinding, userCommandId } from "../commands";
import { commandFor } from "../keys";
import { composing, isMac, isWindows } from "../platform";
import { gestureLabel } from "../gestures";
import { COLUMNS } from "./FileList";
import { clearVisits } from "../frecency";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { ACCENTS, mergeSettings, SIDEBAR_GROUPS, sidebarOrderOf, DEFAULT_GESTURES, EDITOR_PRESETS, SNAP_ACTIONS, DEFAULT_SNAP_KEYS } from "../settings";
import { useStore } from "../store";
import { NAME_COLORS, parseColor, type ColorRule } from "../colors";
import type { Rule, Settings as SettingsT, UserCommand } from "../types";
import { AUTO_TRASH_LIMIT, enableAutoTrash, intervalLabel, newRule, previewRules, RULE_INTERVALS } from "../rules";
import { PALETTES } from "../palettes";
import { checkForUpdate } from "../updater";

/** (icon: a path in a 16 × 16 box) */
const SECTIONS: { id: string; label: string; group?: string; icon: string }[] = [
  { id: "general", label: "一般", group: "基本", icon: "M3 4.5h10M3 8h10M3 11.5h10M6 3v3M10 6.5v3M5 10v3" },
  { id: "appearance", label: "外観", icon: "M8 2a6 6 0 1 0 0 12c1.2 0 1.5-.8 1-1.6-.6-1 .1-1.9 1.2-1.9H12a2 2 0 0 0 2-2C14 4.700 11.300 2 8 2ZM5 7h.01M7.500 5h.01M10.500 6h.01" },
  { id: "features", label: "機能", icon: "M3 3h4v4H3zM9 3h4v4H9zM3 9h4v4H3zM11 9v4M9 11h4" },
  { id: "keys", label: "キーボード", group: "操作", icon: "M2 4.500h12v7.500H2zM4.500 7h.01M7 7h.01M9.500 7h.01M12 7h.01M5.500 9.800h5" },
  { id: "commands", label: "自分のコマンド", icon: "M3 4l3.500 4L3 12M8.500 12H13" },
  { id: "gestures", label: "マウスジェスチャー", icon: "M3 12c0-5 4-1 5-5s4-4 5-2M11 3l2 2-2.500 1" },
  { id: "search", label: "検索", group: "検索と起動", icon: "M7 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM10 10l3.500 3.500" },
  { id: "launcher", label: "ランチャー", icon: "M8.800 2 4 9h3.500L7 14l5-7H8.500z" },
  { id: "resident", label: "常駐・クイック検索", icon: "M8 2.500a5.500 5.500 0 1 0 0 11 5.500 5.500 0 0 0 0-11ZM8 5v3.200l2 1.300" },
  { id: "favorites", label: "お気に入り", group: "整理", icon: "m8 2.500 1.700 3.500 3.800.5-2.800 2.700.7 3.800L8 11.200 4.600 13l.7-3.800L2.500 6.500 6.300 6z" },
  { id: "rules", label: "整理ルール", icon: "M2.500 4.500h4l1.200 1.500h5.800v7h-11zM6 9.500l1.500 1.500L10.500 8.500" },
  { id: "windows", label: "ウインドウ整列", icon: "M2.500 3h11v10h-11zM8 3v10M8 8h5.500" },
  { id: "network", label: "ネットワーク", group: "その他", icon: "M8 2.500a5.500 5.500 0 1 0 0 11 5.500 5.500 0 0 0 0-11ZM2.500 8h11M8 2.500c-3 3-3 8 0 11M8 2.500c3 3 3 8 0 11" },
  { id: "about", label: "情報", icon: "M8 2.500a5.500 5.500 0 1 0 0 11 5.500 5.500 0 0 0 0-11ZM8 7.500V11M8 5.200h.01" },
];

const VIEWS: Record<string, () => React.ReactNode> = {
  general: () => <General />,
  appearance: () => <Appearance />,
  features: () => <Features />,
  launcher: () => <LauncherSettingsView />,
  windows: () => <WindowSnap />,
  commands: () => <OwnCommands />,
  gestures: () => <Gestures />,
  resident: () => <Resident />,
  search: () => <SearchSettings />,
  favorites: () => <Favorites />,
  rules: () => <Rules />,
  network: () => <Network />,
  about: () => <About />,
};

const norm = (t: string) => t.normalize("NFKC").toLowerCase();

export function SettingsView() {
  const section = useStore((s) => s.settingsOpen);
  const [recording, setRecording] = useState<string | null>(null);
  const q = useStore((s) => s.settingsQuery);
  const setQ = (v: string) => useStore.getState().set({ settingsQuery: v });
  const bodyRef = useRef<HTMLDivElement>(null);
  const [hits, setHits] = useState(0);

  // Searching: every section is rendered, and rows whose text doesn't match are hidden.
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !q.trim()) return;
    const words = norm(q).split(/\s+/).filter(Boolean);
    const match = (t: string) => words.every((w) => norm(t).includes(w));
    let total = 0;
    body.querySelectorAll<HTMLElement>(".settings-section").forEach((sec) => {
      const whole = match(sec.dataset.label ?? "");
      let n = 0;
      sec.querySelectorAll<HTMLElement>(".set-row, .list-row").forEach((row) => {
        const ok = whole || match(row.textContent ?? "");
        row.style.display = ok ? "" : "none";
        if (ok) n++;
      });
      sec.style.display = n ? "" : "none";
      total += n;
    });
    setHits(total);
  });

  useEffect(() => {
    if (!section) return;
    const onKey = (e: KeyboardEvent) => {
      // (Not while a dialog is over the settings: its Esc only closes the dialog.)
      if (e.key !== "Escape" || composing(e) || recording || useStore.getState().dialog) return;
      // From a field first back to the list of settings.
      const nav = (e.target as HTMLElement).closest("input, textarea, select") && document.querySelector<HTMLElement>(".settings-nav button.on");
      if (nav) nav.focus();
      else useStore.getState().set({ settingsOpen: null, settingsQuery: "" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [section, recording]);

  if (!section) return null;
  const close = () => useStore.getState().set({ settingsOpen: null, settingsQuery: "" });
  return (
    <div className="overlay center" onMouseDown={close}>
      <div className="settings" onMouseDown={(e) => e.stopPropagation()}>
        <nav className="settings-nav">
          <div className="settings-heading">設定</div>
          <input
            className="text-input small sans settings-find"
            placeholder="設定を検索"
            value={q}
            spellCheck={false}
            autoFocus
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (composing(e)) return;
              if (e.key !== "Escape") return;
              e.stopPropagation();
              if (q) setQ("");
              else close();
            }}
          />
          <div className="settings-list">
            {SECTIONS.map((s) => (
              <Fragment key={s.id}>
                {s.group && <div className="settings-nav-group">{s.group}</div>}
                <button
                  className={!q.trim() && section === s.id ? "on" : ""}
                  onClick={() => {
                    setQ("");
                    useStore.getState().set({ settingsOpen: s.id });
                  }}
                >
                  <svg viewBox="0 0 16 16" aria-hidden><path d={s.icon} /></svg>
                  {s.label}
                </button>
              </Fragment>
            ))}
          </div>
        </nav>
        <div className={`settings-body${q.trim() ? " searching" : ""}`} ref={bodyRef}>
          <button className="settings-close" onClick={close} aria-label="閉じる">×</button>
          {q.trim() ? (
            <>
              {SECTIONS.filter((x) => VIEWS[x.id]).map((x) => (
                <div key={x.id} className="settings-section" data-label={x.label}>
                  <div className="settings-section-title">{x.label}</div>
                  {VIEWS[x.id]()}
                </div>
              ))}
              {hits === 0 && <div className="set-empty">「{q}」に一致する設定はありません。ショートカットは「キーボード」で検索できます</div>}
            </>
          ) : section === "keys" ? (
            <Keys recording={recording} setRecording={setRecording} />
          ) : (
            VIEWS[section]?.()
          )}
        </div>
      </div>
    </div>
  );
}

function useSettings(): [SettingsT, (p: Partial<SettingsT>) => void] {
  const settings = useStore((s) => s.settings);
  return [settings, (p) => useStore.getState().updateSettings(p)];
}

function Row({ label, desc, stack, children }: { label: string; desc?: string; stack?: boolean; children: React.ReactNode }) {
  return (
    <div className={`set-row${stack ? " column" : ""}`}>
      <div className="set-label">
        <div>{label}</div>
        {desc && <div className="set-desc">{desc}</div>}
      </div>
      <div className="set-control">{children}</div>
    </div>
  );
}

function Toggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return <button className={`toggle${value ? " on" : ""}`} role="switch" aria-checked={value} onClick={() => onChange(!value)} />;
}

function Segments<T extends string | number>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="segments">
      {options.map(([v, label]) => (
        <button key={String(v)} className={v === value ? "on" : ""} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function General() {
  const [s, set] = useSettings();
  return (
    <>
      <h2>一般</h2>
      <h2 className="sub">起動と更新</h2>
      <Row label="起動時" desc="「前回の続き」では、タブ・履歴・カーソル位置・レイアウト・ウインドウの位置を復元します">
        <Segments value={s.startup} options={[["restore", "前回の続きから"], ["home", "ホームフォルダ"]]} onChange={(v) => set({ startup: v })} />
      </Row>
      <Row label="起動時に自動アップデート" desc="新しいバージョンがあれば自動でダウンロードしてインストールします。確認できなかったときは「もう一度確認」ボタンを出します">
        <Toggle value={s.autoUpdate} onChange={(v) => set({ autoUpdate: v })} />
      </Row>
      <DefaultFiler />
      <h2 className="sub">一覧</h2>
      <Row label="隠しファイルを表示">
        <Toggle value={s.showHidden} onChange={(v) => set({ showHidden: v })} />
      </Row>
      <Row label="フォルダを先頭に表示">
        <Toggle value={s.foldersFirst} onChange={(v) => set({ foldersFirst: v })} />
      </Row>
      <Row label="フォルダごとに並び順と表示を記憶" desc="並べ替えや一覧 / カラム / サムネイルの切り替えをしたフォルダは、次に開いたときも同じ表示になります">
        <Toggle value={s.rememberFolderViews} onChange={(v) => set({ rememberFolderViews: v })} />
      </Row>
      <Row label="前に見たときからの変化" desc="フォルダを開いたときに、新しい項目と変わった項目に印を付けます。Folio で自分が行った変更には付きません">
        <Toggle value={s.showNews} onChange={(v) => set({ showNews: v })} />
      </Row>
      <Row label="ピン留めタブを固定" desc="ピン留めしたタブで別のフォルダを開くと、新しいタブで開きます">
        <Toggle value={s.pinnedOpensNewTab} onChange={(v) => set({ pinnedOpensNewTab: v })} />
      </Row>
      <h2 className="sub">ファイルの操作</h2>
      <Row label="同じ名前の項目があるとき" desc="コピー・移動先に同じ名前があったときの扱い（フォルダは「置き換え」で中身を結合）">
        <Segments
          value={s.conflictPolicy}
          options={[["ask", "毎回たずねる"], ["keepBoth", "両方残す"], ["newer", "新しい方"], ["replace", "置き換え"], ["skip", "スキップ"]]}
          onChange={(v) => set({ conflictPolicy: v })}
        />
      </Row>
      <Row label="ゴミ箱に入れる前に確認" desc="⌘Z / Ctrl+Z で元に戻すこともできます">
        <Toggle value={s.confirmTrash} onChange={(v) => set({ confirmTrash: v })} />
      </Row>
      <Row label="名前の変更・移動の続きを提案" desc="似たファイルに同じ操作を 2 回すると、残りのファイルをどうするかを一覧に薄く表示します。名前の変更は Tab、移動は x r で確定、Esc でやめる">
        <Toggle value={s.predictRename} onChange={(v) => set({ predictRename: v })} />
      </Row>
      <Row label="ドラッグ中にフォルダの上で止めると開く" desc="ファイルをドラッグしたままフォルダやタブの上で少し待つと開くので、そのまま奥のフォルダへ入れられます">
        <Toggle value={s.springLoad} onChange={(v) => set({ springLoad: v })} />
      </Row>
      {isWindows && (
        <Row label="右クリックで標準メニューを開く" desc="「VSCode で開く」など他のアプリが追加した項目も出ます。オンのときは Shift + 右クリックで Folio メニュー（オフのときは逆）。キーでは Shift+M で標準メニュー">
          <Toggle value={s.shellMenuFirst} onChange={(v) => set({ shellMenuFirst: v })} />
        </Row>
      )}
    </>
  );
}

function DefaultFiler() {
  const [on, setOn] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void api.isDefaultFiler().then(setOn);
  }, []);
  const toggle = async (v: boolean) => {
    setBusy(true);
    try {
      await api.setDefaultFiler(v);
      setOn(v);
      useStore.getState().toast({ kind: "success", text: v ? "Folio を既定のファイラーにしました" : "既定のファイラーを元に戻しました" });
    } catch (e) {
      useStore.getState().toast({ kind: "error", text: String(e) });
    } finally {
      setBusy(false);
    }
  };
  const desc = isMac
    ? "ほかのアプリの「Finder で表示」が Folio で開きます。フォルダを開く操作（ダブルクリックや open コマンド）は、macOS が変更を許可しないため Finder のままです。Finder 自体（Dock・デスクトップ）も残ります。"
    : "エクスプローラなどからフォルダやドライブを開く操作が Folio で開きます。オフにすると元に戻ります。";
  return (
    <Row label="Folio を既定のファイラーにする" desc={import.meta.env.DEV ? `${desc}（開発版では設定できません）` : desc}>
      <Toggle value={on} onChange={(v) => !busy && !import.meta.env.DEV && void toggle(v)} />
    </Row>
  );
}

/** The key of a command as it is set now. */
const keyOf = (id: string) => formatBinding(bindingsOf(id)[0] ?? "") || "（キーなし）";

/** The colour themes for the mode in use (both when it follows the system). */
function Palettes() {
  const [s, set] = useSettings();
  const of = (dark: boolean, now: string, choose: (id: string) => void) => (
    <Row stack label={dark ? "ダークの配色" : "ライトの配色"}>
      <div className="theme-cards">
        {PALETTES[dark ? "dark" : "light"].map((c) => (
          <button key={c.id} className={c.id === now ? "on" : ""} aria-pressed={c.id === now} onClick={() => choose(c.id)}>
            <span className="theme-pic" style={{ background: c.bg }}>
              <span style={{ background: c.panel, borderColor: c.line }}>
                <i style={{ background: c.text }} />
                <i style={{ background: s.accent }} />
                <i style={{ background: c.dim }} />
              </span>
              <span style={{ background: c.panel, borderColor: c.line }}>
                <i style={{ background: c.text2 }} />
                <i style={{ background: c.dim }} />
              </span>
            </span>
            {c.label}
          </button>
        ))}
      </div>
    </Row>
  );
  return (
    <>
      {s.theme !== "light" && of(true, s.darkPalette, (darkPalette) => set({ darkPalette }))}
      {s.theme !== "dark" && of(false, s.lightPalette, (lightPalette) => set({ lightPalette }))}
    </>
  );
}

function Appearance() {
  const [s, set] = useSettings();
  return (
    <>
      <h2>外観</h2>
      <h2 className="sub">色</h2>
      <Row label="テーマ">
        <Segments value={s.theme} options={[["dark", "ダーク"], ["light", "ライト"], ["system", "システムに合わせる"]]} onChange={(v) => set({ theme: v })} />
      </Row>
      <Palettes />
      <Row label="アクセントカラー">
        <div className="swatches">
          {ACCENTS.map((c) => (
            <button key={c} className={`swatch${s.accent === c ? " on" : ""}`} style={{ background: c }} onClick={() => set({ accent: c })} aria-label={c} />
          ))}
          <label className="swatch custom" title="カスタム">
            <input type="color" value={s.accent} onChange={(e) => set({ accent: e.target.value })} />
          </label>
        </div>
      </Row>
      <ColorRules rules={s.colorRules} onChange={(colorRules) => set({ colorRules })} />
      <Row label="ウインドウを半透明にする" desc={`タイトルバー・サイドバー・ペインのすき間に${isMac ? " macOS のすりガラス" : " Windows 11 の Mica"}を使います（Windows 10 では使えません）`}>
        <Toggle value={s.translucent} onChange={(v) => set({ translucent: v })} />
      </Row>
      <h2 className="sub">文字と間隔</h2>
      <Row label="文字サイズ">
        <Segments value={s.fontSize} options={[[12, "小"], [13, "標準"], [14, "大"], [15, "特大"]]} onChange={(v) => set({ fontSize: v })} />
      </Row>
      <Row label="行の間隔">
        <Segments value={s.density} options={[["compact", "詰める"], ["normal", "標準"], ["comfy", "ゆったり"]]} onChange={(v) => set({ density: v })} />
      </Row>
      <h2 className="sub">一覧</h2>
      <Row label="ファイルのアイコン" desc="アプリのアイコン: そのファイルを開くアプリのアイコン（Finder / エクスプローラと同じ）">
        <Segments value={s.iconStyle} options={[["system", "アプリのアイコン"], ["simple", "シンプル"]]} onChange={(v) => set({ iconStyle: v })} />
      </Row>
      <Row stack label="表示する列" desc="ファイル一覧の列の見出しを右クリックしても選べます。撮影日・大きさ・長さは、写真や動画、音楽のあるフォルダでだけ出ます。ペインが狭いときは日付を短くし、種類から順に省きます">
        <span className="checks">
          {COLUMNS.map((c) => (
            <label key={c.key} className="check">
              <input type="checkbox" checked={s.columns[c.key]} onChange={(e) => set({ columns: { ...s.columns, [c.key]: e.target.checked } })} />
              {c.label}
            </label>
          ))}
        </span>
      </Row>
      <Row label="日付の表示">
        <Segments value={s.dateFormat} options={[["absolute", "2026/12/06 10:30"], ["relative", "3日前"]]} onChange={(v) => set({ dateFormat: v })} />
      </Row>
      <Row label="日付の見出し" desc={`更新日・作成日・撮影日で並べたときに「今日」「昨日」「今週」などの見出しを出します。${keyOf("head-next")} と ${keyOf("head-prev")} で見出しの間を移動、見出しのクリックでまとめて選択`}>
        <Toggle value={s.dateHeads} onChange={(v) => set({ dateHeads: v })} />
      </Row>
      <Row label="サイズを棒でも表示" desc="サイズの下に、このフォルダでいちばん大きい項目と比べた長さの線を引きます">
        <Toggle value={s.sizeBars} onChange={(v) => set({ sizeBars: v })} />
      </Row>
      <Row label="カーソルを滑らかに動かす" desc="行から行へカーソルが滑るように動きます（OS の「視差効果を減らす」がオンのときは動きません）">
        <Toggle value={s.smoothCursor} onChange={(v) => set({ smoothCursor: v })} />
      </Row>
      <h2 className="sub">まわりの表示</h2>
      <Row label="サイドバー">
        <Toggle value={s.showSidebar} onChange={(v) => set({ showSidebar: v })} />
      </Row>
      <Row stack label="サイドバーに表示する項目と順序" desc="↑↓ で並べ替え。サイドバーの見出しをクリックするとたため、右クリックでも並べ替え・隠すができます">
        <div className="side-order">
          {sidebarOrderOf(s).map((id, i, all) => (
            <div key={id} className={`side-order-row${s.sidebarHidden.includes(id) ? " off" : ""}`}>
              <label className="check">
                <input type="checkbox" checked={!s.sidebarHidden.includes(id)} onChange={(e) => A.hideSidebarGroup(id, !e.target.checked)} />
                {SIDEBAR_GROUPS.find(([g]) => g === id)?.[1]}
              </label>
              <span className="side-order-btns">
                <button className="icon-btn" disabled={i === 0} title="上へ" onClick={() => A.moveSidebarGroup(id, -1)}>↑</button>
                <button className="icon-btn" disabled={i === all.length - 1} title="下へ" onClick={() => A.moveSidebarGroup(id, 1)}>↓</button>
              </span>
            </div>
          ))}
          {s.sidebarOrder.length > 0 && (
            <button className="btn small ghost" onClick={() => set({ sidebarOrder: [] })}>既定の順序に戻す</button>
          )}
        </div>
      </Row>
      <Row label="プレビューパネル">
        <Toggle value={s.showPreview} onChange={(v) => set({ showPreview: v })} />
      </Row>
      <Row label="ステータスバーにキーのヒントを表示" desc="オフにすると、カーソルの位置の項目の情報だけを表示します">
        <Toggle value={s.statusHints} onChange={(v) => set({ statusHints: v })} />
      </Row>
    </>
  );
}

/** What the keyboard page is searched for when it opens (set by the page of own commands). */
let keysFor = "";

function Keys({ recording, setRecording }: { recording: string | null; setRecording: (id: string | null) => void }) {
  const keymap = useStore((s) => s.settings.keymap);
  const [q, setQ] = useState(keysFor);
  useEffect(() => void (keysFor = ""), []);
  /** The category tab; "" = all. A search looks through every category. */
  const [cat, setCat] = useState("");
  const [captured, setCaptured] = useState<string[]>([]);

  const setBindings = (id: string, list: string[]) => {
    useStore.getState().updateSettings((st) => ({ keymap: { ...st.keymap, [id]: list } }));
  };

  // Record a shortcut: one key/chord, or two in a row for sequences like "g g".
  useEffect(() => {
    if (!recording) return;
    let chords: string[] = [];
    let timer: number | undefined;
    const finish = () => {
      window.removeEventListener("keydown", onKey, true);
      setRecording(null);
      setCaptured([]);
      if (!chords.length) return;
      const binding = chords.join(" ");
      const target = recording;
      // Keys that overlap as a sequence: "g" alone would run before "g g" / "g h" could be
      // typed, and "g x" can't be typed while "g" alone runs something.
      const overlaps = allCommands().flatMap((c) =>
        bindingsOf(c.id)
          .filter((b) => b.startsWith(binding + " ") || binding.startsWith(b + " "))
          .map((b) => ({ id: c.id, binding: b })),
      );
      // The same key on another command: it moves here (after asking, like the overlaps).
      const owner = commandFor(binding);
      const taken = owner && owner !== target ? owner : null;
      const apply = () => {
        if (taken) setBindings(taken, bindingsOf(taken).filter((b) => b !== binding));
        for (const id of new Set(overlaps.map((o) => o.id))) {
          const drop = new Set(overlaps.filter((o) => o.id === id).map((o) => o.binding));
          setBindings(id, bindingsOf(id).filter((b) => !drop.has(b)));
        }
        const current = bindingsOf(target);
        if (!current.includes(binding)) setBindings(target, [...current, binding]);
      };
      if (!taken && !overlaps.length) return apply();
      const k = formatBinding(binding);
      const parts = [
        taken && `${k} はすでに「${commandById(taken)?.title}」に割り当てられています（そちらからは外れます）。`,
        overlaps.length &&
          `${k} を割り当てると、次のキーが押せなくなります: ${overlaps.map((o) => `${formatBinding(o.binding)}（${commandById(o.id)?.title}）`).join("、")}（これらも外します）。`,
      ].filter(Boolean);
      useStore.getState().set({
        dialog: {
          title: taken && !overlaps.length ? "すでに使われているキーです" : "キーが重なっています",
          message: `${parts.join("")}「${commandById(target)?.title}」に割り当てますか？`,
          confirmLabel: "割り当てる",
          onConfirm: apply,
        },
      });
    };
    const onKey = (e: KeyboardEvent) => {
      if (composing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !chords.length) {
        finish();
        return;
      }
      const c = chordOf(e);
      if (!c) return;
      chords.push(c);
      setCaptured([...chords]);
      clearTimeout(timer);
      // A plain key may be the first of a sequence: wait briefly for a second one.
      if (chords.length >= 2 || c.includes("+")) finish();
      else timer = window.setTimeout(finish, 900);
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", onKey, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording]);

  const categories = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of allCommands()) m.set(c.category, (m.get(c.category) ?? 0) + 1);
    return [...m];
  }, []);

  const groups = useMemo(() => {
    const m = new Map<string, ReturnType<typeof allCommands>>();
    for (const c of allCommands()) {
      if (!q && cat && c.category !== cat) continue;
      if (q && !`${c.title} ${c.category} ${bindingsOf(c.id).map(formatBinding).join(" ")}`.toLowerCase().includes(q.toLowerCase())) continue;
      m.set(c.category, [...(m.get(c.category) ?? []), c]);
    }
    return [...m];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, cat, keymap]);

  return (
    <>
      <h2>キーボード</h2>
      <p className="set-note">
        「＋」を押してからキーを入力すると追加できます。<kbd>g</kbd> → <kbd>g</kbd> のように 2 つ続けて押すと連続キーになります。
        {isMac ? "" : " ⌘ の表記は Ctrl です。"}
      </p>
      <div className="keys-toolbar">
        <input className="text-input" placeholder="コマンドやキーを検索…" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn" onClick={() => useStore.getState().updateSettings({ keymap: {} })} disabled={!Object.keys(keymap).length}>
          すべて既定に戻す
        </button>
      </div>
      <div className={`keys-tabs${q ? " searching" : ""}`} role="tablist">
        {[["", allCommands().length] as [string, number], ...categories].map(([c, n]) => (
          <button key={c} role="tab" aria-selected={!q && cat === c} className={!q && cat === c ? "on" : ""} onClick={() => { setCat(c); setQ(""); }}>
            {c || "すべて"}
            <span className="keys-tab-n">{n}</span>
          </button>
        ))}
      </div>
      {q && !groups.length && <p className="set-note">「{q}」に合うコマンドはありません</p>}
      {groups.map(([cat, list]) => (
        <div key={cat} className="keys-group">
          <div className="keys-cat">{cat}</div>
          {list.map((c) => {
            const binds = bindingsOf(c.id);
            const changed = c.id in keymap;
            return (
              <div key={c.id} className={`key-row${recording === c.id ? " recording" : ""}`}>
                <span className="key-title">
                  {c.title}
                  {changed && <span className="key-changed">変更済み</span>}
                </span>
                <span className="key-binds">
                  {binds.map((b) => (
                    <span key={b} className="key-chip">
                      <kbd>{formatBinding(b)}</kbd>
                      <button onClick={() => setBindings(c.id, binds.filter((x) => x !== b))} aria-label="削除">×</button>
                    </span>
                  ))}
                  {recording === c.id ? (
                    <span className="key-recording">{captured.length ? formatBinding(captured.join(" ")) : "キーを押してください…"}</span>
                  ) : (
                    <button className="key-add" onClick={() => setRecording(c.id)} title="ショートカットを追加">＋</button>
                  )}
                  {changed && (
                    <button
                      className="key-reset"
                      title="既定に戻す"
                      onClick={() =>
                        useStore.getState().updateSettings((st) => {
                          const keymap = { ...st.keymap };
                          delete keymap[c.id];
                          return { keymap };
                        })
                      }
                    >
                      ↺
                    </button>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      ))}
    </>
  );
}

function HotkeyField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [recording, setRecording] = useState(false);
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      if (composing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") return setRecording(false);
      const c = chordOf(e);
      // A global shortcut needs a modifier, or it would swallow ordinary typing everywhere.
      if (!c || !c.includes("+")) return;
      onChange(c);
      setRecording(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, onChange]);
  return (
    <span className="hotkey">
      {recording ? <span className="key-recording">修飾キーと一緒に押してください…</span> : value ? <kbd className="big">{formatBinding(value)}</kbd> : <span className="set-desc">なし</span>}
      <button className="btn small" onClick={() => setRecording(!recording)}>{recording ? "キャンセル" : "変更"}</button>
      {value && !recording && <button className="btn small ghost" onClick={() => onChange("")}>なし</button>}
    </span>
  );
}

const MIGEMO_DICT_URL = "https://github.com/oguna/migemo-compact-dict-latest/releases/download/v0.2/migemo-compact-dict";

function MigemoRow() {
  const [s, set] = useSettings();
  const [st, setSt] = useState<{ installed: boolean; ready: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = () => void api.migemoStatus().then(setSt);
  useEffect(reload, []);
  /** Download it, or (when the network blocks that) load a copy saved with the browser. */
  const install = async (fromFile = false) => {
    let file: string | null = null;
    if (fromFile) {
      file = await openDialog({ title: "Migemo の辞書（migemo-compact-dict）を選択", multiple: false, directory: false });
      if (!file) return;
    }
    setBusy(true);
    try {
      await (file ? api.migemoInstallFile(file) : api.migemoInstall());
      useStore.getState().toast({ kind: "success", text: "Migemo の辞書を入れました" });
    } catch (e) {
      useStore.getState().toast({ kind: "error", text: String(e) });
    }
    setBusy(false);
    reload();
  };
  return (
    <Row
      label="Migemo（ローマ字で日本語を検索）"
      desc={st?.installed ? "「kaigi」で「会議資料」が見つかります。絞り込み（/）と高速検索で使えます" : "辞書（約 2MB・GPL）を GitHub からダウンロードして使います"}
    >
      <span className="hotkey">
        {st?.installed ? (
          <>
            <Toggle value={s.migemo} onChange={(v) => set({ migemo: v })} />
            <button className="btn small ghost" onClick={() => void api.migemoUninstall().then(reload)}>辞書を削除</button>
          </>
        ) : (
          <>
            <button className="btn small primary" disabled={busy} onClick={() => void install()}>{busy ? "読み込み中…" : "辞書をダウンロード"}</button>
            <button
              className="btn small ghost"
              disabled={busy}
              title="ダウンロードできないとき：ブラウザで辞書を保存して、そのファイルを選びます"
              onClick={() => void install(true)}
            >
              ファイルから読み込む…
            </button>
            <button
              className="btn small ghost"
              title="ブラウザで開くと辞書を保存できます"
              onClick={() => void api.clipWriteText(MIGEMO_DICT_URL).then(() => useStore.getState().toast({ kind: "info", text: "辞書の URL をコピーしました。ブラウザで開くと保存できます" }))}
            >
              URL をコピー
            </button>
          </>
        )}
      </span>
    </Row>
  );
}

function Features() {
  const [s, set] = useSettings();
  return (
    <>
      <h2>機能</h2>
      <p className="set-note">使わない機能はここでオフにできます。</p>
      <MigemoRow />
      <Row label="よく行くフォルダへジャンプ" desc={`開いたフォルダを回数と新しさで記録し、${formatBinding(bindingsOf("jump")[0] ?? "g j")} で名前の一部から飛べます（この PC にだけ保存）`}>
        <span className="hotkey">
          <Toggle value={s.frecency} onChange={(v) => set({ frecency: v })} />
          <button className="btn small ghost" onClick={() => { clearVisits(); useStore.getState().toast({ kind: "success", text: "記録を消しました" }); }}>記録を消す</button>
        </span>
      </Row>
      <Row label="タグ" desc={isMac ? "Finder と同じタグ。ファイル一覧の色の点とサイドバーの「タグ」" : "色ラベル（Folio 内で管理）。ファイル一覧の色の点とサイドバーの「タグ」"}>
        <Toggle value={s.showTags} onChange={(v) => set({ showTags: v })} />
      </Row>
      <Row label="サムネイル表示" desc={`${keyOf("view-grid")} で一覧とサムネイルを切り替え（写真・動画・PDF など）`}>
        <Toggle value={s.thumbnails} onChange={(v) => set({ thumbnails: v })} />
      </Row>
      <Row label="zip の中を見る" desc={`Enter で zip をフォルダのように開き、中身をコピーで取り出せます（${keyOf("zip-create")} で圧縮、${keyOf("zip-extract")} で展開）`}>
        <Toggle value={s.zipBrowse} onChange={(v) => set({ zipBrowse: v })} />
      </Row>
      <Row label="Git の状態" desc="フォルダが Git 管理下のとき、ブランチと変更のある項目を表示（git コマンドが必要）">
        <Toggle value={s.gitStatus} onChange={(v) => set({ gitStatus: v })} />
      </Row>
      <h2 className="sub">ほかのアプリとの連携</h2>
      <Row label="OS のクリップボードと連携" desc={`Folio でコピーしたファイルを ${isMac ? "Finder" : "エクスプローラー"}・メール・チャットに貼り付け、ほかのアプリでコピーしたファイルを Folio に貼り付け`}>
        <Toggle value={s.osClipboard} onChange={(v) => set({ osClipboard: v })} />
      </Row>
      <Row label="ほかのアプリへドラッグ" desc={`ファイルをウインドウの外までドラッグすると、ほかのアプリにドロップできます。${isMac ? "Finder" : "エクスプローラー"}へは、同じドライブなら移動・別のドライブならコピー（${isMac ? "Option でコピー・⌘ で移動" : "Ctrl でコピー・Shift で移動"}）`}>
        <Toggle value={s.dragOut} onChange={(v) => set({ dragOut: v })} />
      </Row>
      <h2 className="sub">ターミナル</h2>
      <Row label="内蔵ターミナル" desc={`${isMac ? "⌃`" : "Ctrl+`"} で表示 / 隠す、${isMac ? "⇧T" : "Shift+T"} で今のフォルダへ移動`}>
        <Toggle value={s.terminal} onChange={(v) => set({ terminal: v })} />
      </Row>
      <Row label="「ターミナルで実行」の実行先" desc="ランチャーの「> コマンド」とスクリプトの実行先。「>> コマンド」は終わったら閉じます">
        <select className="text-input small" value={s.shellTarget} onChange={(e) => set({ shellTarget: e.target.value as typeof s.shellTarget })}>
          <option value="internal">内蔵ターミナル</option>
          {isMac || !navigator.userAgent.includes("Windows") ? (
            <option value="system">{isMac ? "ターミナル.app" : "端末"}（新しいウインドウ）</option>
          ) : (
            <>
              <option value="cmd">コマンドプロンプト（新しいウインドウ）</option>
              <option value="powershell">PowerShell（新しいウインドウ）</option>
            </>
          )}
        </select>
      </Row>
    </>
  );
}

type Field<T> = { key: keyof T; label: string; width?: number; mono?: boolean; multiline?: boolean; check?: boolean };

/** A small table editor for lists of records (web searches, snippets, commands). */
function ListEditor<T extends object>({ items, fields, blank, onChange, addLabel }: { items: T[]; fields: Field<T>[]; blank: T; onChange: (v: T[]) => void; addLabel: string }) {
  const update = (i: number, k: keyof T, v: unknown) => onChange(items.map((it, j) => (j === i ? { ...it, [k]: v } : it)));
  return (
    <div className="list-editor">
      {items.map((it, i) => (
        <div key={i} className="list-editor-row">
          {fields.map((f) =>
            f.check ? (
              <label key={String(f.key)} className="check small">
                <input type="checkbox" checked={Boolean(it[f.key])} onChange={(e) => update(i, f.key, e.target.checked)} />
                {f.label}
              </label>
            ) : f.multiline ? (
              <textarea key={String(f.key)} className="text-input small multi" placeholder={f.label} value={String(it[f.key] ?? "")} spellCheck={false} onChange={(e) => update(i, f.key, e.target.value)} style={{ flex: f.width ? `0 0 ${f.width}px` : 1 }} />
            ) : (
              <input key={String(f.key)} className={`text-input small${f.mono ? "" : " sans"}`} placeholder={f.label} value={String(it[f.key] ?? "")} spellCheck={false} onChange={(e) => update(i, f.key, e.target.value)} style={{ flex: f.width ? `0 0 ${f.width}px` : 1 }} />
            ),
          )}
          <button className="btn small ghost" title="削除" onClick={() => onChange(items.filter((_, j) => j !== i))}>×</button>
        </div>
      ))}
      <button className="btn small" onClick={() => onChange([...items, { ...blank }])}>{addLabel}</button>
    </div>
  );
}

function WindowSnap() {
  const [s, set] = useSettings();
  const [trusted, setTrusted] = useState<boolean | null>(null);
  useEffect(() => {
    if (isMac) void api.winmgmtTrusted(false).then(setTrusted);
  }, []);
  return (
    <>
      <h2>ウインドウ整列</h2>
      <p className="set-note">
        ショートカットで、前面にあるほかのアプリのウインドウを画面の半分・1/3・四隅・最大化などに並べます（Rectangle / FancyZones のような機能）。ランチャーで「左半分」などと入力しても使えます。
      </p>
      <Row label="ウインドウ整列を使う" desc={import.meta.env.DEV ? "開発版ではショートカットを登録しません" : undefined}>
        <Toggle value={s.winSnap} onChange={(v) => set({ winSnap: v })} />
      </Row>
      {isMac && (
        <Row label="アクセシビリティの許可" desc="ほかのアプリのウインドウを動かすには、システム設定 → プライバシーとセキュリティ → アクセシビリティ で Folio をオンにします">
          {trusted ? (
            <span className="set-desc">許可されています</span>
          ) : (
            <button className="btn small primary" onClick={() => void api.winmgmtTrusted(true).then(setTrusted)}>許可を求める</button>
          )}
        </Row>
      )}
      {SNAP_ACTIONS.map(([id, label]) => (
        <Row key={id} label={label}>
          <HotkeyField value={s.winSnapKeys[id] ?? ""} onChange={(v) => set({ winSnapKeys: { ...s.winSnapKeys, [id]: v } })} />
        </Row>
      ))}
      <button className="btn small ghost" onClick={() => set({ winSnapKeys: DEFAULT_SNAP_KEYS })}>既定に戻す</button>
    </>
  );
}

function LauncherSettingsView() {
  const [s, set] = useSettings();
  const L = s.launcher;
  const setL = (p: Partial<typeof L>) => set({ launcher: { ...L, ...p } });
  return (
    <>
      <h2>ランチャー</h2>
      <p className="set-note">
        クイック検索のショートカット（{s.quickHotkey ? formatBinding(s.quickHotkey) : "未設定"}）で開くランチャーです。アプリ・ファイル・ブックマーク・計算・Web 検索・クリップボード履歴などを一か所から使えます。フォルダを選んで → か Tab で中に入って絞り込み（空欄で ← か Backspace を押すと戻る）、Shift+Tab で選んだ項目の操作の一覧、{isMac ? "⌘" : "Ctrl+"}F でファイル検索に切り替えます。
      </p>
      <Row label="ランチャーを使う" desc="オフにするとクイック検索はファイル検索だけになります">
        <Toggle value={L.enabled} onChange={(v) => setL({ enabled: v })} />
      </Row>
      <Row label="アプリ" desc={isMac ? "/Applications などのアプリ（日本語名でも英語名でも）" : "スタートメニューのアプリ"}>
        <Toggle value={L.apps} onChange={(v) => setL({ apps: v })} />
      </Row>
      <Row label="ファイル" desc="高速検索のインデックスから">
        <Toggle value={L.files} onChange={(v) => setL({ files: v })} />
      </Row>
      <Row label="ブラウザのブックマーク" desc={isMac ? "Chrome・Edge・Brave・Vivaldi・Arc（Safari はフルディスクアクセスが必要）" : "Chrome・Edge・Brave・Vivaldi"}>
        <Toggle value={L.bookmarks} onChange={(v) => setL({ bookmarks: v })} />
      </Row>
      <Row label="システム操作" desc="ロック、スリープ、ゴミ箱を空にする、ダークモード切り替え、再起動など">
        <Toggle value={L.system} onChange={(v) => setL({ system: v })} />
      </Row>
      <Row label="計算機" desc="「1+2*3」や「=sqrt(2)」で計算、Enter で結果をコピー">
        <Toggle value={L.calculator} onChange={(v) => setL({ calculator: v })} />
      </Row>
      <Row label="クリップボード履歴" desc="「cb」で一覧。テキストだけを最大 300 件、この PC にだけ保存。パスワード管理アプリがコピーしたものは記録しません">
        <span className="hotkey">
          <Toggle value={L.clipboard} onChange={(v) => setL({ clipboard: v })} />
          <button className="btn small ghost" onClick={() => void api.clipRemove(null).then(() => useStore.getState().toast({ kind: "success", text: "クリップボード履歴を消しました" }))}>履歴を消す</button>
        </span>
      </Row>

      <h2 className="sub">Web 検索</h2>
      <p className="set-note">「キーワード 検索語」で検索します（例: g 東京 天気）。URL の {"{q}"} が検索語に置き換わります。</p>
      <ListEditor
        items={L.webSearches}
        fields={[
          { key: "keyword", label: "キーワード", width: 80, mono: true },
          { key: "name", label: "名前", width: 140 },
          { key: "url", label: "URL（{q} が検索語）", mono: true },
        ]}
        blank={{ keyword: "", name: "", url: "https://" }}
        onChange={(v) => setL({ webSearches: v })}
        addLabel="Web 検索を追加"
      />

      <h2 className="sub">スニペット</h2>
      <p className="set-note">
        キーワードを入力して Enter でコピーします（「sn」で一覧）。{"{date}"}・{"{date:yyyy-MM-dd HH:mm}"}・{"{date:ddd}"}（曜日）・{"{clipboard}"} が使えます。
      </p>
      <ListEditor
        items={L.snippets}
        fields={[
          { key: "keyword", label: "キーワード", width: 80, mono: true },
          { key: "name", label: "名前", width: 140 },
          { key: "text", label: "内容", multiline: true },
        ]}
        blank={{ keyword: "", name: "", text: "" }}
        onChange={(v) => setL({ snippets: v })}
        addLabel="スニペットを追加"
      />

      <h2 className="sub">コマンド</h2>
      <p className="set-note">
        よく使うコマンドを名前で実行します。{"{q}"} はキーワードの後に入力した文字に置き換わります（例: キーワード「ip」、コマンド「curl -s ifconfig.me」）。
      </p>
      <ListEditor
        items={L.scripts}
        fields={[
          { key: "name", label: "名前", width: 140 },
          { key: "keyword", label: "キーワード", width: 80, mono: true },
          { key: "command", label: "コマンド", mono: true },
          { key: "terminal", label: "ターミナルで", check: true },
          { key: "showOutput", label: "結果を表示", check: true },
        ]}
        blank={{ name: "", keyword: "", command: "", terminal: false, showOutput: true }}
        onChange={(v) => setL({ scripts: v })}
        addLabel="コマンドを追加"
      />
    </>
  );
}

const COLOR_BY: [ColorRule["by"], string, string][] = [
  ["ext", "拡張子が", "例: pdf docx"],
  ["name", "名前に含む", "例: 至急 最終"],
  ["newer", "更新が新しい（日以内）", "例: 1"],
  ["older", "更新が古い（日より前）", "例: 365"],
  ["larger", "大きい（MB 以上）", "例: 100"],
  ["folder", "フォルダ", ""],
];

/** Ready-made colours, or any other by its code or from the system's own colour chooser. */
function ColorChoice({ value, onChange }: { value: string; onChange: (c: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  return (
    <div className="color-choice">
      <div className="swatches">
        {NAME_COLORS.map((c) => <button key={c} className={value === c ? "on" : ""} style={{ background: c }} title={c} onClick={() => onChange(c)} />)}
      </div>
      <label className="color-any" title="好きな色を選ぶ">
        <input type="color" value={value} onChange={(e) => onChange(e.target.value)} />
        好きな色…
      </label>
      <input
        className="text-input small"
        value={text}
        spellCheck={false}
        placeholder="#ff8800"
        onChange={(e) => {
          setText(e.target.value);
          // (Three digits only once it is left: they may be the start of six.)
          const c = e.target.value.replace("#", "").trim().length === 6 ? parseColor(e.target.value) : null;
          if (c) onChange(c);
        }}
        onBlur={() => {
          const c = parseColor(text);
          if (c) onChange(c);
          setText(c ?? value);
        }}
      />
    </div>
  );
}

/** Names coloured by rule. */
function ColorRules({ rules, onChange }: { rules: ColorRule[]; onChange: (r: ColorRule[]) => void }) {
  /** The rule whose colours are open. */
  const [open, setOpen] = useState<number | null>(null);
  const patch = (i: number, p: Partial<ColorRule>) => onChange(rules.map((r, j) => (j === i ? { ...r, ...p } : r)));
  return (
    <>
      <Row label="名前の色分け" desc="条件に合う項目の名前に色を付けます。いくつか当てはまるときは、上のものを使います">
        <button className="btn small" onClick={() => onChange([...rules, { by: rules.length ? "ext" : "newer", value: rules.length ? "" : "1", color: NAME_COLORS[[6, 4, 2, 0, 8, 1, 5, 9][rules.length % 8]] }])}>条件を追加</button>
      </Row>
      {rules.map((r, i) => (
        <div key={i} className="color-rule tinted" style={{ "--tint": r.color } as React.CSSProperties}>
          <select className="text-input small" value={r.by} onChange={(e) => patch(i, { by: e.target.value as ColorRule["by"], value: "" })}>
            {COLOR_BY.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <input className="text-input small sans" disabled={r.by === "folder"} placeholder={COLOR_BY.find(([k]) => k === r.by)?.[2]} value={r.value} spellCheck={false} onChange={(e) => patch(i, { value: e.target.value })} />
          <button className="color-now" title="色を選ぶ" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}>
            <span style={{ background: r.color }} />
            見本.txt
          </button>
          <button className="btn small ghost" title="上へ" disabled={!i} onClick={() => { setOpen(null); onChange(rules.map((x, j) => (j === i - 1 ? r : j === i ? rules[i - 1] : x))); }}>↑</button>
          <button className="btn small ghost" title="削除" onClick={() => { setOpen(null); onChange(rules.filter((_, j) => j !== i)); }}>×</button>
          {open === i && <ColorChoice value={r.color} onChange={(color) => patch(i, { color })} />}
        </div>
      ))}
    </>
  );
}

const RUN_LABELS: [UserCommand["run"], string][] = [["background", "裏で実行"], ["output", "結果を表示"], ["terminal", "ターミナルで実行"]];
const COMMAND_EXAMPLES: Omit<UserCommand, "id">[] = [
  { name: "VS Code で開く", command: "code {files}", exts: "", run: "background" },
  { name: "VS Code で 2 つを比較", command: "code --diff {files}", exts: "", run: "background" },
  { name: "動画を mp4 に変換", command: "ffmpeg -i {file} {stem}.mp4", exts: "mov mkv avi webm", run: "terminal" },
  isMac
    ? { name: "行数を数える", command: "wc -l {files}", exts: "", run: "output" }
    : { name: "WinMerge で反対側と比較", command: '"C:\\Program Files\\WinMerge\\WinMergeU.exe" {dir} {other}', exts: "", run: "background" },
];

function OwnCommands() {
  const [s, set] = useSettings();
  const list = s.userCommands;
  const patch = (id: string, p: Partial<UserCommand>) => set({ userCommands: list.map((c) => (c.id === id ? { ...c, ...p } : c)) });
  const add = (c: Omit<UserCommand, "id">) => set({ userCommands: [...list, { ...c, id: crypto.randomUUID().slice(0, 8) }] });
  const unused = COMMAND_EXAMPLES.filter((e) => !list.some((c) => c.name === e.name));
  return (
    <>
      <h2>自分のコマンド</h2>
      <p className="set-note">
        選んだファイルをほかのツールに渡します。右クリックメニューとコマンドパレットに並び、キーも割り当てられます。パスは自動で引用符に入るので、自分で囲む必要はありません。
      </p>
      <p className="set-note">
        <code>{"{files}"}</code> 選んだものすべて ・ <code>{"{file}"}</code> 1 つずつ（選んだ数だけ実行） ・ <code>{"{dir}"}</code> 今のフォルダ ・ <code>{"{other}"}</code> 反対側のペインのフォルダ ・ <code>{"{name}"}</code> <code>{"{stem}"}</code> <code>{"{ext}"}</code> 名前・拡張子を除いた名前・拡張子 ・ <code>{"{input}"}</code> 実行するときに入力
      </p>
      {list.map((c) => {
        const keys = bindingsOf(userCommandId(c));
        return (
          <div key={c.id} className="own-command">
            <input className="text-input small sans" placeholder="名前" value={c.name} onChange={(e) => patch(c.id, { name: e.target.value })} />
            <input className="text-input small sans" placeholder="拡張子（空欄ですべて）" title="例: jpg png。このファイルを選んだときだけメニューに出ます" value={c.exts} spellCheck={false} onChange={(e) => patch(c.id, { exts: e.target.value })} />
            <select className="text-input small" value={c.run} onChange={(e) => patch(c.id, { run: e.target.value as UserCommand["run"] })}>
              {RUN_LABELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <button className="btn small ghost" title="削除" onClick={() => set({ userCommands: list.filter((x) => x.id !== c.id), keymap: Object.fromEntries(Object.entries(s.keymap).filter(([k]) => k !== userCommandId(c))) })}>×</button>
            <input className="text-input small wide-field" placeholder="コマンド（例: code {files}）" value={c.command} spellCheck={false} onChange={(e) => patch(c.id, { command: e.target.value })} />
            <div className="own-foot">
              キー: {keys.length ? keys.map((k) => <kbd key={k}>{formatBinding(k)}</kbd>) : "なし"}
              <button className="btn small" disabled={!c.name.trim() || !c.command.trim()} onClick={() => { keysFor = c.name; useStore.getState().set({ settingsOpen: "keys" }); }}>キーを割り当て…</button>
            </div>
          </div>
        );
      })}
      <button className="btn small" onClick={() => add({ name: "", command: "", exts: "", run: "background" })}>コマンドを追加</button>
      {unused.length > 0 && (
        <>
          <h2 className="sub">例から追加</h2>
          {unused.map((e) => (
            <Row key={e.name} label={e.name} desc={e.command}>
              <button className="btn small" onClick={() => add(e)}>追加</button>
            </Row>
          ))}
        </>
      )}
    </>
  );
}

function Gestures() {
  const [s, set] = useSettings();
  const [draft, setDraft] = useState("");
  const [cmd, setCmd] = useState("back");
  const entries = Object.entries(s.gestures).sort(([a], [b]) => a.length - b.length || a.localeCompare(b));
  const add = (g: string) => {
    if (!draft) return;
    set({ gestures: { ...s.gestures, [draft]: g } });
    setDraft("");
  };
  return (
    <>
      <h2>マウスジェスチャー</h2>
      <p className="set-note">
        ファイル一覧の上で<strong>右ボタンを押したまま</strong>動かして離すと、コマンドを実行します。動かさずに右クリックすれば、いつも通りメニューが出ます。
      </p>
      <Row label="マウスジェスチャーを使う">
        <Toggle value={s.gesturesEnabled} onChange={(v) => set({ gesturesEnabled: v })} />
      </Row>
      <div className="gesture-list">
        {entries.map(([g, id]) => (
          <div key={g} className="gesture-row">
            <span className="gesture-arrows">{gestureLabel(g)}</span>
            <select className="text-input small" value={id} onChange={(e) => set({ gestures: { ...s.gestures, [g]: e.target.value } })}>
              {allCommands().map((c) => (
                <option key={c.id} value={c.id}>{c.category} › {c.title}</option>
              ))}
            </select>
            <button
              className="btn small ghost"
              onClick={() => {
                const next = { ...s.gestures };
                delete next[g];
                set({ gestures: next });
              }}
            >
              削除
            </button>
          </div>
        ))}
      </div>
      <h2 className="sub">ジェスチャーを追加</h2>
      <div className="gesture-add">
        <span className="gesture-pad">
          {(["U", "D", "L", "R"] as const).map((d) => (
            <button key={d} className="btn small" onClick={() => setDraft((v) => (v.endsWith(d) || v.length >= 4 ? v : v + d))}>{gestureLabel(d)}</button>
          ))}
        </span>
        <span className={`gesture-arrows draft${draft ? "" : " hint"}`}>{draft ? gestureLabel(draft) : "矢印を押して形を作る"}</span>
        {draft && <button className="btn small ghost" onClick={() => setDraft("")}>やり直す</button>}
        <select className="text-input small" value={cmd} onChange={(e) => setCmd(e.target.value)}>
          {allCommands().map((c) => (
            <option key={c.id} value={c.id}>{c.category} › {c.title}</option>
          ))}
        </select>
        <button className="btn small primary" disabled={!draft} onClick={() => add(cmd)}>
          {draft && s.gestures[draft] ? "置き換える" : "追加"}
        </button>
      </div>
      <div style={{ marginTop: 16 }}>
        <button className="btn small ghost" onClick={() => set({ gestures: DEFAULT_GESTURES })}>既定に戻す</button>
      </div>
    </>
  );
}

function Resident() {
  const [s, set] = useSettings();
  const [autostart, setAutostart] = useState(false);
  useEffect(() => {
    void autostartIsOn().then(setAutostart).catch(() => {});
  }, []);
  const toggleAutostart = async (v: boolean) => {
    try {
      await (v ? autostartOn() : autostartOff());
      setAutostart(v);
    } catch (e) {
      useStore.getState().toast({ kind: "error", text: String(e) });
    }
  };
  const dev = import.meta.env.DEV;
  return (
    <>
      <h2>常駐・クイック検索</h2>
      <p className="set-note">
        Folio を{isMac ? "メニューバー" : "タスクトレイ"}に常駐させると、どのアプリを使っていてもショートカット一つで検索窓を呼び出せます。
        検索インデックスも作られたままなので、すぐに結果が出ます。
      </p>
      <Row label="クイック検索のショートカット" desc={dev ? "開発版では登録しません（インストール版と重ならないように）" : "どのアプリからでも検索窓を開きます"}>
        <HotkeyField value={s.quickHotkey} onChange={(v) => set({ quickHotkey: v })} />
      </Row>
      <Row label="ウインドウを閉じても常駐する" desc={`閉じても${isMac ? "メニューバー" : "タスクトレイ"}に残ります。完全に終了するには${isMac ? " ⌘Q か" : ""}アイコンのメニューから「終了」`}>
        <Toggle value={s.resident} onChange={(v) => set({ resident: v })} />
      </Row>
      <Row label="ログイン時に起動" desc={dev ? "開発版では設定できません" : "ウインドウは開かずに裏で起動し、検索の準備をしておきます"}>
        <Toggle value={autostart} onChange={(v) => !dev && void toggleAutostart(v)} />
      </Row>
    </>
  );
}

function SearchSettings() {
  const [s, set] = useSettings();
  const [status, setStatus] = useState<{ indexed: number; building: boolean; roots: string[] } | null>(null);
  const [excludes, setExcludes] = useState(s.searchExcludes.join(", "));
  useEffect(() => {
    const tick = () => void api.searchStatus().then(setStatus);
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, []);
  const roots = s.searchRoots;
  const addCurrent = () => {
    const p = useStore.getState().tab().path;
    if (!roots.includes(p)) set({ searchRoots: [...(roots.length ? roots : status?.roots ?? []), p] });
  };
  return (
    <>
      <h2>検索</h2>
      <p className="set-note">
        <kbd>{formatBinding(bindingsOf("search")[0] ?? "mod+f")}</kbd> で、対象フォルダ内のすべてのファイル名・フォルダ名から瞬時に検索できます（Everything 方式）。
        名前の一覧はメモリ上に作られ、ファイルの追加・削除・名前変更は自動で反映されます。
      </p>
      <Row label="検索インデックスを使う" desc={status ? (status.building ? `作成中… ${status.indexed.toLocaleString()} 件` : `${status.indexed.toLocaleString()} 件を登録済み`) : ""}>
        <Toggle value={s.searchEnabled} onChange={(v) => set({ searchEnabled: v })} />
      </Row>
      <div className="set-row column">
        <div className="set-label">
          <div>対象フォルダ</div>
          <div className="set-desc">ドライブ全体（例: {isMac ? "/" : "C:\\ や D:\\"}）も指定できます。NAS を含めると作成に時間がかかります。</div>
        </div>
        {(roots.length ? roots : status?.roots ?? []).map((r) => (
          <div key={r} className="list-row">
            <div className="list-main">{r}{!roots.length && <span className="set-desc"> （既定）</span>}</div>
            <button
              className="btn small danger"
              onClick={() => set({ searchRoots: (roots.length ? roots : status?.roots ?? []).filter((x) => x !== r) })}
            >
              外す
            </button>
          </div>
        ))}
        <div className="keys-toolbar">
          <button className="btn" onClick={addCurrent}>今開いているフォルダを追加</button>
          {roots.length > 0 && <button className="btn ghost" onClick={() => set({ searchRoots: [] })}>既定に戻す</button>}
        </div>
      </div>
      <Row label="隠しファイルも対象にする">
        <Toggle value={s.searchHidden} onChange={(v) => set({ searchHidden: v })} />
      </Row>
      <div className="set-row column">
        <div className="set-label">
          <div>除外するフォルダ名</div>
          <div className="set-desc">カンマ区切り。この名前のフォルダの中は登録しません</div>
        </div>
        <input
          className="text-input"
          value={excludes}
          onChange={(e) => setExcludes(e.target.value)}
          onBlur={() => set({ searchExcludes: excludes.split(",").map((x) => x.trim()).filter(Boolean) })}
        />
      </div>
      <h2 className="sub">Grep（ファイルの内容の検索）</h2>
      <div className="set-row column">
        <div className="set-label">
          <div>結果を開くエディタ</div>
          <div className="set-desc">Enter で該当行を開きます。コマンドの {"{path}"} がファイル、{"{line}"} が行番号に置き換わります</div>
        </div>
        <div className="presets">
          {EDITOR_PRESETS.map((p) => (
            <button key={p.label} className={`btn small${s.editorCommand === p.cmd ? " primary" : ""}`} onClick={() => set({ editorCommand: p.cmd })}>
              {p.label}
            </button>
          ))}
        </div>
        <input className="text-input" value={s.editorCommand} placeholder="既定のアプリで開く" spellCheck={false} onChange={(e) => set({ editorCommand: e.target.value })} />
      </div>
      <div className="set-row column">
        <div className="set-label">
          <div>既定のファイル指定</div>
          <div className="set-desc">例: *.txt;*.md;*.c;*.h （空ならすべてのファイル）</div>
        </div>
        <input className="text-input" value={s.grepInclude} spellCheck={false} onChange={(e) => set({ grepInclude: e.target.value })} />
      </div>
    </>
  );
}

function Favorites() {
  const favorites = useStore((s) => s.settings.favorites);
  return (
    <>
      <h2>お気に入り</h2>
      <p className="set-note">
        フォルダを選んで <kbd>b</kbd>、右クリック →「お気に入りに追加」、またはサイドバーへドラッグで追加できます。サイドバー上でドラッグすると並べ替えられ、フォルダの上に落とすとそのフォルダに入ります。見出しの「＋」でフォルダを作れます。
      </p>
      {favorites.length === 0 && <div className="set-empty">まだありません</div>}
      {favorites.map((f, i) => (
        <div key={f.path} className="list-row">
          <div className="list-main">
            <div>{f.name}</div>
            <div className="set-desc">{f.group ? `${f.group.replace(/\//g, " › ")} ・ ` : ""}{f.path}</div>
          </div>
          <button className="btn small" onClick={(e) => A.pickFavoriteGroup(f.path, e.clientX, e.clientY)}>フォルダ</button>
          <button className="btn small" disabled={i === 0} onClick={() => A.moveFavorite(i, i - 1)}>↑</button>
          <button className="btn small" disabled={i === favorites.length - 1} onClick={() => A.moveFavorite(i, i + 2)}>↓</button>
          <button className="btn small" onClick={() => A.renameFavorite(f.path)}>名前</button>
          <button className="btn small danger" onClick={() => A.removeFavorite(f.path)}>削除</button>
        </div>
      ))}
    </>
  );
}

function Rules() {
  const rules = useStore((s) => s.settings.rules);
  const interval = useStore((s) => s.settings.rulesInterval);
  const save = (next: Rule[]) => useStore.getState().updateSettings(() => ({ rules: next }));
  const patch = (id: string, p: Partial<Rule>) => save(rules.map((r) => (r.id === id ? { ...r, ...p } : r)));
  const pick = async (r: Rule, key: "folder" | "target") => {
    const dir = await openDialog({ directory: true, defaultPath: r.folder || undefined });
    if (typeof dir === "string") patch(r.id, { [key]: dir });
  };
  const add = () => {
    const r = newRule();
    const here = useStore.getState().tab().path;
    if (!here.startsWith("folio://")) r.folder = here;
    save([...rules, r]);
  };
  return (
    <>
      <h2>整理ルール</h2>
      <p className="set-note">
        フォルダに入ったファイルを、条件に合わせて移動・ゴミ箱・タグ付けします。実行前に一覧で確認でき、「元に戻す」でまとめて戻せます。
        1 つのファイルには、上にあるルールが先に当てはまります。
      </p>
      <Row label="自動実行の間隔" desc="「自動」にしたルールを、Folio を開いている間この間隔で実行します（起動の数分後にも 1 回実行します）">
        <select className="text-input small" value={interval} onChange={(e) => useStore.getState().updateSettings(() => ({ rulesInterval: Number(e.target.value) }))}>
          {RULE_INTERVALS.some(([m]) => m === interval) ? null : <option value={interval}>{intervalLabel(interval)}</option>}
          {RULE_INTERVALS.map(([m, label]) => <option key={m} value={m}>{label}ごと</option>)}
        </select>
      </Row>
      <div className="keys-toolbar">
        <button className="btn primary" onClick={add}>ルールを追加</button>
        <button className="btn" disabled={!rules.some((r) => r.enabled)} onClick={() => void previewRules()}>すべて実行…</button>
      </div>
      {rules.length === 0 && <div className="set-empty">ルールはまだありません。例: 「ダウンロードの PDF を 書類/PDF へ」「30 日以上前の .tmp をゴミ箱へ」</div>}
      {rules.map((r, i) => (
        <div key={r.id} className={`rule-card${r.enabled ? "" : " off"}`}>
          <div className="rule-head">
            <Toggle value={r.enabled} onChange={(v) => patch(r.id, { enabled: v })} />
            <input className="text-input rule-title" value={r.name} onChange={(e) => patch(r.id, { name: e.target.value })} />
            <button className="btn small" disabled={i === 0} title="上へ" onClick={() => save([...rules.slice(0, i - 1), r, rules[i - 1], ...rules.slice(i + 1)])}>↑</button>
            <button className="btn small" onClick={() => void previewRules(r.id)}>実行…</button>
            <button className="btn small danger" onClick={() => save(rules.filter((x) => x.id !== r.id))}>削除</button>
          </div>
          <div className="rule-grid">
            <span>対象フォルダ</span>
            <div className="rule-path">
              <input className="text-input" placeholder="/Users/…/Downloads" value={r.folder} onChange={(e) => patch(r.id, { folder: e.target.value })} />
              <button className="btn small" onClick={() => void pick(r, "folder")}>選ぶ…</button>
            </div>
            <span>拡張子</span>
            <input className="text-input" placeholder="pdf docx（空欄ならすべて）" value={r.exts} onChange={(e) => patch(r.id, { exts: e.target.value })} />
            <span>名前</span>
            <input className="text-input" placeholder="含む文字、または *.tmp のような形（空欄ならすべて）" value={r.pattern} onChange={(e) => patch(r.id, { pattern: e.target.value })} />
            <span>古さ</span>
            <label className="rule-days">
              <input className="text-input" type="number" min={0} value={r.olderDays} onChange={(e) => patch(r.id, { olderDays: Math.max(0, Number(e.target.value) || 0) })} />
              日以上 更新がないもの（0 なら問わない）
            </label>
            <span>すること</span>
            <Segments<Rule["action"]>
              value={r.action}
              options={[["move", "移動"], ["tag", "タグを付ける"], ["trash", "ゴミ箱に入れる"]]}
              onChange={(v) => patch(r.id, { action: v, auto: v === "trash" ? false : r.auto })}
            />
            {r.action === "move" && (
              <>
                <span>移動先</span>
                <div className="rule-path">
                  <input className="text-input" placeholder="PDF、{yyyy}-{mm}、または絶対パス" value={r.target} onChange={(e) => patch(r.id, { target: e.target.value })} />
                  <button className="btn small" onClick={() => void pick(r, "target")}>選ぶ…</button>
                </div>
                <span />
                <span className="set-desc">フォルダ名だけなら対象フォルダの中に作ります。{"{yyyy}"} {"{mm}"} {"{dd}"} は更新日、{"{ext}"} は拡張子になります。</span>
              </>
            )}
            {r.action === "tag" && (
              <>
                <span>タグ</span>
                <input className="text-input" list="rule-tags" placeholder="タグの名前" value={r.tag} onChange={(e) => patch(r.id, { tag: e.target.value })} />
              </>
            )}
            <span>自動</span>
            <label className="check">
              <input
                type="checkbox"
                checked={r.auto}
                onChange={(e) => (e.target.checked && r.action === "trash" ? void enableAutoTrash(r) : patch(r.id, { auto: e.target.checked }))}
              />
              確認せずに {intervalLabel(interval)}ごとに実行する
              {r.action === "trash" && `（オンにするとき、今当てはまるファイルを一度確認します。一度に ${AUTO_TRASH_LIMIT} 個を超えるときも確認します）`}
            </label>
          </div>
        </div>
      ))}
      <datalist id="rule-tags">
        {useStore.getState().settings.tagDefs.map((t) => <option key={t.name} value={t.name} />)}
      </datalist>
    </>
  );
}

function Network() {
  const servers = useStore((s) => s.settings.servers);
  return (
    <>
      <h2>ネットワーク</h2>
      <p className="set-note">
        NAS やファイルサーバを登録すると、サイドバーの「ネットワーク」からワンクリックで接続できます。並び順は、↑ ↓ かドラッグで変えられます。
        同じネットワーク内で見つかったサーバは、サイドバーに薄い色で自動表示されます。
        {isMac ? " OS の「サーバへ接続」でマウント済みのものは「場所」に表示されます。" : " ネットワークドライブ（Z: など）は「場所」に表示されます。"}
      </p>
      <div className="keys-toolbar">
        <button className="btn primary" onClick={() => A.connectDialog()}>サーバへ接続…</button>
      </div>
      {servers.length === 0 && <div className="set-empty">登録済みのサーバはありません</div>}
      {servers.map((s, i) => (
        <div
          key={s.url}
          className="list-row server-row"
          data-drop="server"
          data-index={i}
          title="ドラッグで並べ替え"
          onMouseDown={(e) => !(e.target as HTMLElement).closest("button") && beginDrag(e, () => ({ kind: "server", index: i, label: s.name }))}
        >
          <span className="drag-grip" aria-hidden>⠿</span>
          <div className="list-main">
            <div>{s.name}</div>
            <div className="set-desc">{s.url}</div>
          </div>
          <button className="icon-btn" disabled={i === 0} title="上へ" onClick={() => A.moveServer(i, i - 1)}>↑</button>
          <button className="icon-btn" disabled={i === servers.length - 1} title="下へ" onClick={() => A.moveServer(i, i + 2)}>↓</button>
          <button className="btn small" onClick={() => A.renameServer(s.url)}>名前…</button>
          <button className="btn small" onClick={() => A.connectDialog(s.url, s.url)}>アドレス…</button>
          <button className="btn small" onClick={() => void A.connectTo(s.url)}>接続</button>
          <button className="btn small danger" onClick={() => A.removeServer(s.url)}>削除</button>
        </div>
      ))}
      <Row label="接続が切れたとき" desc="タブはそのフォルダのまま待機し、最後の内容を表示します。接続が戻ると自動で再表示します（「再接続」ボタンでもすぐに復帰できます）">
        <span className="set-desc">自動</span>
      </Row>
    </>
  );
}

function About() {
  const [version, setVersion] = useState("");
  const [dir, setDir] = useState("");
  useEffect(() => {
    void getVersion().then(setVersion);
    void api.configDir().then(setDir);
  }, []);
  return (
    <>
      <h2>情報</h2>
      <div className="about">
        <img className="brand-mark big" src={logo} alt="" draggable={false} />
        <div>
          <div className="about-name">Folio {import.meta.env.DEV && <span className="dev-badge">DEV</span>}</div>
          <div className="set-desc">バージョン {version}</div>
        </div>
      </div>
      <Row label="アップデート" desc="GitHub Releases から最新版を確認します">
        <button className="btn" onClick={() => void checkForUpdate(true)}>今すぐ確認</button>
      </Row>
      <Row label="設定の書き出し・読み込み" desc="ほかの PC へ同じ設定を持っていけます（お気に入り・キー割り当て・ランチャー・ルールなど。NAS の接続先の記録は含みません）">
        <span className="hotkey">
          <button className="btn" onClick={() => void exportSettings()}>書き出す…</button>
          <button className="btn" onClick={() => void importSettings()}>読み込む…</button>
        </span>
      </Row>
      <Row label="設定の保存場所" desc={dir}>
        <button className="btn" onClick={() => void api.openPath(dir)}>開く</button>
      </Row>
    </>
  );
}

async function exportSettings() {
  const st = useStore.getState();
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  const path = await saveDialog({ defaultPath: `folio-settings-${stamp}.json`, filters: [{ name: "Folio の設定", extensions: ["json"] }] });
  if (!path) return;
  const { remotes: _machineSpecific, ...settings } = st.settings;
  try {
    await api.writeTextFile(path, JSON.stringify({ app: "folio", format: 1, settings }, null, 2));
    st.toast({ kind: "success", text: "設定を書き出しました" });
  } catch (e) {
    st.toast({ kind: "error", text: String(e) });
  }
}

async function importSettings() {
  const st = useStore.getState();
  const path = await openDialog({ multiple: false, directory: false, filters: [{ name: "Folio の設定", extensions: ["json"] }] });
  if (!path || Array.isArray(path)) return;
  let data: { app?: string; settings?: Partial<SettingsT> };
  try {
    data = JSON.parse(await api.readTextFile(path));
  } catch (e) {
    return void st.toast({ kind: "error", text: `読み込めません: ${String(e)}` });
  }
  if (data?.app !== "folio" || typeof data.settings !== "object") return void st.toast({ kind: "error", text: "Folio の設定ファイルではありません" });
  st.set({
    dialog: {
      title: "設定を読み込みますか？",
      message: "今の設定は、読み込んだ設定で置き換わります。",
      confirmLabel: "読み込む",
      onConfirm: () => {
        const next = mergeSettings({ ...data.settings, remotes: useStore.getState().settings.remotes });
        useStore.getState().updateSettings(next);
        useStore.getState().toast({ kind: "success", text: "設定を読み込みました" });
      },
    },
  });
}
