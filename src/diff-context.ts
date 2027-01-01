/**
 * Пересборка дифф-контекста line-комментариев ревью tuicr.
 *
 * TUI считает дифф из git на лету и в файл сессии его не пишет — только
 * якоря (path/line/side). Здесь пересобирается тот же источник:
 * `git diff -U3` по границам ревью (3 — дефолт git и libgit2, которым
 * пользуется TUI), плюс два случая, которые TUI обрабатывает сам:
 *
 * - корневой коммит (нет родителя) диффится с пустым деревом;
 * - синтетический файл `Commit Message (<sha>)` — это сообщение коммита.
 *
 * Политика: непонятная ситуация — DiffContextError (строка «ошибка: …» в
 * сообщении), не тихая деградация. Источники, которые сознательно не
 * поддерживаются (все известные, кроме `commit_range`), дают голые блоки.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { Comment, TuicrSession } from "./reviews.ts";

import { anchor } from "./format.ts";

const execFileAsync = promisify(execFile);

/** Дефолт git/libgit2: столько контекста показывает TUI. */
const CONTEXT_WIDTH = 3;
/** Отступ по обе стороны от якоря: сплошные добавления не шлём целиком. */
const MAX_ANCHOR_WINDOW = 8;
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const ERROR_PREFIX = "ошибка: не удалось собрать дифф-контекст";
/**
 * SessionDiffSource модели tuicr (serde snake_case). Контекст собираем
 * только для commit_range; остальные известные источники сознательно не поддерживаются.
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
/** Запас на большой дифф одного файла: execFile по умолчанию мал. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export class DiffContextError extends Error {}

/** Границы диффа ревью: старейший и новейший коммиты группы. */
export interface DiffRevs {
  repoPath: string;
  baseCommit: string;
  headCommit: string;
}

/**
 * Границы диффа сессии; null — источник сознательно не поддерживается.
 *
 * Непонятная сессия (неизвестный источник, невалидный commit_range,
 * расхождение base_commit) — DiffContextError.
 */
export function diffRevs(data: TuicrSession): DiffRevs | null {
  let source: unknown = data.diff_source;
  if (source === undefined || source === null) {
    source = "working_tree"; // serde default модели tuicr
  }
  if (typeof source !== "string" || !KNOWN_SOURCES.has(source)) {
    throw new DiffContextError(`неизвестный источник диффа: ${repr(source)}`);
  }
  if (source !== "commit_range") return null;
  const commits = data.commit_range;
  if (!Array.isArray(commits) || commits.length === 0) {
    throw new DiffContextError(`commit_range пуст или не список: ${repr(commits)}`);
  }
  if (!commits.every((c) => typeof c === "string")) {
    throw new DiffContextError("commit_range: не все элементы — строки");
  }
  // commit_range хранится от старых к новым, base_commit сессии — новейший
  if (data.base_commit !== commits[commits.length - 1]) {
    throw new DiffContextError(
      `base_commit ${repr(data.base_commit)} != последний элемент commit_range ${repr(commits[commits.length - 1])}`,
    );
  }
  const repo = data.repo_path;
  if (typeof repo !== "string") {
    throw new DiffContextError(`repo_path отсутствует или не строка: ${repr(repo)}`);
  }
  return { repoPath: repo, baseCommit: commits[0]!, headCommit: commits[commits.length - 1]! };
}

/** (revs, null) либо (null, «ошибка: …») — вызывать один раз за сессию. */
export async function sessionRevs(
  data: TuicrSession,
): Promise<{ revs: DiffRevs | null; error: string | null }> {
  try {
    return { revs: diffRevs(data), error: null };
  } catch (e) {
    if (e instanceof DiffContextError) return { revs: null, error: `ошибка: ${e.message}` };
    throw e;
  }
}

/**
 * Строки контекста вокруг строки `line` стороны `side`.
 *
 * Рендер: отступ 4 пробела, маркер `>>` на строке якоря, отступ по обе стороны от якоря — до MAX_ANCHOR_WINDOW строк
 * (обрезка помечена `...`). У hunk'а первой строкой идёт `@@`-заголовок (он даёт номера строк), у синтетического
 * сообщения коммита заголовка нет. Все сбои — DiffContextError.
 */
export async function hunkFor(
  revs: DiffRevs,
  path: string,
  line: string,
  side: string | null,
): Promise<string[]> {
  if (side !== "new" && side !== "old") {
    throw new DiffContextError(`side должен быть 'new' или 'old': ${repr(side)}`);
  }
  const trimmedLine = String(line).trim();
  if (!/^[+-]?\d+$/.test(trimmedLine)) {
    throw new DiffContextError(`некорректный номер строки: ${repr(line)}`);
  }
  const lineNo = parseInt(trimmedLine, 10);
  const commitMessage = COMMIT_MESSAGE_RE.exec(path);
  if (commitMessage) {
    return commitMessageBlock(revs, commitMessage[1]!, lineNo);
  }
  const hunks = [...parseHunks(await gitDiff(revs, path))];
  if (hunks.length === 0) {
    throw new DiffContextError(`дифф не содержит hunk: '${path}'`);
  }
  for (const hunk of hunks) {
    const body = hunk.lines.slice(1);
    const idx = anchorIndex(body, hunk.old, hunk.new, lineNo, side);
    if (idx !== null) return renderWindow(hunk.lines[0]!, body, idx);
  }
  throw new DiffContextError(`строка ${lineNo} не найдена в диффе: '${path}'`);
}

/**
 * Блок контекста на каждый line-комментарий: hunk или строка ошибки.
 *
 * revs=null — источник сознательно не поддерживается: без контекста и без
 * ошибок. Все сбои пересборки ловятся и становятся отступленной строкой
 * «ошибка: …»; наружу ничего не падает.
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
        `    ${ERROR_PREFIX} для ${anchor(c)}: ${e.message}`,
      ]);
    }
  }
  return contexts;
}

/** Блок синтетического файла сообщения коммита (TUI рисует его без хунка). */
async function commitMessageBlock(
  revs: DiffRevs,
  shortSha: string,
  lineNo: number,
): Promise<string[]> {
  const text = await git(revs, ["log", "-1", "--format=%B", shortSha], "log");
  const body = splitLines(text.replace(/\n+$/, "")).map((raw) => ` ${raw}`);
  if (lineNo < 1 || lineNo > body.length) {
    throw new DiffContextError(
      `строка ${lineNo} не найдена в сообщении коммита: ${shortSha}`,
    );
  }
  return renderWindow(null, body, lineNo - 1);
}

/** `git diff` по границам ревью; корневой коммит — против пустого дерева. */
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

/** У старейшего коммита ревью нет родителя. */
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

/** Hunk'и unified diff'а: old/new-стартовые номера и строки (с @@). */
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

/** Индекс строки якоря внутри тела hunk'а (null, если не покрыта). */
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
 * Блок: заголовок (если он есть у hunk'а) и окно вокруг якоря.
 *
 * Отступ по обе стороны от якоря — до MAX_ANCHOR_WINDOW строк; обрезка помечена `...`, полные
 * границы hunk'а видны в `@@`-заголовке.
 */
function renderWindow(header: string | null, body: string[], idx: number): string[] {
  const block: string[] = header !== null ? [`    ${header}`] : [];
  const first = Math.max(0, idx - MAX_ANCHOR_WINDOW);
  const last = Math.min(body.length, idx + MAX_ANCHOR_WINDOW + 1);
  if (first > 0) block.push("    ...");
  for (let i = first; i < last; i += 1) {
    const marker = i === idx ? ">> " : "";
    block.push(`    ${marker}${body[i]}`);
  }
  if (last < body.length) block.push("    ...");
  return block;
}


/** Отображение значения в сообщении об ошибке: строка в кавычках, остальное — как JSON. */
function repr(value: unknown): string {
  if (typeof value === "string") {
    return value.includes("'") ? JSON.stringify(value) : `'${value}'`;
  }
  if (value === undefined) return "undefined";
  const json = JSON.stringify(value);
  return json === undefined ? String(value) : json;
}

/** Разбиение на строки по CRLF/CR/LF; завершающий разделитель хвостовой пустой строки не даёт. */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const parts = text.split(/\r\n|\r|\n/);
  if (parts.at(-1) === "") parts.pop();
  return parts;
}
