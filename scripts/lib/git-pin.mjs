// Git helpers for pinned upstream reads. All checkouts are temporary and
// removed by the caller's cleanup path; nothing here writes to the pack repo.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const defaultRepoUrl = (repo) => `https://github.com/${repo}.git`;

function stderrText(value) {
  if (!value) return "";
  return (typeof value === "string" ? value : value.toString()).trim();
}

export function git(cwd, args, { env } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: env ? { ...process.env, ...env } : undefined,
    });
  } catch (err) {
    const detail = stderrText(err.stderr) || stderrText(err.message);
    const last = detail.split("\n").filter(Boolean).slice(-3).join(" ");
    throw new Error(`git ${args[0] ?? ""} failed${last ? `: ${last}` : ""}`);
  }
}

export function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function fetchPinnedCheckout({ repo, commit, repoUrl, prefix = "vendor-" }) {
  if (typeof repo !== "string" || !repo) throw new Error("repo is required");
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error(`bad commit: ${commit}`);
  const url = repoUrl ?? defaultRepoUrl(repo);
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const checkout = realpathSync(dir);
    git(checkout, ["init", "-q"]);
    git(checkout, ["remote", "add", "origin", url]);
    git(checkout, ["fetch", "-q", "--filter=blob:none", "--depth=1", "origin", commit]);
    git(checkout, ["-c", "advice.detachedHead=false", "checkout", "-q", commit]);
    return { dir, checkout, repo, commit, repoUrl: url, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

// Resolves a tag, branch or full ref to a commit SHA using ls-remote, so
// annotated tags yield the commit they point at.
export function resolveRef({ repo, ref, repoUrl, cwd = process.cwd() }) {
  if (typeof repo !== "string" || !repo) throw new Error("repo is required");
  if (typeof ref !== "string" || !ref) throw new Error("ref is required");
  const url = repoUrl ?? defaultRepoUrl(repo);
  const out = git(cwd, ["ls-remote", url, ref, `${ref}^{}`]);
  const rows = out.split("\n").filter(Boolean).map((line) => {
    const [sha, name] = line.split("\t");
    return { sha, ref: name };
  });
  const names = new Set([
    ref, `${ref}^{}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`,
    `refs/heads/${ref}`, `refs/heads/${ref}^{}`,
  ]);
  const candidates = rows.filter((row) => names.has(row.ref));
  if (candidates.length === 0) throw new Error(`ref not found: ${ref}`);
  const peeled = candidates.find((row) => row.ref.endsWith("^{}"));
  const chosen = peeled ?? candidates[0];
  if (!/^[0-9a-f]{40}$/.test(chosen.sha ?? "")) throw new Error(`bad resolved commit for ${ref}`);
  return chosen.sha;
}

function parseNameStatus(output) {
  const files = [];
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = parts[0];
    if (parts.length >= 3) files.push({ status, oldPath: parts[1], path: parts[2] });
    else if (parts.length === 2) files.push({ status, path: parts[1] });
  }
  return files;
}

export function diffFiles({ checkout, from, to = "HEAD", paths = [] }) {
  const args = ["diff", "--name-status", "--find-renames", from, to];
  if (paths.length > 0) args.push("--", ...paths);
  return parseNameStatus(git(checkout, args));
}

export function listChanges({ checkout, from, to = "HEAD", paths = [] }) {
  const args = ["log", "--format=%x1e%H%x1f%s", "--name-status", "--find-renames", `${from}..${to}`];
  if (paths.length > 0) args.push("--", ...paths);
  const out = git(checkout, args);
  const commits = [];
  for (const chunk of out.split("\x1e")) {
    if (!chunk.trim()) continue;
    const [header, ...rest] = chunk.split("\n");
    const [commit, subject = ""] = header.split("\x1f");
    if (!commit) continue;
    commits.push({ commit, subject, files: parseNameStatus(rest.join("\n")) });
  }
  return commits;
}
