import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { Watcher } from "../src/watcher.ts";
import type { SeenStore } from "../src/state.ts";
import type { Comment, LiveEntry } from "../src/reviews.ts";
import { sessionData, writeSessionFile } from "./helpers.ts";

const SLUG = "owner/repo@main/commits/aaa1111..aaa1111";
const LABEL = "main/commits/aaa1111..aaa1111";
const OTHER_SLUG = "owner/repo@main/worktree/bbb2222";

class FakeStore implements SeenStore {
  readonly data = new Map<string, Map<string, Comment>>();
  readonly updates: string[] = [];

  seen(slug: string): Set<string> {
    return new Set(this.data.get(slug)?.keys() ?? []);
  }

  update(slug: string, snapshot: Map<string, Comment>): void {
    this.data.set(slug, new Map(snapshot));
    this.updates.push(slug);
  }
}

interface Harness {
  watcher: Watcher;
  frames: string[];
  logs: string[];
  store: FakeStore;
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "tuicr-watch-"));
}

/**
 * Прогон цикла наблюдения: по одному набору живых сессий на тик, дальше
 * пусто. Доставка собирается в frames; контексты — подменные, чтобы не
 * звать git.
 */
async function harness(
  ticks: LiveEntry[][],
  options: { deliver?: (text: string, call: number) => void; contexts?: boolean } = {},
): Promise<Harness> {
  const dir = await tempDir();
  const frames: string[] = [];
  const logs: string[] = [];
  const store = new FakeStore();
  let tickIndex = 0;
  let deliverCalls = 0;
  const deliver = (text: string): void => {
    deliverCalls += 1;
    if (options.deliver) options.deliver(text, deliverCalls);
    else frames.push(text);
  };
  const watcher = new Watcher({
    cwd: dir,
    sessionId: "sess",
    store,
    deliver,
    log: (m) => logs.push(m),
    listLiveSessions: async () => ticks[tickIndex++] ?? [],
    buildContexts: options.contexts
      ? async (_revs, comments) =>
          new Map(comments.map((c) => [c.id, ["    ctx"]]))
      : async () => new Map(),
  });
  return { watcher, frames, logs, store };
}

describe("Watcher", () => {
  it("when new comment then frame has label and context", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "вопрос"));
    const h = await harness([[{ pid: 1, slug: SLUG, path }]], { contexts: true });
    await h.watcher.tick();
    expect(h.frames).toEqual([`[${LABEL}] src/a.py:1 + — вопрос\n    ctx`]);
  });

  it("when source unsupported then frame is bare", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "вопрос"));
    const h = await harness([[{ pid: 1, slug: SLUG, path }]]);
    await h.watcher.tick();
    expect(h.frames).toEqual([`[${LABEL}] src/a.py:1 + — вопрос`]);
  });

  it("when two reviews have comments then frames are sorted by slug", async () => {
    const dir = await tempDir();
    const a = await writeSessionFile(dir, "a.json", sessionData("src/a.py", "1", "new", "первый"));
    const b = await writeSessionFile(dir, "b.json", sessionData("src/b.py", "2", "old", "второй", "c2"));
    const later: LiveEntry = { pid: 2, slug: OTHER_SLUG, path: b };
    const earlier: LiveEntry = { pid: 1, slug: SLUG, path: a };
    const h = await harness([[later, earlier]]);
    await h.watcher.tick();
    expect(h.frames).toEqual([
      `[${LABEL}] src/a.py:1 + — первый`,
      `[main/worktree/bbb2222] src/b.py:2 - — второй`,
    ]);
  });

  it("when one slug has two files then both are read once", async () => {
    const dir = await tempDir();
    const first = await writeSessionFile(dir, "a.json", sessionData("src/a.py", "1", "new", "первый"));
    const second = await writeSessionFile(dir, "b.json", sessionData("src/b.py", "2", "new", "второй", "c2"));
    const h = await harness([
      [
        { pid: 1, slug: SLUG, path: first },
        { pid: 1, slug: SLUG, path: second },
      ],
    ]);
    await h.watcher.tick();
    expect(h.frames).toEqual([`[${LABEL}] src/a.py:1 + — первый\n[${LABEL}] src/b.py:2 + — второй`]);
    expect(h.store.updates).toEqual([SLUG]);
  });

  it("when tui restarts with same slug then no second delta", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "вопрос"));
    const h = await harness([
      [{ pid: 1, slug: SLUG, path }],
      [{ pid: 2, slug: SLUG, path }],
    ]);
    await h.watcher.tick();
    await h.watcher.tick();
    expect(h.frames).toEqual([`[${LABEL}] src/a.py:1 + — вопрос`]);
  });

  it("when file unreadable then other review keeps working", async () => {
    const dir = await tempDir();
    const broken = join(dir, "broken.json");
    await writeFile(broken, "{not json", "utf8");
    const good = await writeSessionFile(dir, "good.json", sessionData("src/a.py", "1", "new", "вопрос"));
    const brokenEntry: LiveEntry = { pid: 2, slug: "owner/repo@main/commits/bbb2222..bbb2222", path: broken };
    const goodEntry: LiveEntry = { pid: 1, slug: SLUG, path: good };
    const h = await harness(Array.from({ length: 12 }, () => [brokenEntry, goodEntry]));
    for (let i = 0; i < 12; i += 1) await h.watcher.tick();
    expect(h.frames).toHaveLength(2);
    expect(h.frames[0]).toBe(`[${LABEL}] src/a.py:1 + — вопрос`);
    expect(h.frames[1]).toContain("не читается 10 раз подряд");
  });

  it("when deliver fails then state is kept and next tick retries", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "вопрос"));
    const entries: LiveEntry[] = [{ pid: 1, slug: SLUG, path }];
    const delivered: string[] = [];
    const h = await harness([entries, entries], {
      deliver: (_text, call) => {
        if (call === 1) throw new Error("сессия недоступна");
        delivered.push(_text);
      },
    });
    await h.watcher.tick();
    expect(h.store.updates).toEqual([]);
    expect(h.logs.join("\n")).toContain("сессия недоступна");
    await h.watcher.tick();
    expect(h.store.updates).toEqual([SLUG]);
    expect(delivered).toHaveLength(1);
  });

  it("when watcher stopped then tick delivers nothing", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "вопрос"));
    const h = await harness([[{ pid: 1, slug: SLUG, path }]]);
    h.watcher.stop();
    await h.watcher.tick();
    expect(h.frames).toEqual([]);
  });

  it("when watcher started then first tick runs and stop halts the timer", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "вопрос"));
    const frames: string[] = [];
    const watcher = new Watcher({
      cwd: dir,
      sessionId: "sess",
      store: new FakeStore(),
      deliver: (text) => {
        frames.push(text);
      },
      listLiveSessions: async () => [{ pid: 1, slug: SLUG, path }],
      pollIntervalMs: 5,
    });
    watcher.start();
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    watcher.stop();
    await watcher.tick();
    expect(frames).toHaveLength(1);
  });
});