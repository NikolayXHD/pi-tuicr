/**
 * The watch loop: all open reviews of the directory, deltas of new comments.
 *
 * While reviews are open in the directory, the watch reads their session
 * files and sends blocks of new comments with the review label to the pi
 * session. The extension owns the lifecycle: session_start starts the watch,
 * session_shutdown stops it. Each session keeps its own delivered snapshot on
 * disk: a fresh session baselines the comments already open instead of
 * delivering them, and a resumed session does not resend the known.
 */

import {
  defaultTuicrPaths,
  entriesBySlug,
  extractComments,
  openSessions,
  readSessionFile,
  reviewLabel,
  type Comment,
  type OpenSession,
  type TuicrPaths,
} from "./reviews.ts";
import {
  buildContexts as buildRealContexts,
  sessionRevs,
  type DiffRevs,
} from "./diff-context.ts";
import { formatCommentMessage } from "./format.ts";
import { NotifyState, defaultStateDir, type SeenStore } from "./state.ts";

const POLL_INTERVAL_MS = 1000;
const MAX_CONSECUTIVE_READ_ERRORS = 10;
/** The source word is embedded into the body of the first line: a whole line for the source wastes vertical space. */
const SOURCE_PREFIX = "tuicr: ";

export interface WatcherOptions {
  cwd: string;
  sessionId: string;
  paths?: TuicrPaths;
  store?: SeenStore;
  deliver: (text: string) => void | Promise<void>;
  log?: (message: string) => void;
  pollIntervalMs?: number;
  /** Test injection point: open reviews of the directory. */
  listOpenSessions?: (cwd: string, paths: TuicrPaths) => Promise<OpenSession[]>;
  /** Test injection point: diff context rebuild. */
  buildContexts?: (
    revs: DiffRevs | null,
    comments: Comment[],
  ) => Promise<Map<string, string[]>>;
}

interface WatchedReview {
  slug: string;
  seen: Set<string>;
  revs: DiffRevs | null;
  revsSet: boolean;
  revsError: string | null;
  readErrors: number;
}

export class Watcher {
  private readonly cwd: string;
  private readonly paths: TuicrPaths;
  private readonly log: (message: string) => void;
  private readonly store: SeenStore;
  private readonly deliver: (text: string) => void | Promise<void>;
  private readonly pollIntervalMs: number;
  private readonly listOpenSessions: (cwd: string, paths: TuicrPaths) => Promise<OpenSession[]>;
  private readonly buildContexts: (
    revs: DiffRevs | null,
    comments: Comment[],
  ) => Promise<Map<string, string[]>>;
  private readonly cards = new Map<string, WatchedReview>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private running = false;
  private ticking = false;
  private baselined = false;

  constructor(options: WatcherOptions) {
    this.cwd = options.cwd;
    this.paths = options.paths ?? defaultTuicrPaths;
    this.log = options.log ?? (() => {});
    this.store =
      options.store ??
      new NotifyState(
        defaultStateDir,
        this.cwd,
        options.sessionId,
        (message) => this.log(message),
      );
    this.deliver = options.deliver;
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.listOpenSessions = options.listOpenSessions ?? openSessions;
    this.buildContexts = options.buildContexts ?? buildRealContexts;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** The next tick is planned after the current one finishes, so ticks do not overlap. */
  private async loop(): Promise<void> {
    await this.tick();
    if (!this.stopped) {
      this.timer = setTimeout(() => void this.loop(), this.pollIntervalMs);
    }
  }

  /** One watch cycle; a public method — the tests drive it. */
  async tick(): Promise<void> {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      const sessions = await this.listOpenSessions(this.cwd, this.paths);
      const grouped = entriesBySlug(sessions);
      // The baseline window is the first tick of a fresh session: the
      // comments already open are recorded as seen without being delivered,
      // so a new session does not flood with old comments. A resumed
      // session (stored snapshot) delivers everything it has not seen yet.
      const baseline = !this.baselined && !this.store.hasPriorState();
      this.baselined = true;
      for (const slug of [...grouped.keys()].sort()) {
        if (this.stopped) return;
        const card = this.cards.get(slug) ?? {
          slug,
          seen: this.store.seen(slug),
          revs: null,
          revsSet: false,
          revsError: null,
          readErrors: 0,
        };
        this.cards.set(slug, card);
        await this.pollReview(card, grouped.get(slug)!, baseline);
      }
    } catch (e) {
      this.log(`watch loop error: ${messageOf(e)}`);
    } finally {
      this.ticking = false;
    }
  }

  private async pollReview(
    card: WatchedReview,
    entries: OpenSession[],
    baseline: boolean,
  ): Promise<void> {
    const fresh = new Map<string, Comment>();
    for (const entry of entries) {
      let data;
      try {
        data = await readSessionFile(entry.path);
      } catch (e) {
        card.readErrors += 1;
        this.log(
          `review ${card.slug}: file ${entry.path} unreadable (${card.readErrors}): ${messageOf(e)}`,
        );
        if (card.readErrors === MAX_CONSECUTIVE_READ_ERRORS && !this.stopped) {
          await this.deliver(
            `${SOURCE_PREFIX}[${reviewLabel(card.slug)}] cannot read the review file (${card.readErrors} times in a row): ${messageOf(e)}`,
          );
        }
        continue;
      }
      card.readErrors = 0;
      if (!card.revsSet && !baseline) {
        card.revsSet = true;
        const { revs, error } = await sessionRevs(data);
        card.revs = revs;
        card.revsError = error;
      }
      for (const [cid, comment] of extractComments(data)) {
        fresh.set(cid, comment);
      }
    }
    if (baseline) {
      // Fresh session: these comments predate the session — record them as
      // seen so they are not delivered.
      for (const cid of fresh.keys()) card.seen.add(cid);
      this.store.update(card.slug, fresh);
      return;
    }
    const added = [...fresh.keys()].filter((cid) => !card.seen.has(cid));
    if (added.length === 0) return;
    const contexts = await this.buildContexts(
      card.revs,
      added.map((cid) => fresh.get(cid)!),
    );
    for (let i = 0; i < added.length; i += 1) {
      if (this.stopped) return;
      let message = formatCommentMessage(
        fresh.get(added[i]!)!,
        reviewLabel(card.slug),
        contexts,
      );
      if (card.revsError && i === 0) message += `\n${card.revsError}`;
      await this.deliver(message);
    }
    for (const cid of fresh.keys()) card.seen.add(cid);
    this.store.update(card.slug, fresh);
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}