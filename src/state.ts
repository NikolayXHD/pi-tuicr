/**
 * Watching snapshot: which review comments have been delivered.
 *
 * The file is keyed by the directory, so every pi session of the directory
 * shares one delivered snapshot: a new session does not resend the comments
 * an earlier session already delivered. The snapshot survives /reload and
 * resume — the directory does not change.
 */

import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import type { Comment } from "./reviews.ts";

export const defaultStateDir = join(homedir(), ".cache", "tuicr-notify");

/** A lock older than this is treated as abandoned by a crashed session. */
const LOCK_STALE_MS = 60_000;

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

/**
 * Delivered-snapshot store plus the per-directory lock that serialises the
 * deliver cycle across concurrent sessions of the directory. Shared by the
 * Watcher and the tests.
 */
export interface SeenStore {
  seen(slug: string): Set<string>;
  update(slug: string, snapshot: Map<string, Comment>): void;
  /** Re-read the snapshot from disk: another session may have delivered. */
  reload(): void;
  /** Take the directory lock for the deliver cycle; false when it is busy. */
  tryAcquire(): boolean;
  /** Release the directory lock. */
  release(): void;
}

export class NotifyState implements SeenStore {
  private readonly path: string;
  private readonly lockPath: string;
  private data: Record<string, Record<string, unknown>>;

  constructor(
    stateDir: string,
    cwd: string,
    private readonly log: (message: string) => void = () => {},
  ) {
    const key = notifyKey(cwd);
    this.path = join(stateDir, `${key}.json`);
    this.lockPath = join(stateDir, `${key}.lock`);
    this.data = this.load();
  }

  /** Re-read the snapshot: concurrent sessions share the file. */
  reload(): void {
    this.data = this.load();
  }

  /** Serialise the deliver cycle across concurrent sessions of the directory. */
  tryAcquire(): boolean {
    this.ensureStateDir();
    if (this.writeLock()) return true;
    if (!isStaleLock(this.lockPath)) return false;
    // Abandoned by a crashed session: drop it and take it once.
    try {
      unlinkSync(this.lockPath);
    } catch {
      return false;
    }
    return this.writeLock();
  }

  release(): void {
    try {
      unlinkSync(this.lockPath);
    } catch {
      // not held or already removed
    }
  }

  private writeLock(): boolean {
    try {
      writeFileSync(this.lockPath, String(process.pid), { flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      this.log(`lock not taken (${messageOf(e)})`);
      return false;
    }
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
      this.ensureStateDir();
      writeFileSync(this.path, JSON.stringify(this.data));
    } catch (e) {
      this.log(`state not written (${messageOf(e)}) — restart protection lost`);
    }
  }

  /** Best-effort state directory creation; real failures surface in writeLock/write. */
  private ensureStateDir(): void {
    try {
      mkdirSync(join(this.lockPath, ".."), { recursive: true });
    } catch {
      // best-effort
    }
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** True when the lock file exists and is older than LOCK_STALE_MS. */
function isStaleLock(lockPath: string): boolean {
  try {
    return Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}