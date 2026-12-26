/** The pages of a repository on the site it is kept on. No imports: tested on its own. */

export interface Host {
  /** What the site is called on buttons. */
  name: string;
  repo: string;
  commit: (id: string) => string;
  /** Null: not known for this site. */
  branch: ((name: string) => string) | null;
  file: ((path: string, ref: string) => string) | null;
  /** To propose a branch (a pull / merge request). */
  propose: ((branch: string) => string) | null;
  proposals: string | null;
}

const path = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** `url`: as git has it. Null: not on a site (a folder, another computer). */
export function hostOf(url: string): Host | null {
  const u = url.trim();
  const m =
    u.match(/^https?:\/\/(?:[^@/]*@)?([^/]+)\/(.+)$/) ?? // https://user:token@host/…
    u.match(/^ssh:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/) ??
    (u.includes("://") || /^[A-Za-z]:[\\/]/.test(u) ? null : u.match(/^(?:[^@/\\]+@)([^/:\\]+):(?!\/)(.+)$/)); // git@host:…
  if (!m) return null;
  let host = m[1].toLowerCase();
  let rest = m[2].replace(/\/+$/, "").replace(/\.git$/, "");
  if (host === "ssh.dev.azure.com" || host === "vs-ssh.visualstudio.com") {
    const [org, project, repo] = rest.replace(/^v3\//, "").split("/");
    host = "dev.azure.com";
    rest = `${org}/${project}/_git/${repo}`;
  }
  const repo = `https://${host}/${rest}`;
  if (host === "dev.azure.com" || host.endsWith(".visualstudio.com"))
    return { name: "Azure DevOps", repo, commit: (id) => `${repo}/commit/${id}`, branch: (b) => `${repo}?version=GB${encodeURIComponent(b)}`, file: (p, r) => `${repo}?path=/${path(p)}&version=${/^[0-9a-f]{40}$/.test(r) ? "GC" : "GB"}${encodeURIComponent(r)}`, propose: (b) => `${repo}/pullrequestcreate?sourceRef=${encodeURIComponent(b)}`, proposals: `${repo}/pullrequests` };
  if (host.includes("gitlab"))
    return { name: "GitLab", repo, commit: (id) => `${repo}/-/commit/${id}`, branch: (b) => `${repo}/-/tree/${path(b)}`, file: (p, r) => `${repo}/-/blob/${path(r)}/${path(p)}`, propose: (b) => `${repo}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(b)}`, proposals: `${repo}/-/merge_requests` };
  if (host === "bitbucket.org")
    return { name: "Bitbucket", repo, commit: (id) => `${repo}/commits/${id}`, branch: (b) => `${repo}/branch/${path(b)}`, file: (p, r) => `${repo}/src/${path(r)}/${path(p)}`, propose: (b) => `${repo}/pull-requests/new?source=${encodeURIComponent(b)}`, proposals: `${repo}/pull-requests` };
  if (host.includes("github"))
    return { name: "GitHub", repo, commit: (id) => `${repo}/commit/${id}`, branch: (b) => `${repo}/tree/${path(b)}`, file: (p, r) => `${repo}/blob/${path(r)}/${path(p)}`, propose: (b) => `${repo}/compare/${path(b)}?expand=1`, proposals: `${repo}/pulls` };
  return { name: host, repo, commit: (id) => `${repo}/commit/${id}`, branch: null, file: null, propose: null, proposals: null };
}
