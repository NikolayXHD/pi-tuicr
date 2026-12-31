/**
 * Слепок наблюдения: какие комментарии ревью доставлены в сессию.
 *
 * Файл ключуется парой «каталог + pi-сессия» и переживает /reload и resume
 * той же сессии: известные комментарии не рассылаются повторно. Лок не
 * нужен: наблюдение запускает расширение, а не ручной запуск из bash,
 * и по одному на сессию.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { Comment } from "./reviews.ts";

export const defaultStateDir = join(homedir(), ".cache", "tuicr-notify");

/** Ключ наблюдателя: каталог и целевая pi-сессия, к которой шлём. */
export function notifyKey(cwd: string, target: string): string {
  const raw = `${safeRealpath(cwd)}\0${target}`;
  return createHash("sha1").update(raw).digest("hex").slice(0, 16);
}

/** realpath терпим к отсутствующему каталогу: ключ нужен и до его создания. */
function safeRealpath(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

/** Хранилище слепка, общее для Watcher и тестов. */
export interface SeenStore {
  seen(slug: string): Set<string>;
  update(slug: string, snapshot: Map<string, Comment>): void;
}

export class NotifyState implements SeenStore {
  private readonly path: string;
  private data: Record<string, Record<string, unknown>>;

  constructor(
    stateDir: string,
    cwd: string,
    target: string,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.path = join(stateDir, `${notifyKey(cwd, target)}.json`);
    this.data = this.load();
  }

  /** Комментарии этого ревью, доставленные до нас (по прошлым запускам). */
  seen(slug: string): Set<string> {
    const stored = this.data[slug];
    if (
      stored === null ||
      typeof stored !== "object" ||
      Array.isArray(stored)
    ) {
      return new Set();
    }
    return new Set(Object.keys(stored));
  }

  /** Запомнить слепок ревью после успешной отправки дельты. */
  update(slug: string, snapshot: Map<string, Comment>): void {
    const plain: Record<string, unknown> = {};
    for (const [cid, comment] of snapshot) plain[cid] = { ...comment };
    this.data[slug] = plain;
    this.write();
  }

  private load(): Record<string, Record<string, unknown>> {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch {
      return {};
    }
    if (!raw.trim()) return {};
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      this.log(
        `состояние не прочитано (${messageOf(e)}) — уже доставленные комментарии придут повторно`,
      );
      return {};
    }
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
      return {};
    }
    return data as Record<string, Record<string, unknown>>;
  }

  private write(): void {
    try {
      mkdirSync(join(this.path, ".."), { recursive: true });
      writeFileSync(this.path, JSON.stringify(this.data));
    } catch (e) {
      this.log(`состояние не записано (${messageOf(e)}) — защита от перезапуска потеряна`);
    }
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}