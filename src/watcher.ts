/**
 * Цикл наблюдения: все открытые ревью каталога, дельты новых комментариев.
 *
 * Пока в каталоге открыты ревью, наблюдение читает их файлы сессий и шлёт
 * в pi-сессию блоки новых комментариев с меткой ревью. Жизненным циклом
 * владеет расширение (session_start/session_shutdown), поэтому здесь нет
 * ни вотчдога, ни запаса на перезапуск. Состояние наблюдения (слепок
 * доставленного) лежит на диске — перезапуск не рассылает известное
 * повторно.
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
import { formatDelta } from "./format.ts";
import { NotifyState, defaultStateDir, type SeenStore } from "./state.ts";

const POLL_INTERVAL_MS = 1000;
const MAX_CONSECUTIVE_READ_ERRORS = 10;
/** Заголовки доставляемых сообщений: сообщение называет себя, иначе модель не связывает блок с инструкциями. */
const DELTA_HEADER = "tuicr: новые комментарии ревью";
const READ_ERROR_HEADER = "tuicr: ошибка чтения файла ревью";

export interface WatcherOptions {
  cwd: string;
  sessionId: string;
  paths?: TuicrPaths;
  store?: SeenStore;
  deliver: (text: string) => void | Promise<void>;
  log?: (message: string) => void;
  pollIntervalMs?: number;
  /** Точка инъекции для тестов: открытые ревью каталога. */
  listOpenSessions?: (cwd: string, paths: TuicrPaths) => Promise<OpenSession[]>;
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

  constructor(options: WatcherOptions) {
    this.cwd = options.cwd;
    this.paths = options.paths ?? defaultTuicrPaths;
    this.log = options.log ?? (() => {});
    this.store =
      options.store ??
      new NotifyState(defaultStateDir, this.cwd, options.sessionId, (message) =>
        this.log(message),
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

  /** Следующий тик планируется после завершения текущего, чтобы тики не накладывались. */
  private async loop(): Promise<void> {
    await this.tick();
    if (!this.stopped) {
      this.timer = setTimeout(() => void this.loop(), this.pollIntervalMs);
    }
  }

  /** Один цикл наблюдения; публичный метод — им управляют тесты. */
  async tick(): Promise<void> {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      const sessions = await this.listOpenSessions(this.cwd, this.paths);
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
    } finally {
      this.ticking = false;
    }
  }

  private async pollReview(
    card: WatchedReview,
    entries: OpenSession[],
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
        if (card.readErrors === MAX_CONSECUTIVE_READ_ERRORS && !this.stopped) {
          await this.deliver(
            `${READ_ERROR_HEADER}\n\n[${reviewLabel(card.slug)}] не удаётся прочитать файл ревью (${card.readErrors} раз подряд): ${messageOf(e)}`,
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
    if (this.stopped) return;
    let message = formatDelta(added, fresh, contexts, reviewLabel(card.slug));
    if (card.revsError) message += `\n${card.revsError}`;
    await this.deliver(`${DELTA_HEADER}\n\n${message}`);
    for (const cid of fresh.keys()) card.seen.add(cid);
    this.store.update(card.slug, fresh);
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}