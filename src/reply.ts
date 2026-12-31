/** Отправка ответа: метка ревью, якорь, tuicr review add. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { REPLY_USERNAME, UsageError } from "./reviews.ts";

const execFileAsync = promisify(execFile);

const LABEL_RE = /^\[([^\]]+)\]\s+/;
const ANCHOR_RE = /^(.+):(\d+)( [+-])?$/;
/** Вывод `tuicr review list` — все сессии каталога; дефолтный запас мал. */
const TUICR_MAX_BUFFER = 16 * 1024 * 1024;

/** Запись из `tuicr review list`. */
export interface ReviewListEntry {
  slug: string;
  active?: boolean;
  updated_at?: string;
}

export interface Anchor {
  path: string | null;
  line: string | null;
  side: string | null;
}

export interface Address extends Anchor {
  label: string | null;
}

export interface ReplyResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Разбор адреса дельты: '[метка] якорь' либо просто якорь.
 *
 * 'review' — комментарий к ревью; 'P:N' — к строке; 'P' — к файлу.
 * Адрес строки несёт знак диффа после пробела: 'P:N +' (добавленная)
 * или 'P:N -' (удалённая).
 */
export function parseAddress(address: string): Address {
  const labelMatch = LABEL_RE.exec(address);
  const label = labelMatch ? labelMatch[1]! : null;
  const rest = labelMatch ? address.slice(labelMatch[0].length) : address;
  return { label, ...parseAnchor(rest) };
}

export function parseAnchor(address: string): Anchor {
  if (address === "review") return { path: null, line: null, side: null };
  const m = ANCHOR_RE.exec(address);
  if (m) {
    const sign = (m[3] ?? "").trim();
    const side = sign === "-" ? "old" : sign === "+" ? "new" : null;
    return { path: m[1]!, line: m[2]!, side };
  }
  return { path: address, line: null, side: null };
}

/**
 * Slug ревью по метке; без метки — единственное активное (или свежее).
 *
 * Метка сравнивается с хвостом slug'а строго (`endsWith('@' + метка)`):
 * метки содержат точки (диапазон ревизий), шаблоном их сравнивать нельзя.
 */
export function resolveReplySlug(
  list: ReviewListEntry[],
  label?: string | null,
): string {
  const data = list.filter(
    (e) => typeof e.slug === "string" && e.slug.includes("@"),
  );
  if (data.length === 0) {
    throw new UsageError("нет локальных ревью в текущем каталоге");
  }
  if (label !== null && label !== undefined) {
    const matches = data.filter((e) => e.slug.endsWith(`@${label}`));
    if (matches.length === 1) return matches[0]!.slug;
    if (matches.length === 0) {
      throw new UsageError(`метка ревью не найдена: '${label}'`);
    }
    throw new UsageError(
      `метка ревью не уникальна: '${label}'\n` +
        matches.map((e) => `  ${e.slug}`).join("\n"),
    );
  }
  const active = data.filter((e) => e.active);
  if (active.length === 1) return active[0]!.slug;
  if (active.length > 1) {
    throw new UsageError(
      "несколько активных ревью:\n" +
        active.map((e) => `  ${e.slug} (updated ${e.updated_at})`).join("\n"),
    );
  }
  const latest = data.reduce((best, e) =>
    String(e.updated_at ?? "") >= String(best.updated_at ?? "") ? e : best,
  );
  return latest.slug;
}

/** Argv вызова `tuicr review add` по resolved-адресу. */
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

/** Сессии каталога из `tuicr review list`. */
export async function reviewList(): Promise<ReviewListEntry[]> {
  let stdout: string;
  try {
    stdout = (
      await execFileAsync("tuicr", ["review", "list"], {
        maxBuffer: TUICR_MAX_BUFFER,
        encoding: "utf8",
      })
    ).stdout;
  } catch (e) {
    throw tuicrFailure("tuicr review list", e);
  }
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch (e) {
    throw new UsageError(`tuicr review list: не JSON: ${messageOf(e)}`);
  }
  if (!Array.isArray(data)) return [];
  return data.filter(
    (e): e is ReviewListEntry =>
      e !== null && typeof e === "object" && typeof (e as { slug?: unknown }).slug === "string",
  );
}

/** Одна реплика в ревью по адресу (с меткой или без неё). */
export async function runReply(address: string, text: string): Promise<ReplyResult> {
  const { label, path, line, side } = parseAddress(address);
  const slug = resolveReplySlug(await reviewList(), label);
  const argv = replyArgv(slug, path, line, side, text);
  try {
    const proc = await execFileAsync("tuicr", argv, {
      maxBuffer: TUICR_MAX_BUFFER,
      encoding: "utf8",
    });
    return { code: 0, stdout: proc.stdout, stderr: proc.stderr };
  } catch (e) {
    const err = e as { code?: unknown; stdout?: string; stderr?: string };
    if (typeof err.code !== "number") throw new UsageError(messageOf(e));
    return {
      code: err.code,
      stdout: err.stdout ?? "",
      stderr: (err.stderr ?? "").trim(),
    };
  }
}

function tuicrFailure(what: string, e: unknown): UsageError {
  const err = e as { code?: unknown; stderr?: string; message?: string };
  if (typeof err.code === "number") {
    const stderr = String(err.stderr ?? "").trim();
    return new UsageError(
      `${what} завершился с кодом ${err.code}` + (stderr ? `: ${stderr}` : ""),
    );
  }
  return new UsageError(`не удалось запустить ${what}: ${messageOf(e)}`);
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}