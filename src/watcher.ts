/**
 * Цикл наблюдения: все живые ревью каталога, дельты новых комментариев.
 *
 * Пока в каталоге открыто ревью, наблюдение читает их файлы сессий и шлёт
 * в сессию блоки новых комментариев с меткой ревью. Живьёй владеет
 * расширение (session_start/session_shutdown), поэтому здесь нет ни
 * вотчдога, ни запаса на рестарт. Состояние наблюдения (слепок
 * доставленного) лежит на диске — перезапуск не рассылает известное
 * повторно.
 */

import {
  defaultTuicrPaths,
  entriesBySlug,
  extractComments,
  liveSessions,
  readSessionFile,
  reviewLabel,
  type Comment,
  type LiveEntry,
  type TuicrPaths,
} from "./reviews.ts";
import {
  buildContexts as buildRealContexts,
  sessionRevs,
  type DiffRevs,
} from "./diff-context.ts";
import { formatDelta } from "./format.ts";
import { NotifyState, defaultStateDir, type SeenStore } from "./state.ts";

const POLL_INTERVAL_MS = 1000;
const MAX_CONSECUTIVE_READ_ERRORS = 10;

export interface WatcherOptions {
  cwd: string;
  sessionId: string;
  paths?: TuicrPaths;
  store?: SeenStore;
  deliver: (text: string) => void | Promise<void>;
  log?: (message: string) => void;
  pollIntervalMs?: number;
  /** Точка инъекции для тестов: живые ревью каталога. */
  listLiveSessions?: (cwd: string, paths: TuicrPaths) => Promise<LiveEntry[]>;
  /** Точка инъекции для тестов: пересборка дифф-контекста. */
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
  private readonly store: SeenStore;
  private readonly deliver: (text: string) => void | Promise<void>;
  private readonly log: (message: string) => void;
  private readonly pollIntervalMs: number;
  private readonly listLiveSessions: (cwd: string, paths: TuicrPaths) => Promise<LiveEntry[]>;
  private readonly buildContexts: (
    revs: DiffRevs | null,
    comments: Comment[],
  ) => Promise<Map<string, string[]>>;
  private readonly cards = new Map<string, WatchedReview>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: WatcherOptions) {
    this.cwd = options.cwd;
    this.paths = options.paths ?? defaultTuicrPaths;
    this.store =
      options.store ??
      new NotifyState(defaultStateDir, this.cwd, options.sessionId);
    this.deliver = options.deliver;
    this.log = options.log ?? (() => {});
    this.pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.listLiveSessions = options.listLiveSessions ?? liveSessions;
    this.buildContexts = options.buildContexts ?? buildRealContexts;
  }

  start(): void {
    if (this.timer !== null) return;
    this.stopped = false;
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Один цикл наблюдения; публичный метод — им управляют тесты. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    try {
      const sessions = await this.listLiveSessions(this.cwd, this.paths);
      const grouped = entriesBySlug(sessions);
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
        await this.pollReview(card, grouped.get(slug)!);
      }
    } catch (e) {
      this.log(`наблюдение: ошибка цикла — ${messageOf(e)}`);
    }
  }

  private async pollReview(
    card: WatchedReview,
    entries: LiveEntry[],
  ): Promise<void> {
    const fresh = new Map<string, Comment>();
    for (const entry of entries) {
      let data;
      try {
        data = await readSessionFile(entry.path);
      } catch (e) {
        card.readErrors += 1;
        this.log(
          `ревью ${card.slug}: файл ${entry.path} не читается (${card.readErrors}): ${messageOf(e)}`,
        );
        if (card.readErrors === MAX_CONSECUTIVE_READ_ERRORS) {
          await this.deliver(
            `[${reviewLabel(card.slug)}] файл сессии не читается ${card.readErrors} раз подряд: ${messageOf(e)}`,
          );
        }
        continue;
      }
      card.readErrors = 0;
      if (!card.revsSet) {
        card.revsSet = true;
        const { revs, error } = await sessionRevs(data);
        card.revs = revs;
        card.revsError = error;
      }
      for (const [cid, comment] of extractComments(data)) {
        fresh.set(cid, comment);
      }
    }
    const added = [...fresh.keys()].filter((cid) => !card.seen.has(cid));
    if (added.length === 0) return;
    const contexts = await this.buildContexts(
      card.revs,
      added.map((cid) => fresh.get(cid)!),
    );
    let message = formatDelta(added, fresh, contexts, reviewLabel(card.slug));
    if (card.revsError) message += `\n${card.revsError}`;
    await this.deliver(message);
    card.seen = new Set(fresh.keys());
    this.store.update(card.slug, fresh);
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}