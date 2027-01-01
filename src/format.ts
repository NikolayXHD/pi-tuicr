/**
 * Formatting of comment deltas and listings: anchor addresses, blocks,
 * English pluralization of the header.
 */

import type { Comment } from "./reviews.ts";

/** Comment anchor (without the review label): `path:line +` or `-`, `path`, `review`. */
export function anchor(c: Comment): string {
  if (c.path === null) return "review";
  if (c.line === null) return c.path;
  const sign = c.side === "old" ? "-" : "+";
  return `${c.path}:${c.line} ${sign}`;
}

/**
 * The chat message for one comment: the reply parameters (label, path, line,
 * side — only those the comment has), the comment text, a bold target line,
 * the diff window in a ```diff fence. The fence keeps indented diff lines
 * from being parsed as markdown code blocks, which would fragment the
 * message. The parameter names mirror the tuicr_reply schema — the agent
 * copies the values without parsing anything.
 */
export function formatCommentMessage(
  c: Comment,
  label: string,
  contexts?: Map<string, string[]> | null,
): string {
  const parts = [`label: ${label}`];
  if (c.path !== null) parts.push(`path: ${c.path}`);
  if (c.line !== null) parts.push(`line: ${c.line}`);
  if (c.side !== null) parts.push(`side: ${c.side}`);
  const lines = [
    `tuicr — ${parts.join(", ")}`,
    "",
    c.content,
    "",
    `**target: ${targetText(c)}**`,
  ];
  const context = contexts?.get(c.id);
  if (context) lines.push("", "```diff", ...context, "```");
  return lines.join("\n");
}

/** One bold line above the diff naming the comment's target — bold so it does not blend into the code. */
function targetText(c: Comment): string {
  if (c.path === null) return "review";
  if (c.line === null) return c.path;
  return `${c.path}:${c.line} (${c.side})`;
}

/**
 * One block per comment: «address [author time]», text; the diff window
 * follows, separated by a blank line. With a label, the session header is on
 * top (label, comment count); with no comments the header is still printed —
 * the session does not vanish.
 */
export function formatListing(
  comments: Comment[],
  contexts?: Map<string, string[]> | null,
  label?: string | null,
): string {
  const blocks = comments.map((c) =>
    withContext(
      `${labelPrefix(label)}${anchor(c)} [${c.author} ${c.createdAt}]\n${c.content}`,
      c,
      contexts,
    ),
  );
  const body = blocks.join("\n\n");
  if (!label) return body;
  const header = `review [${label}]: ${comments.length} ${commentsWord(comments.length)}`;
  return header + (body ? `\n\n${body}` : "");
}

/** Pluralization of «comment» by count: 1 / the rest. */
export function commentsWord(n: number): string {
  return n === 1 ? "comment" : "comments";
}

function labelPrefix(label: string | null | undefined): string {
  return label ? `[${label}] ` : "";
}

function withContext(
  body: string,
  c: Comment,
  contexts: Map<string, string[]> | null | undefined,
): string {
  if (!contexts || !contexts.has(c.id)) return body;
  return `${body}\n\n${contexts.get(c.id)!.join("\n")}`;
}