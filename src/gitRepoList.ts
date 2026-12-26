/** The repositories for the list of them (g r): those opened before, and those looked up. */
const KEY = "folio.repos";
export function repoList(): string[] {
  try {
    const l = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(l) ? l.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}
export const saveRepos = (l: string[]) => localStorage.setItem(KEY, JSON.stringify([...new Set(l)]));
export const rememberRepo = (root: string) => repoList().includes(root) || saveRepos([...repoList(), root]);
