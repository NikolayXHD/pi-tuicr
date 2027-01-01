/**
 * Rebuilding the diff context of line comments of a tuicr review.
 *
 * The TUI computes the diff from git on the fly and does not write it to
 * the session file — only the anchors (path/line/side). Here the same
 * source is rebuilt: `git diff -U3` over the review boundaries (3 — the
 * default of git and libgit2, which the TUI uses), plus two cases the TUI
 * handles itself:
 *
 * - a root commit (no parent) is diffed against the empty tree;
 * - the synthetic file `Commit Message (<sha>)` — the commit message.
 *
 * Policy: an unclear situation is a DiffContextError (an «error: …» line
 * in the message), not a silent degradation. Sources that are deliberately
 * unsupported (all known ones except `commit_range`) yield bare blocks.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { Comment, TuicrSession } from "./reviews.ts";

import { anchor } from "./format.ts";

const execFileAsync = promisify(execFile);

/** The git/libgit2 default: how much context the TUI shows. */
const CONTEXT_WIDTH = 3;
/** Offset on each side of the anchor: solid additions are not sent whole. */
const MAX_ANCHOR_WINDOW = 8;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const ERROR_PREFIX = "error: failed to rebuild diff context";
/**
 * The SessionDiffSource model of tuicr (serde snake_case). Context is
 * collected only for commit_range; the other known sources are deliberately
 * unsupported.
 */
const KNOWN_SOURCES = new Set([
  "commit_range",
  "working_tree",
  "staged",
  "unstaged",
  "staged_and_unstaged",
  "working_tree_and_commits",
  "staged_unstaged_and_commits",
  "pull_request",
  "pristine",
]);

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const COMMIT_MESSAGE_RE = /^Commit Message \(([0-9a-fA-F]+)\)$/;
/** Headroom for a large single-file diff: the execFile default is small. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export class DiffContextError extends Error {}

/** Diff boundaries of a review: the oldest and the newest commits of the group. */
export interface DiffRevs {
  repoPath: string;
  baseCommit: string;
  headCommit: string;
}

/**
 * Diff boundaries of a session; null — the source is deliberately
 * unsupported.
 *
 * An unclear session (unknown source, invalid commit_range, base_commit
 * mismatch) is a DiffContextError.
 */
export function diffRevs(data: TuicrSession): DiffRevs | null {
  let source: unknown = data.diff_source;
  if (source === undefined || source === null) {
    source = "working_tree"; // serde default of the tuicr model
  }
  if (typeof source !== "string" || !KNOWN_SOURCES.has(source)) {
    throw new DiffContextError(`unknown diff source: ${repr(source)}`);
  }
  if (source !== "commit_range") return null;
  const commits = data.commit_range;
  if (!Array.isArray(commits) || commits.length === 0) {
    throw new DiffContextError(`commit_range empty or not a list: ${repr(commits)}`);
  }
  if (!commits.every((c) => typeof c === "string")) {
    throw new DiffContextError("commit_range: not all elements are strings");
  }
  // commit_range is stored oldest-first; the session's base_commit is the newest
  if (data.base_commit !== commits[commits.length - 1]) {
    throw new DiffContextError(
      `base_commit ${repr(data.base_commit)} != last commit_range element ${repr(commits[commits.length - 1])}`,
    );
  }
  const repo = data.repo_path;
  if (typeof repo !== "string") {
    throw new DiffContextError(`repo_path missing or not a string: ${repr(repo)}`);
  }
  return { repoPath: repo, baseCommit: commits[0]!, headCommit: commits[commits.length - 1]! };
}

/** (revs, null) or (null, «error: …») — call once per session. */
export async function sessionRevs(
  data: TuicrSession,
): Promise<{ revs: DiffRevs | null; error: string | null }> {
  try {
    return { revs: diffRevs(data), error: null };
  } catch (e) {
    if (e instanceof DiffContextError) return { revs: null, error: `error: ${e.message}` };
    throw e;
  }
}

/**
 * Context lines around the `line` of the `side`.
 *
 * Rendering: the `>>` marker on the anchor line, offset on each side of the
 * anchor up to MAX_ANCHOR_WINDOW lines (truncation marked with `...`). A
 * hunk starts with the `@@` header (it gives the line numbers); the
 * synthetic commit message has no header. The block follows the comment
 * separated by a blank line. All failures are DiffContextError.
 */
export async function hunkFor(
  revs: DiffRevs,
  path: string,
  line: string,
  side: string | null,
): Promise<string[]> {
  if (side !== "new" && side !== "old") {
    throw new DiffContextError(`side must be 'new' or 'old': ${repr(side)}`);
  }
  const trimmedLine = String(line).trim();
  if (!/^[+-]?\d+$/.test(trimmedLine)) {
    throw new DiffContextError(`invalid line number: ${repr(line)}`);
  }
  const lineNo = parseInt(trimmedLine, 10);
  const commitMessage = COMMIT_MESSAGE_RE.exec(path);
  if (commitMessage) {
    return commitMessageBlock(revs, commitMessage[1]!, lineNo);
  }
  const hunks = [...parseHunks(await gitDiff(revs, path))];
  if (hunks.length === 0) {
    throw new DiffContextError(`diff has no hunks: '${path}'`);
  }
  for (const hunk of hunks) {
    const body = hunk.lines.slice(1);
    const idx = anchorIndex(body, hunk.old, hunk.new, lineNo, side);
    if (idx !== null) return renderWindow(hunk.lines[0]!, body, idx);
  }
  throw new DiffContextError(`line ${lineNo} not found in the diff: '${path}'`);
}

/**
 * A context block per line comment: a hunk or an error line.
 *
 * revs=null — the source is deliberately unsupported: no context and no
 * errors. All rebuild failures are caught and become an indented «error: …»
 * line; nothing leaks out.
 */
export async function buildContexts(
  revs: DiffRevs | null,
  comments: Comment[],
): Promise<Map<string, string[]>> {
  const contexts = new Map<string, string[]>();
  if (revs === null) return contexts;
  for (const c of comments) {
    if (c.line === null) continue;
    try {
      contexts.set(c.id, await hunkFor(revs, c.path!, c.line, c.side));
    } catch (e) {
      if (!(e instanceof DiffContextError)) throw e;
      contexts.set(c.id, [
        `${ERROR_PREFIX} for ${anchor(c)}: ${e.message}`,
      ]);
    }
  }
  return contexts;
}

/** Block of the synthetic commit message file (the TUI draws it without a hunk). */
async function commitMessageBlock(
  revs: DiffRevs,
  shortSha: string,
  lineNo: number,
): Promise<string[]> {
  const text = await git(revs, ["log", "-1", "--format=%B", shortSha], "log");
  const body = splitLines(text.replace(/\n+$/, ""));
  if (lineNo < 1 || lineNo > body.length) {
    throw new DiffContextError(
      `line ${lineNo} not found in the commit message: ${shortSha}`,
    );
  }
  return renderWindow(null, body, lineNo - 1);
}

/** `git diff` over the review boundaries; a root commit — against the empty tree. */
async function gitDiff(revs: DiffRevs, path: string): Promise<string> {
  const tail = [`-U${CONTEXT_WIDTH}`, "--", path];
  try {
    return await git(revs, ["diff", `${revs.baseCommit}^`, revs.headCommit, ...tail], "diff");
  } catch (e) {
    if (!(e instanceof DiffContextError)) throw e;
    if (!(await isRootCommit(revs))) throw e;
  }
  return await git(revs, ["diff", EMPTY_TREE, revs.headCommit, ...tail], "diff");
}

/** The oldest commit of the review has no parent. */
async function isRootCommit(revs: DiffRevs): Promise<boolean> {
  try {
    const out = await git(
      revs,
      ["rev-list", "--parents", "-n", "1", revs.baseCommit],
      "rev-list",
    );
    return out.split(/\s+/).filter(Boolean).length === 1;
  } catch {
    return false;
  }
}

async function git(revs: DiffRevs, args: string[], what: string): Promise<string> {
  try {
    const proc = await execFileAsync("git", ["-C", revs.repoPath, ...args], {
      maxBuffer: GIT_MAX_BUFFER,
      encoding: "utf8",
    });
    return proc.stdout;
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string | Buffer };
    throw new DiffContextError(`git ${what}: ${detail(err)}`);
  }
}

function detail(e: { stderr?: string | Buffer; message: string }): string {
  if (e.stderr) {
    return String(e.stderr).split(/\s+/).filter(Boolean).join(" ");
  }
  return e.message;
}

interface Hunk {
  old: number;
  new: number;
  oldLeft: number;
  newLeft: number;
  lines: string[];
}

/** Hunks of a unified diff: old/new start numbers and lines (with @@). */
function* parseHunks(diffText: string): Generator<Hunk> {
  let hunk: Hunk | null = null;
  for (const raw of splitLines(diffText)) {
    const m = HUNK_RE.exec(raw);
    if (m) {
      if (hunk) yield hunk;
      hunk = {
        old: Number(m[1]),
        new: Number(m[3]),
        oldLeft: Number(m[2] ?? 1),
        newLeft: Number(m[4] ?? 1),
        lines: [raw],
      };
      continue;
    }
    if (raw.startsWith("diff --git")) {
      if (hunk) {
        yield hunk;
        hunk = null;
      }
      continue;
    }
    if (hunk !== null) {
      hunk.lines.push(raw);
      if (raw.startsWith("+")) hunk.newLeft -= 1;
      else if (raw.startsWith("-")) hunk.oldLeft -= 1;
      else {
        hunk.oldLeft -= 1;
        hunk.newLeft -= 1;
      }
      if (hunk.oldLeft <= 0 && hunk.newLeft <= 0) {
        yield hunk;
        hunk = null;
      }
    }
  }
  if (hunk) yield hunk;
}

/** Index of the anchor line inside the hunk body (null — not covered). */
function anchorIndex(
  body: string[],
  old: number,
  newStart: number,
  lineNo: number,
  side: string,
): number | null {
  let oldLine = old;
  let newLine = newStart;
  for (let i = 0; i < body.length; i += 1) {
    const raw = body[i]!;
    const marker = raw[0];
    if (marker === "+") {
      if (side === "new" && newLine === lineNo) return i;
      newLine += 1;
    } else if (marker === "-") {
      if (side === "old" && oldLine === lineNo) return i;
      oldLine += 1;
    } else {
      if ((side === "new" && newLine === lineNo) || (side === "old" && oldLine === lineNo)) {
        return i;
      }
      oldLine += 1;
      newLine += 1;
    }
  }
  return null;
}

/**
 * Block: the header (if the hunk has one) and the window around the anchor.
 *
 * Offset on each side of the anchor up to MAX_ANCHOR_WINDOW lines; the
 * `>>` marker stands on the anchor line, truncation is marked with `...`,
 * the full hunk boundaries are visible in the `@@` header. The block is
 * meant to follow the comment separated by a blank line.
 */
function renderWindow(header: string | null, body: string[], idx: number): string[] {
  const block: string[] = header !== null ? [header] : [];
  const first = Math.max(0, idx - MAX_ANCHOR_WINDOW);
  const last = Math.min(body.length, idx + MAX_ANCHOR_WINDOW + 1);
  if (first > 0) block.push("...");
  for (let i = first; i < last; i += 1) {
    const marker = i === idx ? ">> " : "";
    block.push(`${marker}${body[i]}`);
  }
  if (last < body.length) block.push("...");
  return block;
}

/** Displaying a value in an error message: a string in quotes, the rest as JSON. */
function repr(value: unknown): string {
  if (typeof value === "string") {
    return value.includes("'") ? JSON.stringify(value) : `'${value}'`;
  }
  if (value === undefined) return "undefined";
  const json = JSON.stringify(value);
  return json === undefined ? String(value) : json;
}

/** Splitting into lines by CRLF/CR/LF; a trailing separator gives no trailing empty line. */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const parts = text.split(/\r\n|\r|\n/);
  if (parts.at(-1) === "") parts.pop();
  return parts;
}