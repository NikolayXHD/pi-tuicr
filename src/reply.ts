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

/** Результат вызова tuicr CLI. */
export interface TuicrProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Точка инъекции для тестов: вызов tuicr CLI в cwd сессии (не процесса
 * pi — при resume каталоги могут расходиться).
 */
export type TuicrRunner = (
  argv: string[],
  cwd: string,
  signal: AbortSignal | undefined,
) => Promise<TuicrProcResult>;

const defaultRunner: TuicrRunner = async (argv, cwd, signal) => {
  const program = argv[0];
  if (program === undefined) throw new UsageError("пустой argv tuicr");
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
      throw new UsageError(`не удалось запустить ${program}: ${messageOf(e)}`);
    }
    return {
      code: err.code,
      stdout: err.stdout ?? "",
      stderr: String(err.stderr ?? "").trim(),
    };
  }
};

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
 * Slug ревью по метке; без метки — единственное открытое (или самое свежее).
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
      `метка ревью неуникальна: '${label}'\n` +
        matches.map((e) => `  ${e.slug}`).join("\n"),
    );
  }
  const active = data.filter((e) => e.active);
  if (active.length === 1) return active[0]!.slug;
  if (active.length > 1) {
    throw new UsageError(
      "несколько открытых ревью:\n" +
        active.map((e) => `  ${e.slug} (обновлено ${e.updated_at})`).join("\n"),
    );
  }
  const latest = data.reduce((best, e) =>
    String(e.updated_at ?? "") > String(best.updated_at ?? "") ? e : best,
  );
  return latest.slug;
}

/** Аргументы вызова `tuicr review add` по разобранному адресу. */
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
export async function reviewList(
  cwd: string,
  runner: TuicrRunner = defaultRunner,
): Promise<ReviewListEntry[]> {
  const result = await runner(["tuicr", "review", "list"], cwd, undefined);
  if (result.code !== 0) {
    throw new UsageError(
      `tuicr review list завершился с кодом ${result.code}` +
        (result.stderr ? `: ${result.stderr}` : ""),
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(result.stdout);
  } catch (e) {
    throw new UsageError(`tuicr review list: некорректный JSON: ${messageOf(e)}`);
  }
  if (!Array.isArray(data)) return [];
  return data.filter(
    (e): e is ReviewListEntry =>
      e !== null &&
      typeof e === "object" &&
      typeof (e as { slug?: unknown }).slug === "string",
  );
}

/** Одна реплика в ревью по адресу (с меткой или без неё). */
export async function runReply(
  address: string,
  text: string,
  cwd: string,
  signal: AbortSignal | undefined = undefined,
  runner: TuicrRunner = defaultRunner,
): Promise<TuicrProcResult> {
  const { label, path, line, side } = parseAddress(address);
  const slug = resolveReplySlug(await reviewList(cwd, runner), label);
  const argv = replyArgv(slug, path, line, side, text);
  return runner(argv, cwd, signal);
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}