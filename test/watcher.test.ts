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
  /** Mirrors NotifyState.hasPriorState: true = resume (deliver unseen
   * comments), false = fresh session (baseline the current ones). */
  prior = true;

  seen(slug: string): Set<string> {
    return new Set(this.data.get(slug)?.keys() ?? []);
  }

  update(slug: string, snapshot: Map<string, Comment>): void {
    this.data.set(slug, new Map(snapshot));
    this.updates.push(slug);
  }

  hasPriorState(): boolean {
    return this.prior;
  }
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
    sessionId: "sess",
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
  it("when a fresh session starts then existing comments are baselined not delivered", async () => {
    const dir = await tempDir();
    const path = await writeSessionFile(dir, "s1.json", sessionData("src/a.py", "1", "new", "question"));
    const scenario = await harness([[{ pid: 1, slug: SLUG, path }]]);
    scenario.store.prior = false;
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([]);
    expect(scenario.store.updates).toEqual([SLUG]);
  });

  it("when a fresh session baselines then comments arriving after are delivered", async () => {
    const dir = await tempDir();
    const path = join(dir, "s1.json");
    const entry: OpenSession = { pid: 1, slug: SLUG, path };
    const writeComments = async (comments: { id: string; content: string }[]) => {
      await writeFile(
        path,
        JSON.stringify({
          repo_path: "/repo",
          diff_source: "staged_and_unstaged",
          base_commit: "x",
          commit_range: null,
          files: {
            "src/a.py": {
              line_comments: {
                "1": comments.map((c) => ({ ...c, side: "new", author: "user" })),
              },
            },
          },
        }),
        "utf8",
      );
    };
    await writeComments([{ id: "c1", content: "first" }]);
    const scenario = await harness([[entry], [entry]]);
    scenario.store.prior = false;
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([]);
    await writeComments([
      { id: "c1", content: "first" },
      { id: "c2", content: "second" },
    ]);
    await scenario.watcher.tick();
    expect(scenario.frames).toEqual([
      `tuicr — label: ${LABEL}, path: src/a.py, line: 1, side: new\n\nsecond`,
    ]);
  });

  it("when two sessions watch the same directory then a new comment reaches both", async () => {
    const dir = await tempDir();
    const stateDir = await tempDir();
    const path = join(dir, "s1.json");
    const entry: OpenSession = { pid: 1, slug: SLUG, path };
    const listOpen = async () => [entry];
    const noContexts = async () => new Map<string, string[]>();
    const writeComments = async (ids: string[]) => {
      await writeFile(
        path,
        JSON.stringify({
          repo_path: "/repo",
          diff_source: "staged_and_unstaged",
          base_commit: "x",
          commit_range: null,
          files: {
            "src/a.py": {
              line_comments: {
                "1": ids.map((id) => ({ id, side: "new", author: "user", content: `text ${id}` })),
              },
            },
          },
        }),
        "utf8",
      );
    };
    await writeComments(["c1"]);
    const framesA: string[] = [];
    const framesB: string[] = [];
    const makeWatcher = (sessionId: string, frames: string[]) =>
      new Watcher({
        cwd: dir,
        sessionId,
        store: new NotifyState(stateDir, dir, sessionId),
        deliver: (text) => {
          frames.push(text);
        },
        listOpenSessions: listOpen,
        buildContexts: noContexts,
      });
    const watcherA = makeWatcher("sess-a", framesA);
    const watcherB = makeWatcher("sess-b", framesB);

    // Both sessions are fresh: the existing comment is baselined, not delivered.
    await watcherA.tick();
    await watcherB.tick();
    expect(framesA).toEqual([]);
    expect(framesB).toEqual([]);

    // A new comment arrives: each session delivers it to itself, no splitting.
    await writeComments(["c1", "c2"]);
    await watcherA.tick();
    await watcherB.tick();
    expect(framesA).toHaveLength(1);
    expect(framesB).toHaveLength(1);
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
      sessionId: "sess",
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