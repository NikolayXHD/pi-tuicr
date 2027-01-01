/**
 * Access to tuicr state: open reviews of the directory, session files,
 * comment extraction.
 *
 * A directory can hold several reviews: one large and, in parallel, a review
 * of new commits; each has its own session and its own label. Entries of one
 * session (one slug) may point at different files. The pi session's cwd is
 * the directory of the repository under review; sessions are selected by
 * strict `repo_path` equality. PR sessions (slug without `@`) are out of the
 * extension's scope.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, normalize } from "node:path";

export class UsageError extends Error {}

export const REPLY_USERNAME = "pi";

export interface TuicrPaths {
  activeSessions: string;
  revDir: string;
}

export const defaultTuicrPaths: TuicrPaths = {
  activeSessions: join(
    homedir(),
    ".local/share/tuicr/reviews/active_sessions.json",
  ),
  revDir: join(homedir(), ".local/share/tuicr/reviews"),
};

/** An open review entry from active_sessions.json. */
export interface OpenSession {
  pid: number;
  slug: string;
  path: string;
}

/** A review comment in the snapshot used for deltas and listings. */
export interface Comment {
  id: string;
  path: string | null;
  line: string | null;
  side: string | null;
  author: string;
  content: string;
  createdAt: string;
}

/** A tuicr session file (the tool's serde model); fields are not always present. */
export interface TuicrSession {
  repo_path?: unknown;
  diff_source?: unknown;
  base_commit?: unknown;
  commit_range?: unknown;
  files?: unknown;
  review_comments?: unknown;
}

export function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return existsSync(`/proc/${pid}`);
  }
}

export function normPath(p: string): string {
  const expanded = p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
  const normalized = normalize(expanded);
  // Like os.path.normpath: a trailing slash is dropped, except for the root
  return normalized.length > 1 && normalized.endsWith("/")
    ? normalized.slice(0, -1)
    : normalized;
}

/** Session entries from active_sessions.json; any trouble — an empty list. */
export async function readActiveSessions(
  paths: TuicrPaths = defaultTuicrPaths,
): Promise<OpenSession[]> {
  let raw: string;
  try {
    raw = await readFile(paths.activeSessions, "utf8");
  } catch {
    return [];
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  const sessions = asRecord(data)?.["sessions"];
  if (!Array.isArray(sessions)) return [];
  const entries: OpenSession[] = [];
  for (const item of sessions) {
    const entry = asRecord(item);
    const pid = entry?.["pid"];
    const slug = entry?.["slug"];
    const path = entry?.["path"];
    if (
      typeof pid !== "number" ||
      typeof slug !== "string" ||
      typeof path !== "string"
    ) {
      continue;
    }
    entries.push({ pid, slug, path });
  }
  return entries;
}

/** repo_path from the session file the entry points at; null — unreadable. */
export async function repoPathOf(
  entry: OpenSession,
): Promise<string | null> {
  let data: TuicrSession;
  try {
    data = await readSessionFile(entry.path);
  } catch {
    return null;
  }
  return typeof data.repo_path === "string" ? data.repo_path : null;
}

/**
 * Open local reviews of the directory: repo_path strictly equals cwd.
 *
 * Different entries may be one review (one slug, different files) —
 * `entriesBySlug` untangles them. PR sessions (slug without `@`) are out
 * of scope.
 */
export async function openSessions(
  cwd: string,
  paths: TuicrPaths = defaultTuicrPaths,
  isPidAlive: (pid: number) => boolean = defaultPidAlive,
): Promise<OpenSession[]> {
  const normCwd = normPath(cwd);
  const open: OpenSession[] = [];
  for (const e of await readActiveSessions(paths)) {
    if (!isPidAlive(e.pid)) continue;
    if (!e.slug.includes("@")) continue;
    const repoPath = await repoPathOf(e);
    if (repoPath === null) continue;
    if (normPath(repoPath) === normCwd) open.push(e);
  }
  return open;
}

/** Read and parse a session file; errors are the caller's problem. */
export async function readSessionFile(path: string): Promise<TuicrSession> {
  const raw = await readFile(path, "utf8");
  const data: unknown = JSON.parse(raw);
  if (!asRecord(data)) {
    throw new UsageError(`session file ${path}: expected a JSON object`);
  }
  return data as TuicrSession;
}

/**
 * Comment snapshot {id: comment}: line anchors (files[P].line_comments[N]),
 * file anchors (files[P].file_comments[]) and review anchors
 * (review_comments[]); comments by the `pi` author are excluded unless
 * explicitly included.
 */
export function extractComments(
  data: TuicrSession,
  includePi = false,
): Map<string, Comment> {
  const comments = new Map<string, Comment>();
  const files = asRecord(data.files);
  if (files) {
    for (const [path, entryValue] of Object.entries(files)) {
      const entry = asRecord(entryValue);
      if (!entry) continue;
      const lineComments = asRecord(entry["line_comments"]);
      if (lineComments) {
        for (const [line, items] of Object.entries(lineComments)) {
          for (const comment of asCommentList(items)) {
            recordComment(comments, path, line, comment, includePi);
          }
        }
      }
      for (const comment of asCommentList(entry["file_comments"])) {
        recordComment(comments, path, null, comment, includePi);
      }
    }
  }
  for (const comment of asCommentList(data.review_comments)) {
    recordComment(comments, null, null, comment, includePi);
  }
  return comments;
}

/** All comments in created_at order, agent replies included. */
export function listComments(data: TuicrSession): Comment[] {
  return [...extractComments(data, true).values()].sort((a, b) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0,
  );
}

/** Directory entries grouped by slug: one review may have several entries. */
export function entriesBySlug(entries: OpenSession[]): Map<string, OpenSession[]> {
  const grouped = new Map<string, OpenSession[]>();
  for (const e of entries) {
    const list = grouped.get(e.slug);
    if (list) list.push(e);
    else grouped.set(e.slug, [e]);
  }
  return grouped;
}

/** Review label — the part of a local slug after `@` (tuicr grammar). */
export function reviewLabel(slug: string): string {
  const at = slug.lastIndexOf("@");
  return at === -1 ? slug : slug.slice(at + 1);
}

/** Newest session file for a slug per REV/index.json; null — no entry. */
export async function sessionPathForSlug(
  slug: string,
  paths: TuicrPaths = defaultTuicrPaths,
): Promise<string | null> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(join(paths.revDir, "index.json"), "utf8"));
  } catch {
    return null;
  }
  const entries = asRecord(asRecord(data)?.["entries"]);
  const items = entries?.[slug];
  if (!Array.isArray(items)) return null;
  const candidates = items.filter((e) => {
    const record = asRecord(e);
    return record !== null && typeof record["path"] === "string";
  });
  if (candidates.length === 0) return null;
  const newest = candidates.reduce((best, e) => {
    const a = asRecord(e)?.["updated_at"];
    const b = asRecord(best)?.["updated_at"];
    return String(a ?? "") > String(b ?? "") ? e : best;
  });
  const path = asRecord(newest)!["path"] as string;
  return path.startsWith("/") ? path : join(paths.revDir, path);
}

function recordComment(
  comments: Map<string, Comment>,
  path: string | null,
  line: string | null,
  comment: unknown,
  includePi: boolean,
): void {
  const record = asRecord(comment);
  if (!record) return;
  const cid = record["id"];
  if (typeof cid !== "string" || cid === "") return;
  const author = typeof record["author"] === "string" ? record["author"] : "";
  if (!includePi && author === REPLY_USERNAME) return;
  comments.set(cid, {
    id: cid,
    path,
    line,
    side: typeof record["side"] === "string" ? record["side"] : null,
    author: author === "" ? "?" : author,
    content: typeof record["content"] === "string" ? record["content"] : "",
    createdAt:
      typeof record["created_at"] === "string" ? record["created_at"] : "",
  });
}

/**
 * line_comments maps a line number to a list of comments; tolerant of a
 * single comment or a plain list instead of a map.
 */
function asCommentList(items: unknown): unknown[] {
  if (items === null || typeof items !== "object") return [];
  if (Array.isArray(items)) return items;
  return [items];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}