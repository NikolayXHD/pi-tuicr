/**
 * Форматирование дельт и списков комментариев: адреса-якоря, блоки,
 * русская плюрализация заголовка.
 */

import type { Comment } from "./reviews.ts";

/** Якорь комментария (без метки ревью): `путь:строка +` или `-`, `путь`, `review`. */
export function anchor(c: Comment): string {
  if (c.path === null) return "review";
  if (c.line === null) return c.path;
  const sign = c.side === "old" ? "-" : "+";
  return `${c.path}:${c.line} ${sign}`;
}

/** Один блок на новый комментарий: «адрес — текст», под ним строки контекста. */
export function formatDelta(
  added: string[],
  fresh: Map<string, Comment>,
  contexts?: Map<string, string[]> | null,
  label?: string | null,
): string {
  const blocks = added.map((cid) => {
    const c = fresh.get(cid)!;
    return withContext(
      `${labelPrefix(label)}${anchor(c)} — ${c.content}`,
      c,
      contexts,
    );
  });
  return blocks.join("\n");
}

/**
 * Один блок на комментарий: «адрес [автор время]», текст, строки контекста.
 * С меткой — сверху заголовок сессии (метка, число комментариев);
 * комментариев нет — заголовок всё равно печатается, сессия не исчезает.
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
  const header = `ревью [${label}]: ${comments.length} ${commentsWord(comments.length)}`;
  return header + (body ? `\n\n${body}` : "");
}

/** Склонение «комментарий» под число: 1 / 2–4 / остальные. */
export function commentsWord(n: number): string {
  if (n % 10 === 1 && n % 100 !== 11) return "комментарий";
  if (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)) {
    return "комментария";
  }
  return "комментариев";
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
  return `${body}\n${contexts.get(c.id)!.join("\n")}`;
}