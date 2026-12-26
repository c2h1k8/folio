/**
 * "?": every shortcut at a glance, over the window. Type to narrow it down; Esc, "?" or a click
 * outside closes it. Changing keys stays in the settings.
 */
import { useEffect, useMemo, useState } from "react";
import { allCommands, bindingsOf, formatBinding } from "../commands";
import { composing, isMac } from "../platform";
import { useStore } from "../store";

export function KeySheet() {
  const open = useStore((s) => s.keysOpen);
  const keymap = useStore((s) => s.settings.keymap);
  const [q, setQ] = useState("");
  /** "command": by category, as in the menus. "key": by key, to see what a key does (and what is free). */
  const [mode, setMode] = useState<"command" | "key">(() => (localStorage.getItem("folio.keysheetMode") === "key" ? "key" : "command"));
  const switchMode = (m: "command" | "key") => {
    setMode(m);
    localStorage.setItem("folio.keysheetMode", m);
  };

  useEffect(() => {
    if (open) setQ("");
  }, [open]);

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const m = new Map<string, { id: string; title: string; keys: string[] }[]>();
    for (const c of allCommands()) {
      const keys = bindingsOf(c.id).map(formatBinding);
      if (!keys.length) continue;
      if (needle && !`${c.title} ${c.category} ${keys.join(" ")}`.toLowerCase().includes(needle)) continue;
      m.set(c.category, [...(m.get(c.category) ?? []), { id: c.id, title: c.title, keys }]);
    }
    return [...m];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, keymap, open]);

  const byKey = useMemo(() => (mode === "key" ? keyGroups(q) : []), [mode, q, keymap, open]);

  if (!open) return null;
  const close = () => useStore.getState().set({ keysOpen: false });
  const toSettings = () => useStore.getState().set({ keysOpen: false, settingsOpen: "keys" });

  return (
    <div className="overlay center" onMouseDown={close}>
      <div className="keysheet" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => !composing(e) && e.key === "Escape" && close()}>
        <div className="keysheet-head">
          <span className="keysheet-title">キーボードショートカット</span>
          <input
            autoFocus
            className="text-input keysheet-search"
            placeholder="絞り込み（操作名やキー）"
            value={q}
            spellCheck={false}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (composing(e)) return;
              if (e.key === "?" && !q) {
                e.preventDefault();
                close();
              }
            }}
          />
          <div className="segments small">
            <button className={mode === "command" ? "on" : ""} onClick={() => switchMode("command")}>操作ごと</button>
            <button className={mode === "key" ? "on" : ""} onClick={() => switchMode("key")}>キーごと</button>
          </div>
          <button className="btn small ghost" onClick={toSettings}>キーを変更…</button>
        </div>
        {mode === "key" ? (
          <div className="keysheet-body">
            {byKey.map((g) => (
              <section key={g.label} className="keysheet-group">
                <h3>{g.label}</h3>
                {g.rows.map((r) => (
                  <div key={r.binding + r.id} className={`keysheet-row bykey${r.id ? "" : " free"}${r.id === "prefix" ? " prefix" : ""}`}>
                    <span className="keysheet-keys">
                      <kbd>{formatBinding(r.binding)}</kbd>
                    </span>
                    <span className="keysheet-name">{r.title}</span>
                  </div>
                ))}
              </section>
            ))}
            {byKey.length === 0 && <div className="palette-empty">「{q}」に合うショートカットはありません</div>}
          </div>
        ) : (
        <div className="keysheet-body">
          {groups.map(([cat, list]) => (
            <section key={cat} className="keysheet-group">
              <h3>{cat}</h3>
              {list.map((c) => (
                <div key={c.id} className="keysheet-row">
                  <span className="keysheet-name">{c.title}</span>
                  <span className="keysheet-keys">
                    {c.keys.map((k) => (
                      <kbd key={k}>{k}</kbd>
                    ))}
                  </span>
                </div>
              ))}
            </section>
          ))}
          {groups.length === 0 && <div className="palette-empty">「{q}」に合うショートカットはありません</div>}
        </div>
        )}
        <div className="palette-foot">
          <kbd>Esc</kbd> または <kbd>?</kbd> で閉じる ・ 連続キー（<kbd>g</kbd> <kbd>g</kbd> など）は続けて押します
        </div>
      </div>
    </div>
  );
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const SPECIAL = new Set(["enter", "escape", "tab", "space", "backspace", "delete", "up", "down", "left", "right", "home", "end", "pageup", "pagedown"]);

/**
 * Every binding, grouped by the kind of key and sorted by key. Letters and digits alone, and with
 * ⌘ / Ctrl, are all listed: the free ones with no name (id ""), to see what can still be used.
 */
function keyGroups(q: string) {
  const needle = q.trim().toLowerCase();
  const all = allCommands().flatMap((c) => bindingsOf(c.id).map((binding) => ({ binding, id: c.id, title: c.title })));
  const groupOf = (b: string): [number, string] => {
    const [first, ...rest] = b.split(" ");
    if (rest.length) return [1, `${formatBinding(first)} で始まる連続キー`];
    const parts = first.split("+");
    const key = parts.pop()!;
    if (parts.includes("mod")) return [4, isMac ? "⌘ との組み合わせ" : "Ctrl との組み合わせ"];
    if (parts.includes("alt")) return [5, isMac ? "⌥ との組み合わせ" : "Alt との組み合わせ"];
    if (parts.includes("ctrl") || parts.includes("meta")) return [6, isMac ? "⌃ との組み合わせ" : "Win キーとの組み合わせ"];
    if (parts.includes("shift")) return [3, "Shift との組み合わせ"];
    if (SPECIAL.has(key) || /^f\d+$/.test(key)) return [2, "特殊キー・ファンクションキー"];
    return [0, "1 文字のキー"];
  };
  const m = new Map<string, { order: number; label: string; rows: typeof all }>();
  for (const r of all) {
    if (needle && !`${r.title} ${formatBinding(r.binding)} ${r.binding}`.toLowerCase().includes(needle)) continue;
    const [order, label] = groupOf(r.binding);
    const g = m.get(label) ?? { order, label, rows: [] };
    g.rows.push(r);
    m.set(label, g);
  }
  if (!needle) {
    const bound = new Set(all.map((r) => r.binding));
    const starts = new Set(all.filter((r) => r.binding.includes(" ")).map((r) => r.binding.split(" ")[0]));
    const fill = (order: number, label: string, keys: string[]) => {
      const g = m.get(label) ?? { order, label, rows: [] };
      for (const k of keys) {
        if (bound.has(k)) continue;
        // A key that starts sequences ("g" for "g g"…) isn't free, though nothing runs on it alone.
        if (starts.has(k)) g.rows.push({ binding: k, id: "prefix", title: `（${formatBinding(k)} で始まる連続キー）` });
        else g.rows.push({ binding: k, id: "", title: "" });
      }
      m.set(label, g);
    };
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789".split("");
    fill(0, "1 文字のキー", chars);
    fill(4, isMac ? "⌘ との組み合わせ" : "Ctrl との組み合わせ", chars.slice(0, 26).map((c) => `mod+${c}`));
  }
  return [...m.values()]
    .sort((a, b) => a.order - b.order || collator.compare(a.label, b.label))
    .map((g) => ({ label: g.label, rows: g.rows.sort((a, b) => collator.compare(a.binding, b.binding)) }));
}
