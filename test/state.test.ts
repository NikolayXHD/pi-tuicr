import { existsSync, readFileSync } from "node:fs";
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
  it("when cwd and target are fixed then key is stable 16-hex", () => {
    const key = notifyKey("/tmp", "sess");
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(notifyKey("/tmp", "sess")).toBe(key);
  });

  it("when target differs then key differs", () => {
    expect(notifyKey("/tmp", "sess-a")).not.toBe(notifyKey("/tmp", "sess-b"));
  });

  it("when cwd differs then key differs", () => {
    expect(notifyKey("/tmp/a", "sess")).not.toBe(notifyKey("/tmp/b", "sess"));
  });

  it("when cwd does not exist yet then key still derives from its path", () => {
    expect(notifyKey("/nonexistent/dir", "sess")).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("NotifyState", () => {
  it("when the same session resumes then delivered comments are known", async () => {
    const base = await tempDir();
    const stateDir = join(base, "state");
    const first = new NotifyState(stateDir, base, "sess");
    first.update("main/commits/a..b", new Map([["c1", comment("c1")]]));
    const second = new NotifyState(stateDir, base, "sess");
    expect([...second.seen("main/commits/a..b")]).toEqual(["c1"]);
  });

  it("when a different session starts then it has no prior state", async () => {
    const base = await tempDir();
    const stateDir = join(base, "state");
    const first = new NotifyState(stateDir, base, "sess-a");
    first.update("slug", new Map([["c1", comment("c1")]]));
    const second = new NotifyState(stateDir, base, "sess-b");
    expect(second.hasPriorState()).toBe(false);
    expect([...second.seen("slug")]).toEqual([]);
  });

  it("when no snapshot file exists then hasPriorState is false", async () => {
    const state = new NotifyState(await tempDir(), "/tmp", "sess");
    expect(state.hasPriorState()).toBe(false);
  });

  it("when a snapshot file exists then hasPriorState is true", async () => {
    const base = await tempDir();
    await writeFile(join(base, `${notifyKey("/tmp", "sess")}.json`), "{}", "utf8");
    const state = new NotifyState(base, "/tmp", "sess");
    expect(state.hasPriorState()).toBe(true);
  });

  it("when slug was never seen then seen set is empty", async () => {
    const state = new NotifyState(await tempDir(), "/tmp", "sess");
    expect(state.seen("whatever")).toEqual(new Set());
  });

  it("when snapshot is broken then baseline is empty and warning is logged", async () => {
    const base = await tempDir();
    const state = new NotifyState(base, "/tmp", "sess");
    state.update("slug", new Map([["c1", comment("c1")]]));
    await writeFile(join(base, `${notifyKey("/tmp", "sess")}.json`), "{broken", "utf8");
    const warnings: string[] = [];
    const second = new NotifyState(base, "/tmp", "sess", (m) => warnings.push(m));
    expect(second.seen("slug")).toEqual(new Set());
    expect(warnings.join("\n")).toContain("state not read");
  });

  it("when snapshot is not an object then baseline is empty without warning", async () => {
    const base = await tempDir();
    await writeFile(join(base, `${notifyKey("/tmp", "sess")}.json`), "[1, 2]", "utf8");
    const warnings: string[] = [];
    const state = new NotifyState(base, "/tmp", "sess", (m) => warnings.push(m));
    expect(state.seen("slug")).toEqual(new Set());
    expect(warnings).toEqual([]);
  });

  it("when update stores snapshot then comments are kept verbatim", async () => {
    const base = await tempDir();
    const state = new NotifyState(base, "/tmp", "sess");
    state.update("slug", new Map([["c1", comment("c1")]]));
    const raw = JSON.parse(
      readFileSync(join(base, `${notifyKey("/tmp", "sess")}.json`), "utf8"),
    );
    expect(raw.slug.c1).toEqual(comment("c1"));
  });

  it("when slug record is not an object then seen is empty", async () => {
    const base = await tempDir();
    await writeFile(
      join(base, `${notifyKey("/tmp", "sess")}.json`),
      JSON.stringify({ slug: "abc", other: [1] }),
      "utf8",
    );
    const state = new NotifyState(base, "/tmp", "sess");
    expect(state.seen("slug")).toEqual(new Set());
    expect(state.seen("other")).toEqual(new Set());
  });

  it("when state file is empty then baseline is empty without warning", async () => {
    const base = await tempDir();
    await writeFile(join(base, `${notifyKey("/tmp", "sess")}.json`), "", "utf8");
    const warnings: string[] = [];
    const state = new NotifyState(base, "/tmp", "sess", (message) => warnings.push(message));
    expect(state.seen("slug")).toEqual(new Set());
    expect(warnings).toEqual([]);
  });

  it("when state directory does not exist then update creates it", async () => {
    const base = await tempDir();
    const stateDir = join(base, "nested", "state");
    const state = new NotifyState(stateDir, "/tmp", "sess");
    state.update("slug", new Map([["c1", comment("c1")]]));
    expect(existsSync(join(stateDir, `${notifyKey("/tmp", "sess")}.json`))).toBe(true);
  });
});