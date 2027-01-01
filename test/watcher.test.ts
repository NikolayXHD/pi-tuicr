import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { Watcher } from "../src/watcher.ts";
import { NotifyState, type SeenStore } from "../src/state.ts";
import type { Comment, OpenSession } from "../src/reviews.ts";
import type { DiffRevs } from "../src/diff-context.ts";
import { sessionData, writeSessionFile } from "./helpers.ts";

const SLUG = "owner/repo@main/commits/aaa1111..aaa1111";
const LABEL = "main/commits/aaa1111..aaa1111";
const OTHER_SLUG = "owner/repo@main/worktree/bbb2222";

class FakeStore implements SeenStore {
  readonly data = new Map<string, Map<string, Comment>>();
  readonly updates: string[] = [];
  /** When false, tryAcquire reports the directory lock as busy. */
  acquirable = true;

  seen(slug: string): Set<string> {
    return new Set(this.data.get(slug)?.keys() ?? []);
  }

  update(slug: string, snapshot: Map<string, Comment>): void {
    this.data.set(slug, new Map(snapshot));
    this.updates.push(slug);
  }

  reload(): void {}

  tryAcquire(): boolean {
    return this.acquirable;
  }

  release(): void {}
}

interface Scenario {
  watcher: Watcher;
  frames: string[];
  logs: string[];
  store: FakeStore;
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "tuicr-watch-"));
}

/**
 * Driving the watch loop: one set of open sessions per tick, then empty.
 * Deliveries collect in frames; contexts are substituted to avoid git.
 */
async function harness(
  ticks: OpenSession[][],
  options: {
    deliver?: (text: string, call: number) => void;
    contexts?: boolean;
    slowContextsMs?: number;
  } = {},
): Promise<Scenario> {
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
    store,
    deliver,
    log: (message) => logs.push(message),
    listOpenSessions: async () => ticks[tickIndex++] ?? [],
    buildContexts: options.contexts
      ? async (_revs: DiffRevs | null, comments: Comment[]) => {
          if (options.slowContextsMs !== undefined) {
            await new Promise((resolve) => setTimeout(resolve, options.slowContextsMs));
          }
          return new Map(comments.map((c) => [c.id, ["ctx"]]));
        }
      : async () => new Map(),
  });
  return { watcher, frames, logs, store };
}

describe("Watcher", () => {
  it("when the directory lock is busy then the tick delivers nothing", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const scenario = await harness([[{ pid: 1, slug: SLUG, path }]]);
    scenario.store.acquirable = false;
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([]);
  });

  it("when one session delivered then another session of the directory does not resend", async () => {
    const dir = await tempDir();
    const stateDir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const listOpen = async () => [{ pid: 1, slug: SLUG, path }];
    const noContexts = async () => new Map<string, string[]>();

    const framesA: string[] = [];
    const watcherA = new Watcher({
      cwd: dir,
      store: new NotifyState(stateDir, dir),
      deliver: (text) => {
        framesA.push(text);
      },
      listOpenSessions: listOpen,
      buildContexts: noContexts,
    });
    await watcherA.tick();

    const framesB: string[] = [];
    const watcherB = new Watcher({
      cwd: dir,
      store: new NotifyState(stateDir, dir),
      deliver: (text) => {
        framesB.push(text);
      },
      listOpenSessions: listOpen,
      buildContexts: noContexts,
    });
    await watcherB.tick();

    expect(framesA).toHaveLength(1);
    expect(framesB).toHaveLength(0);
  });

  it("when new comment then frame has label and context", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const scenario = await harness([[{ pid: 1, slug: SLUG, path }]], { contexts: true });
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([
      `tuicr — label: ${LABEL}, path: src/a.py, line: 1, side: new\n\nquestion\n\n` +
        "```diff\nctx\n```",
    ]);
  });

  it("when source unsupported then frame is bare", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const scenario = await harness([[{ pid: 1, slug: SLUG, path }]]);
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([
      `tuicr — label: ${LABEL}, path: src/a.py, line: 1, side: new\n\nquestion`,
    ]);
  });

  it("when two reviews have comments then frames are sorted by slug", async () => {
    const dir = await tempDir();
    const a = await writeSessionFile(dir, "a.json", sessionData("src/a.py", "1", "new", "first"));
    const b = await writeSessionFile(dir, "b.json", sessionData("src/b.py", "2", "old", "second", "c2"));
    const later: OpenSession = { pid: 2, slug: OTHER_SLUG, path: b };
    const earlier: OpenSession = { pid: 1, slug: SLUG, path: a };
    const scenario = await harness([[later, earlier]]);
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([
      `tuicr — label: ${LABEL}, path: src/a.py, line: 1, side: new\n\nfirst`,
      `tuicr — label: main/worktree/bbb2222, path: src/b.py, line: 2, side: old\n\nsecond`,
    ]);
  });

  it("when one slug has two files then both are read once", async () => {
    const dir = await tempDir();
    const first = await writeSessionFile(dir, "a.json", sessionData("src/a.py", "1", "new", "first"));
    const second = await writeSessionFile(dir, "b.json", sessionData("src/b.py", "2", "new", "second", "c2"));
    const scenario = await harness([
      [
        { pid: 1, slug: SLUG, path: first },
        { pid: 1, slug: SLUG, path: second },
      ],
    ]);
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([
      `tuicr — label: ${LABEL}, path: src/a.py, line: 1, side: new\n\nfirst`,
      `tuicr — label: ${LABEL}, path: src/b.py, line: 2, side: new\n\nsecond`,
    ]);
    expect(scenario.store.updates).toEqual([SLUG]);
  });

  it("when second file was unreadable during delta then its comments are not resent", async () => {
    const dir = await tempDir();
    const pathA = join(dir, "a.json");
    const pathB = join(dir, "b.json");
    const entryA: OpenSession = { pid: 1, slug: SLUG, path: pathA };
    const entryB: OpenSession = { pid: 1, slug: SLUG, path: pathB };
    const writeA = async (withThird: boolean) => {
      const first = { id: "c1", side: "new", author: "user", content: "first" };
      const comments = withThird
        ? [first, { id: "c3", side: "new", author: "user", content: "third" }]
        : [first];
      await writeFile(
        pathA,
        JSON.stringify({
          repo_path: "/repo",
          diff_source: "staged_and_unstaged",
          base_commit: "x",
          commit_range: null,
          files: { "src/a.py": { line_comments: { "1": comments } } },
        }),
        "utf8",
      );
    };
    const writeB = async () => {
      await writeFile(pathB, JSON.stringify(sessionData("src/b.py", "2", "new", "second", "c2")), "utf8");
    };
    await writeA(false);
    await writeB();
    const scenario = await harness([
      [entryA, entryB],
      [entryA, entryB],
      [entryA, entryB],
    ]);
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([
      `tuicr — label: ${LABEL}, path: src/a.py, line: 1, side: new\n\nfirst`,
      `tuicr — label: ${LABEL}, path: src/b.py, line: 2, side: new\n\nsecond`,
    ]);
    // tick 2: file B temporarily unreadable, file A gives a new comment
    await writeFile(pathB, "{broken", "utf8");
    await writeA(true);
    await scenario.watcher.tick();
    expect(scenario.frames).toHaveLength(3);
    expect(scenario.frames[2]).toBe(`tuicr — label: ${LABEL}, path: src/a.py, line: 1, side: new\n\nthird`);
    // tick 3: B restored — its comments are already delivered, no second delta
    await writeB();
    await scenario.watcher.tick();
    expect(scenario.frames).toHaveLength(3);
  });

  it("when tui restarts with same slug then no second delta", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const scenario = await harness([
      [{ pid: 1, slug: SLUG, path }],
      [{ pid: 2, slug: SLUG, path }],
    ]);
    await scenario.watcher.tick();
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([
      `tuicr — label: ${LABEL}, path: src/a.py, line: 1, side: new\n\nquestion`,
    ]);
  });

  it("when file unreadable then other review keeps working", async () => {
    const dir = await tempDir();
    const broken = join(dir, "broken.json");
    await writeFile(broken, "{not json", "utf8");
    const good = await writeSessionFile(dir, "good.json", sessionData("src/a.py", "1", "new", "question"));
    const brokenEntry: OpenSession = { pid: 2, slug: "owner/repo@main/commits/bbb2222..bbb2222", path: broken };
    const goodEntry: OpenSession = { pid: 1, slug: SLUG, path: good };
    const scenario = await harness(Array.from({ length: 12 }, () => [brokenEntry, goodEntry]));
    for (let i = 0; i < 12; i += 1) await scenario.watcher.tick();
    expect(scenario.frames).toHaveLength(2);
    expect(scenario.frames[0]).toBe(`tuicr — label: ${LABEL}, path: src/a.py, line: 1, side: new\n\nquestion`);
    expect(scenario.frames[1]).toContain("10 times in a row");
  });

  it("when ticks overlap then delivery happens once", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const scenario = await harness([[{ pid: 1, slug: SLUG, path }]], {
      contexts: true,
      slowContextsMs: 20,
    });
    const first = scenario.watcher.tick();
    const second = scenario.watcher.tick();
    await Promise.all([first, second]);
    expect(scenario.frames).toHaveLength(1);
  });

  it("when deliver fails then state is kept and next tick retries", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const entries: OpenSession[] = [{ pid: 1, slug: SLUG, path }];
    const delivered: string[] = [];
    const scenario = await harness([entries, entries], {
      deliver: (text, call) => {
        if (call === 1) throw new Error("session unavailable");
        delivered.push(text);
      },
    });
    await scenario.watcher.tick();
    expect(scenario.store.updates).toEqual([]);
    expect(scenario.logs.join("\n")).toContain("session unavailable");
    await scenario.watcher.tick();
    expect(scenario.store.updates).toEqual([SLUG]);
    expect(delivered).toHaveLength(1);
  });

  it("when watcher stopped then tick delivers nothing", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const scenario = await harness([[{ pid: 1, slug: SLUG, path }]]);
    scenario.watcher.stop();
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([]);
  });

  it("when watcher started then first tick runs and stop halts the timer", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const frames: string[] = [];
    const watcher = new Watcher({
      cwd: dir,
        store: new FakeStore(),
      deliver: (text) => {
        frames.push(text);
      },
      listOpenSessions: async () => [{ pid: 1, slug: SLUG, path }],
      pollIntervalMs: 5,
    });
    watcher.start();
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    watcher.stop();
    await watcher.tick();
    expect(frames).toHaveLength(1);
  });
});