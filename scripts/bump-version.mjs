#!/usr/bin/env node
// Usage: node scripts/bump-version.mjs <major|minor|patch|current>
// Updates the version everywhere it lives and prints the new version.
import { readFileSync, writeFileSync } from "node:fs";

const level = process.argv[2];
if (!["major", "minor", "patch", "current"].includes(level)) {
  console.error("usage: bump-version.mjs <major|minor|patch|current>");
  process.exit(1);
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
let [major, minor, patch] = pkg.version.split(".").map(Number);
if (level === "major") [major, minor, patch] = [major + 1, 0, 0];
if (level === "minor") [minor, patch] = [minor + 1, 0];
if (level === "patch") patch += 1;
const version = `${major}.${minor}.${patch}`;

const edit = (file, fn) => writeFileSync(file, fn(readFileSync(file, "utf8")));
edit("package.json", (s) => s.replace(/"version": "[^"]+"/, `"version": "${version}"`));
edit("package-lock.json", (s) => {
  const lock = JSON.parse(s);
  lock.version = version;
  if (lock.packages?.[""]) lock.packages[""].version = version;
  return JSON.stringify(lock, null, 2) + "\n";
});
edit("src-tauri/tauri.conf.json", (s) => s.replace(/"version": "[^"]+"/, `"version": "${version}"`));
edit("src-tauri/Cargo.toml", (s) => s.replace(/^version = "[^"]+"/m, `version = "${version}"`));
edit("src-tauri/Cargo.lock", (s) => s.replace(/(name = "folio"\nversion = )"[^"]+"/, `$1"${version}"`));

console.log(version);
