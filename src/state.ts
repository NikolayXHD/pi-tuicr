/**
 * Watching snapshot: which review comments have been delivered.
 *
 * The file is keyed by the directory, so every pi session of the directory
 * shares one delivered snapshot: a new session does not resend the comments
 * an earlier session already delivered. The snapshot survives /reload and
 * resume — the directory does not change.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { Comment } from "./reviews.ts";

export const defaultStateDir = join(homedir(), ".cache", "tuicr-notify");

/** Watch key: the directory the watch runs in. */
export function notifyKey(cwd: string): string {
  return createHash("sha1").update(safeRealpath(cwd)).digest("hex").slice(0, 16);
}

/** realpath tolerates a missing directory: the key is needed before creation. */
function safeRealpath(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

/** Snapshot store, shared by the Watcher and the tests. */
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
    private readonly log: (message: string) => void = () => {},
  ) {
    this.path = join(stateDir, `${notifyKey(cwd)}.json`);
    this.data = this.load();
  }

  /** Comments of this review delivered before us (by previous runs). */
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

  /** Remember the review snapshot after a delta was delivered successfully. */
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
        `state not read (${messageOf(e)}) — delivered comments will arrive again`,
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
      this.log(`state not written (${messageOf(e)}) — restart protection lost`);
    }
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}