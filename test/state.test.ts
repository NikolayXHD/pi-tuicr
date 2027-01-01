import { existsSync, readFileSync, utimesSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { NotifyState, notifyKey } from "../src/state.ts";
import type { Comment } from "../src/reviews.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "tuicr-state-"));
}

function comment(id: string): Comment {
  return {
    id,
    path: "src/a.py",
    line: "1",
    side: "new",
    author: "user",
    content: `text ${id}`,
    createdAt: "2026-01-01T00:00:00Z",
  };
}

describe("notifyKey", () => {
  it("when cwd is fixed then key is stable 16-hex", () => {
    const key = notifyKey("/tmp");
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(notifyKey("/tmp")).toBe(key);
  });

  it("when cwd differs then key differs", () => {
    expect(notifyKey("/tmp/a")).not.toBe(notifyKey("/tmp/b"));
  });

  it("when cwd does not exist yet then key still derives from its path", () => {
    expect(notifyKey("/nonexistent/dir")).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("NotifyState", () => {
  it("when a new session starts in the same directory then delivered comments are known", async () => {
    const base = await tempDir();
    const stateDir = join(base, "state");
    const first = new NotifyState(stateDir, base);
    first.update("main/commits/a..b", new Map([["c1", comment("c1")]]));
    const second = new NotifyState(stateDir, base);
    expect([...second.seen("main/commits/a..b")]).toEqual(["c1"]);
  });

  it("when slug was never seen then seen set is empty", async () => {
    const state = new NotifyState(await tempDir(), "/tmp");
    expect(state.seen("whatever")).toEqual(new Set());
  });

  it("when snapshot is broken then baseline is empty and warning is logged", async () => {
    const base = await tempDir();
    const state = new NotifyState(base, "/tmp");
    state.update("slug", new Map([["c1", comment("c1")]]));
    await writeFile(join(base, `${notifyKey("/tmp")}.json`), "{broken", "utf8");
    const warnings: string[] = [];
    const second = new NotifyState(base, "/tmp", (m) => warnings.push(m));
    expect(second.seen("slug")).toEqual(new Set());
    expect(warnings.join("\n")).toContain("state not read");
  });

  it("when snapshot is not an object then baseline is empty without warning", async () => {
    const base = await tempDir();
    await writeFile(join(base, `${notifyKey("/tmp")}.json`), "[1, 2]", "utf8");
    const warnings: string[] = [];
    const state = new NotifyState(base, "/tmp", (m) => warnings.push(m));
    expect(state.seen("slug")).toEqual(new Set());
    expect(warnings).toEqual([]);
  });

  it("when update stores snapshot then comments are kept verbatim", async () => {
    const base = await tempDir();
    const state = new NotifyState(base, "/tmp");
    state.update("slug", new Map([["c1", comment("c1")]]));
    const raw = JSON.parse(
      readFileSync(join(base, `${notifyKey("/tmp")}.json`), "utf8"),
    );
    expect(raw.slug.c1).toEqual(comment("c1"));
  });

  it("when slug record is not an object then seen is empty", async () => {
    const base = await tempDir();
    await writeFile(
      join(base, `${notifyKey("/tmp")}.json`),
      JSON.stringify({ slug: "abc", other: [1] }),
      "utf8",
    );
    const state = new NotifyState(base, "/tmp");
    expect(state.seen("slug")).toEqual(new Set());
    expect(state.seen("other")).toEqual(new Set());
  });

  it("when state file is empty then baseline is empty without warning", async () => {
    const base = await tempDir();
    await writeFile(join(base, `${notifyKey("/tmp")}.json`), "", "utf8");
    const warnings: string[] = [];
    const state = new NotifyState(base, "/tmp", (message) => warnings.push(message));
    expect(state.seen("slug")).toEqual(new Set());
    expect(warnings).toEqual([]);
  });

  it("when state directory does not exist then update creates it", async () => {
    const base = await tempDir();
    const stateDir = join(base, "nested", "state");
    const state = new NotifyState(stateDir, "/tmp");
    state.update("slug", new Map([["c1", comment("c1")]]));
    expect(existsSync(join(stateDir, `${notifyKey("/tmp")}.json`))).toBe(true);
  });
});

describe("NotifyState lock", () => {
  it("when the lock is free then tryAcquire takes it", async () => {
    const base = await tempDir();
    const state = new NotifyState(base, "/tmp");
    expect(state.tryAcquire()).toBe(true);
    expect(existsSync(join(base, `${notifyKey("/tmp")}.lock`))).toBe(true);
  });

  it("when the lock is held then a second store cannot take it", async () => {
    const base = await tempDir();
    const first = new NotifyState(base, "/tmp");
    const second = new NotifyState(base, "/tmp");
    expect(first.tryAcquire()).toBe(true);
    expect(second.tryAcquire()).toBe(false);
  });

  it("when the lock is released then it can be taken again", async () => {
    const base = await tempDir();
    const state = new NotifyState(base, "/tmp");
    expect(state.tryAcquire()).toBe(true);
    state.release();
    expect(existsSync(join(base, `${notifyKey("/tmp")}.lock`))).toBe(false);
    expect(state.tryAcquire()).toBe(true);
  });

  it("when the lock is stale then tryAcquire steals it", async () => {
    const base = await tempDir();
    const state = new NotifyState(base, "/tmp");
    const lockPath = join(base, `${notifyKey("/tmp")}.lock`);
    await writeFile(lockPath, "999999", "utf8");
    const old = new Date(Date.now() - 120_000);
    utimesSync(lockPath, old, old);
    expect(state.tryAcquire()).toBe(true);
  });

  it("when another store delivered then reload makes it known", async () => {
    const base = await tempDir();
    const first = new NotifyState(base, "/tmp");
    const second = new NotifyState(base, "/tmp");
    first.update("slug", new Map([["c1", comment("c1")]]));
    expect(second.seen("slug")).toEqual(new Set());
    second.reload();
    expect(second.seen("slug")).toEqual(new Set(["c1"]));
  });

  it("when the state directory does not exist then tryAcquire creates it", async () => {
    const base = await tempDir();
    const stateDir = join(base, "nested", "state");
    const state = new NotifyState(stateDir, "/tmp");
    expect(state.tryAcquire()).toBe(true);
    expect(existsSync(join(stateDir, `${notifyKey("/tmp")}.lock`))).toBe(true);
  });
});