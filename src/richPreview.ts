/**
 * Rendering for the preview panel, loaded only when a code or Markdown file is previewed:
 * syntax colouring (highlight.js with a set of common languages) and Markdown (marked, cleaned
 * with DOMPurify so a file can't run scripts in Folio).
 */
import { convertFileSrc } from "@tauri-apps/api/core";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dos from "highlight.js/lib/languages/dos";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import vbnet from "highlight.js/lib/languages/vbnet";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { marked } from "marked";

const LANGS = { bash, c, cpp, csharp, css, diff, dos, go, ini, java, javascript, json, kotlin, markdown, php, powershell, python, ruby, rust, sql, swift, typescript, vbnet, xml, yaml };
for (const [name, lang] of Object.entries(LANGS)) hljs.registerLanguage(name, lang);

/** File extension → highlight.js language. */
const BY_EXT: Record<string, string> = {
  sh: "bash", bash: "bash", zsh: "bash", command: "bash",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
  cs: "csharp", css: "css", scss: "css", less: "css",
  diff: "diff", patch: "diff", rej: "diff",
  bat: "dos", cmd: "dos", go: "go",
  ini: "ini", toml: "ini", cfg: "ini", conf: "ini", properties: "ini", env: "ini",
  java: "java", js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  json: "json", jsonc: "json", kt: "kotlin", kts: "kotlin",
  php: "php", ps1: "powershell", psm1: "powershell", py: "python", pyw: "python",
  rb: "ruby", rs: "rust", sql: "sql", swift: "swift",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  vb: "vbnet", vbs: "vbnet", bas: "vbnet",
  html: "xml", htm: "xml", xml: "xml", svg: "xml", plist: "xml", xaml: "xml", vue: "xml",
  yml: "yaml", yaml: "yaml",
};

export const languageOf = (ext: string) => BY_EXT[ext] ?? null;

/** HTML with <span class="hljs-…"> around tokens (highlight.js escapes the text itself). */
export function highlight(text: string, lang: string): string {
  // Very long files: colouring is slow and the panel shows only the start anyway.
  return hljs.highlight(text.length > 60_000 ? text.slice(0, 60_000) : text, { language: lang, ignoreIllegals: true }).value;
}

/**
 * Markdown → cleaned HTML. Pictures next to the file are shown; pictures on the internet are not
 * loaded (opening a preview shouldn't contact other servers).
 */
export function renderMarkdown(text: string, filePath: string): string {
  const html = marked.parse(text, { async: false, gfm: true, breaks: false });
  const clean = DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ["style", "form", "input", "button", "iframe"] });
  const doc = new DOMParser().parseFromString(`<div>${clean}</div>`, "text/html");
  const dir = filePath.replace(/[\\/][^\\/]*$/, "");
  const sep = filePath.includes("\\") && !filePath.includes("/") ? "\\" : "/";
  doc.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("src") ?? "";
    const winAbs = /^[a-zA-Z]:[\\/]/.test(src);
    if (!winAbs && /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//")) {
      img.replaceWith(doc.createTextNode(`[画像: ${img.getAttribute("alt") || src}]`));
      return;
    }
    const rel = decodeURIComponent(src.split(/[?#]/)[0]);
    img.setAttribute("src", convertFileSrc(winAbs || rel.startsWith("/") ? rel : `${dir}${sep}${rel.replace(/\//g, sep)}`));
    img.setAttribute("loading", "lazy");
  });
  return doc.body.firstElementChild!.innerHTML;
}
