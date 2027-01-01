/**
 * Watching snapshot: which review comments have been delivered.
 *
 * The file is keyed by the pair «directory + pi session»: every session keeps
 * its own delivered snapshot, so sessions never interfere. A fresh session
 * (no stored snapshot) baselines the comments already open instead of
 * delivering them — it does not flood with old comments. /reload and resume
 * keep the session id and continue the stored snapshot.
 */

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { Comment } from "./reviews.ts";

export const defaultStateDir = join(homedir(), ".cache", "tuicr-notify");

/** Watch key: the directory and the pi session the watch belongs to. */
export function notifyKey(cwd: string, target: string): string {
  const raw = `${safeRealpath(cwd)}\0${target}`;
  return createHash("sha1").update(raw).digest("hex").slice(0, 16);
}

/** realpath tolerates a missing directory: the key is needed before creation. */
function safeRealpath(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

/** Delivered-snapshot store, shared by the Watcher and the tests. */
export interface SeenStore {
  seen(slug: string): Set<string>;
  update(slug: string, snapshot: Map<string, Comment>): void;
  /** True when a snapshot for this session was already stored: the watch
   * resumes it instead of baselining the comments currently open. */
  hasPriorState(): boolean;
}

export class NotifyState implements SeenStore {
  private readonly path: string;
  private readonly prior: boolean;
  private data: Record<string, Record<string, unknown>>;

  constructor(
    stateDir: string,
    cwd: string,
    target: string,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.path = join(stateDir, `${notifyKey(cwd, target)}.json`);
    this.prior = existsSync(this.path);
    this.data = this.load();
  }

  hasPriorState(): boolean {
    return this.prior;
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