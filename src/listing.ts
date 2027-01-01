/**
 * Comment listing: open reviews of the directory; none open — the freshest.
 *
 * The order is the reading order: files as in the session file, lines within
 * a file ascending, comments at one anchor by time (the thread reads in
 * sequence), whole-file comments after its line comments, review-wide
 * comments last.
 */

import {
  entriesBySlug,
  extractComments,
  openSessions,
  readSessionFile,
  reviewLabel,
  sessionPathForSlug,
  UsageError,
  type Comment,
  type OpenSession,
  type TuicrPaths,
  defaultTuicrPaths,
  type TuicrSession,
} from "./reviews.ts";
import { buildContexts, sessionRevs } from "./diff-context.ts";
import { formatListing } from "./format.ts";
import { reviewList, resolveReplySlug, type TuicrRunner } from "./reply.ts";

type ReadingKey = [number, number, number, string];

/**
 * Blocks of one review: reading order, label, context, errors. Unreadable
 * files are skipped with a record in log.
 */
export async function listingFor(
  slug: string,
  entries: OpenSession[],
  paths: TuicrPaths = defaultTuicrPaths,
  log: (message: string) => void = () => {},
): Promise<string> {
  const comments = new Map<string, Comment>();
  const filesOrder = new Map<string, number>();
  let firstData: TuicrSession | null = null;
  for (const entry of entries) {
    let data: TuicrSession;
    try {
      data = await readSessionFile(entry.path);
    } catch (e) {
      log(`review ${slug}: file ${entry.path} unreadable: ${messageOf(e)}`);
      continue;
    }
    if (firstData === null) firstData = data;
    for (const path of sessionFilePaths(data)) {
      if (!filesOrder.has(path)) filesOrder.set(path, filesOrder.size);
    }
    for (const [cid, comment] of extractComments(data, true)) {
      comments.set(cid, comment);
    }
  }
  const { revs, error } =
    firstData !== null ? await sessionRevs(firstData) : { revs: null, error: null };
  const ordered = [...comments.values()].sort((a, b) =>
    compareReadingKeys(readingKey(a, filesOrder), readingKey(b, filesOrder)),
  );
  const listing = formatListing(
    ordered,
    await buildContexts(revs, ordered),
    reviewLabel(slug),
  );
  return error ? `${listing}\n${error}` : listing;
}

export interface RunListOptions {
  paths?: TuicrPaths;
  log?: (message: string) => void;
  runner?: TuicrRunner;
}

/**
 * Comments of the open reviews of the directory, each with its label; none
 * open — the listing of the freshest review.
 */
export async function runList(
  cwd: string,
  options: RunListOptions = {},
): Promise<string> {
  const paths = options.paths ?? defaultTuicrPaths;
  const log = options.log ?? (() => {});
  const open = await openSessions(cwd, paths);
  if (open.length === 0) {
    const slug = resolveReplySlug(await reviewList(cwd, options.runner));
    const path = await sessionPathForSlug(slug, paths);
    if (path === null) {
      throw new UsageError(`tuicr index (index.json) has no session file for '${slug}'`);
    }
    return listingFor(slug, [{ pid: 0, slug, path }], paths, log);
  }
  const grouped = entriesBySlug(open);
  const slugs = [...grouped.keys()].sort();
  const listings: string[] = [];
  for (const slug of slugs) {
    listings.push(await listingFor(slug, grouped.get(slug)!, paths, log));
  }
  return listings.join("\n\n");
}

/** Reading order key: file → line → comment time. */
function readingKey(c: Comment, filesOrder: Map<string, number>): ReadingKey {
  const created = c.createdAt;
  if (c.path === null) return [3, 0, 0, created];
  const rank = filesOrder.get(c.path) ?? filesOrder.size;
  if (c.line === null) return [2, rank, 0, created];
  const trimmed = c.line.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new UsageError(
      `comment ${c.id}: invalid line number: '${c.line}'`,
    );
  }
  return [1, rank, parseInt(trimmed, 10), created];
}

function compareReadingKeys(a: ReadingKey, b: ReadingKey): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  if (a[2] !== b[2]) return a[2] < b[2] ? -1 : 1;
  return a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0;
}

/** File paths in the order of the session file. */
function sessionFilePaths(data: TuicrSession): string[] {
  const files = data.files;
  if (files === null || typeof files !== "object" || Array.isArray(files)) {
    return [];
  }
  return Object.keys(files);
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}