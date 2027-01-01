/**
 * Test helpers: git repositories for diff rebuild and tuicr session-file
 * builders. Scenario data is set explicitly, not derived from implementation
 * details.
 */

import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

import type { TuicrSession } from "../src/reviews.ts";

const execFileAsync = promisify(execFile);

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

export async function git(repo: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", ["-C", repo, ...args], { env: GIT_ENV });
}

export async function headRev(repo: string): Promise<string> {
  const { stdout } = await execFileAsync("git", [
    "-C",
    repo,
    "rev-parse",
    "HEAD",
  ]);
  return stdout.trim();
}

export async function commitFile(
  repo: string,
  path: string,
  lines: (string | Buffer)[],
  message: string,
): Promise<string> {
  const target = join(repo, path);
  await mkdir(dirname(target), { recursive: true });
  if (Buffer.isBuffer(lines[0])) {
    const newline = Buffer.from("\n");
    const chunks: Buffer[] = [];
    for (const line of lines as Buffer[]) chunks.push(line, newline);
    await writeFile(target, Buffer.concat(chunks));
  } else {
    await writeFile(target, `${(lines as string[]).join("\n")}\n`, "utf8");
  }
  await git(repo, "add", "--", path);
  const commitArgs = message === "" ? ["commit", "-q", "--allow-empty-message", "-m", ""] : ["commit", "-q", "-m", message];
  await git(repo, ...commitArgs);
  return headRev(repo);
}

export async function makeRepo(dir: string): Promise<string> {
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  return repo;
}

/** Two commits: l1..l12 → l1..l5, x, y, z, l8..l12. */
export async function fixtureRepo(
  dir: string,
): Promise<{ repo: string; second: string }> {
  const repo = await makeRepo(dir);
  const lines = Array.from({ length: 12 }, (_, i) => `l${i + 1}`);
  await commitFile(repo, "src/a.py", lines, "one");
  const second = await commitFile(
    repo,
    "src/a.py",
    [...lines.slice(0, 5), "x", "y", "z", ...lines.slice(7)],
    "two",
  );
  return { repo, second };
}

/** A commit_range session with one line comment (for diffRevs). */
export function rangeSession(
  repo: string,
  commit: string,
  path = "src/a.py",
  line = "6",
  side: string | null = "new",
): TuicrSession {
  return {
    repo_path: repo,
    diff_source: "commit_range",
    base_commit: commit,
    commit_range: [commit],
    files: {
      [path]: {
        line_comments: {
          [line]: [{ id: "c1", side, author: "user", content: "x" }],
        },
      },
    },
  };
}

export async function writeSessionFile(
  dir: string,
  name: string,
  data: unknown,
): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, JSON.stringify(data), "utf8");
  return path;
}

/** A session file with one line comment; the source is outside diff support. */
export function sessionData(
  path: string,
  line: string,
  side: string,
  content: string,
  cid = "c1",
): TuicrSession {
  return {
    repo_path: "/repo",
    diff_source: "staged_and_unstaged",
    base_commit: "x",
    commit_range: null,
    files: {
      [path]: {
        line_comments: {
          [line]: [{ id: cid, side, author: "user", content }],
        },
      },
    },
  };
}

export function makeLineComment(
  cid = "c1",
  author = "user",
  content = "text",
): Record<string, unknown> {
  return { id: cid, author, content };
}

export function lineSession(
  path = "src/a.py",
  line = "12",
  comment: Record<string, unknown> = makeLineComment(),
): TuicrSession {
  return { files: { [path]: { line_comments: { [line]: [comment] } } } };
}

export function fileSession(
  path = "src/a.py",
  comment: Record<string, unknown> = makeLineComment(),
): TuicrSession {
  return {
    files: { [path]: { line_comments: {}, file_comments: [comment] } },
  };
}

export function reviewSession(
  comment: Record<string, unknown> = makeLineComment(),
): TuicrSession {
  return { files: {}, review_comments: [comment] };
}