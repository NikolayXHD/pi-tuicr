/** Sending a reply: the comment location as parameters, tuicr review add. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { REPLY_USERNAME, UsageError } from "./reviews.ts";

const execFileAsync = promisify(execFile);

/** `tuicr review list` output — all sessions of the directory; the default buffer is small. */
const TUICR_MAX_BUFFER = 16 * 1024 * 1024;

/** An entry from `tuicr review list`. */
export interface ReviewListEntry {
  slug: string;
  active?: boolean;
  updated_at?: string;
}

/** The result of a tuicr CLI call. */
export interface TuicrProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Test injection point: the tuicr CLI is invoked in the session cwd (not the
 * pi process cwd — on resume the directories may differ).
 */
export type TuicrRunner = (
  argv: string[],
  cwd: string,
  signal: AbortSignal | undefined,
) => Promise<TuicrProcResult>;

const defaultRunner: TuicrRunner = async (argv, cwd, signal) => {
  const program = argv[0];
  if (program === undefined) throw new UsageError("empty tuicr argv");
  try {
    const proc = await execFileAsync(program, argv.slice(1), {
      cwd,
      signal,
      maxBuffer: TUICR_MAX_BUFFER,
      encoding: "utf8",
    });
    return { code: 0, stdout: proc.stdout, stderr: proc.stderr };
  } catch (e) {
    if (signal?.aborted) throw e;
    const err = e as { code?: unknown; stdout?: string; stderr?: string };
    if (typeof err.code !== "number") {
      throw new UsageError(`failed to run ${program}: ${messageOf(e)}`);
    }
    return {
      code: err.code,
      stdout: err.stdout ?? "",
      stderr: String(err.stderr ?? "").trim(),
    };
  }
};

/**
 * Review slug by label; without a label — the single open one (or the
 * freshest).
 *
 * The label is compared with the tail of the slug strictly
 * (`endsWith('@' + label)`): labels contain dots (revision ranges), they
 * must not be compared as patterns.
 */
export function resolveReplySlug(
  list: ReviewListEntry[],
  label?: string | null,
): string {
  const data = list.filter(
    (e) => typeof e.slug === "string" && e.slug.includes("@"),
  );
  if (data.length === 0) {
    throw new UsageError("no local reviews in the current directory");
  }
  if (label !== null && label !== undefined) {
    const matches = data.filter((e) => e.slug.endsWith(`@${label}`));
    if (matches.length === 1) return matches[0]!.slug;
    if (matches.length === 0) {
      throw new UsageError(`review label not found: '${label}'`);
    }
    throw new UsageError(
      `review label is ambiguous: '${label}'\n` +
        matches.map((e) => `  ${e.slug}`).join("\n"),
    );
  }
  const active = data.filter((e) => e.active);
  if (active.length === 1) return active[0]!.slug;
  if (active.length > 1) {
    throw new UsageError(
      "several open reviews:\n" +
        active.map((e) => `  ${e.slug} (updated ${e.updated_at})`).join("\n"),
    );
  }
  const latest = data.reduce((best, e) =>
    String(e.updated_at ?? "") > String(best.updated_at ?? "") ? e : best,
  );
  return latest.slug;
}

/** Arguments of the `tuicr review add` call for a parsed address. */
export function replyArgv(
  slug: string,
  path: string | null,
  line: string | null,
  side: string | null,
  text: string,
): string[] {
  const argv = ["tuicr", "review", "add", "--session", slug];
  if (path !== null) argv.push("--target-file", path);
  if (line !== null) argv.push("--line", line);
  if (side !== null) argv.push("--side", side);
  argv.push("--username", REPLY_USERNAME, "--", text);
  return argv;
}

/** Directory sessions from `tuicr review list`. */
export async function reviewList(
  cwd: string,
  runner: TuicrRunner = defaultRunner,
): Promise<ReviewListEntry[]> {
  const result = await runner(["tuicr", "review", "list"], cwd, undefined);
  if (result.code !== 0) {
    throw new UsageError(
      `tuicr review list exited with code ${result.code}` +
        (result.stderr ? `: ${result.stderr}` : ""),
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(result.stdout);
  } catch (e) {
    throw new UsageError(`tuicr review list: invalid JSON: ${messageOf(e)}`);
  }
  if (!Array.isArray(data)) return [];
  return data.filter(
    (e): e is ReviewListEntry =>
      e !== null &&
      typeof e === "object" &&
      typeof (e as { slug?: unknown }).slug === "string",
  );
}

/** The location of a comment in a review, taken from the first line of its message. */
export interface ReplyTarget {
  label?: string;
  path?: string;
  line?: number;
  side?: "new" | "old";
}

/** One reply to a review comment; the location comes as separate parameters. */
export async function runReply(
  target: ReplyTarget,
  text: string,
  cwd: string,
  signal: AbortSignal | undefined = undefined,
  runner: TuicrRunner = defaultRunner,
): Promise<TuicrProcResult> {
  const { label, path, line, side } = target;
  if (side !== undefined && line === undefined) {
    throw new UsageError("side requires line");
  }
  if (line !== undefined && path === undefined) {
    throw new UsageError("line requires path");
  }
  const slug = resolveReplySlug(await reviewList(cwd, runner), label ?? null);
  const argv = replyArgv(
    slug,
    path ?? null,
    line !== undefined ? String(line) : null,
    side ?? null,
    text,
  );
  return runner(argv, cwd, signal);
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}