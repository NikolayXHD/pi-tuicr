import { describe, expect, it } from "vitest";

import {
  parseAddress,
  parseAnchor,
  replyArgv,
  resolveReplySlug,
  reviewList,
  runReply,
  type ReviewListEntry,
  type TuicrRunner,
} from "../src/reply.ts";
import { UsageError } from "../src/reviews.ts";

const LOCAL_A = "owner/repo@main/commits/aaa1111..aaa1111";
const LOCAL_B = "owner/repo@main/worktree/bbb2222";

describe("parseAnchor", () => {
  const cases: [string, { path: string | null; line: string | null; side: string | null }][] = [
    ["review", { path: null, line: null, side: null }],
    ["src/a.py:12 +", { path: "src/a.py", line: "12", side: "new" }],
    ["src/a.py:30 -", { path: "src/a.py", line: "30", side: "old" }],
    ["src/a.py", { path: "src/a.py", line: null, side: null }],
    ["weird:name", { path: "weird:name", line: null, side: null }],
    ["a/b/c.py:1", { path: "a/b/c.py", line: "1", side: null }],
  ];
  it.each(cases)("when address has form %s then anchor splits it", (address, expected) => {
    expect(parseAnchor(address)).toEqual(expected);
  });
});

describe("parseAddress", () => {
  const cases: [string, { label: string | null; path: string | null; line: string | null; side: string | null }][] = [
    ["[main/commits/a..b] src/a.py:12 +", { label: "main/commits/a..b", path: "src/a.py", line: "12", side: "new" }],
    ["src/a.py:12 +", { label: null, path: "src/a.py", line: "12", side: "new" }],
    ["[main/worktree/abc1234] review", { label: "main/worktree/abc1234", path: null, line: null, side: null }],
    ["[main/staged/abc1234] src/a.py", { label: "main/staged/abc1234", path: "src/a.py", line: null, side: null }],
    ["review", { label: null, path: null, line: null, side: null }],
  ];
  it.each(cases)("when address has form %s then label splits off", (address, expected) => {
    expect(parseAddress(address)).toEqual(expected);
  });
});

describe("replyArgv", () => {
  const cases = [
    { name: "line", path: "src/a.py", line: "12", side: null, tail: ["--target-file", "src/a.py", "--line", "12"] },
    { name: "file", path: "src/a.py", line: null, side: null, tail: ["--target-file", "src/a.py"] },
    { name: "review", path: null, line: null, side: null, tail: [] },
    { name: "line_old_side", path: "src/a.py", line: "30", side: "old", tail: ["--target-file", "src/a.py", "--line", "30", "--side", "old"] },
  ];
  it.each(cases)("when anchor has form $name then argv carries its flags", ({ path, line, side, tail }) => {
    expect(replyArgv("slug-x", path, line, side, "текст")).toEqual([
      "tuicr", "review", "add", "--session", "slug-x", ...tail,
      "--username", "pi", "--", "текст",
    ]);
  });

  it("when text has shell metachars then argv carries it verbatim", () => {
    const text = "строка с 'кавычкой', `бэктиком`, $знаком\nи переносом";
    expect(replyArgv("slug-x", null, null, null, text).at(-1)).toBe(text);
  });
});

describe("resolveReplySlug", () => {
  function entry(slug: string, extra: Partial<ReviewListEntry> = {}): ReviewListEntry {
    return { slug, ...extra };
  }

  it("when one active session then slug is its", () => {
    expect(
      resolveReplySlug([entry(LOCAL_A, { active: true }), entry(LOCAL_B, { active: false })]),
    ).toBe(LOCAL_A);
  });

  it("when no active session then slug is most recent", () => {
    expect(
      resolveReplySlug([
        entry(LOCAL_A, { updated_at: "2026-01-01T00:00:00Z" }),
        entry(LOCAL_B, { updated_at: "2026-02-01T00:00:00Z" }),
      ]),
    ).toBe(LOCAL_B);
  });

  it("when no sessions at all then resolve raises", () => {
    expect(() => resolveReplySlug([])).toThrow(UsageError);
    expect(() => resolveReplySlug([])).toThrow("нет локальных ревью");
  });

  it("when only pr sessions then resolve raises", () => {
    expect(() => resolveReplySlug([entry("gh:agavra/tuicr/pr/125", { active: true })])).toThrow(
      "нет локальных ревью",
    );
  });

  it("when several active sessions then resolve raises", () => {
    expect(() =>
      resolveReplySlug([entry(LOCAL_A, { active: true }), entry(LOCAL_B, { active: true })]),
    ).toThrow("несколько открытых");
  });

  it("when label matches then slug is resolved", () => {
    expect(
      resolveReplySlug(
        [entry(LOCAL_A, { active: false }), entry(LOCAL_B, { active: true })],
        "main/commits/aaa1111..aaa1111",
      ),
    ).toBe(LOCAL_A);
  });

  it("when label not found then resolve raises", () => {
    expect(() =>
      resolveReplySlug([entry(LOCAL_A, { active: true })], "main/commits/zzz9999..zzz9999"),
    ).toThrow("метка ревью не найдена");
  });

  it("when label is ambiguous then resolve raises", () => {
    expect(() =>
      resolveReplySlug(
        [entry(LOCAL_A, { active: true }), entry(LOCAL_A, { active: false })],
        "main/commits/aaa1111..aaa1111",
      ),
    ).toThrow("метка ревью неуникальна");
  });

  it("when updated_at is equal then first slug wins", () => {
    expect(
      resolveReplySlug([
        entry(LOCAL_A, { updated_at: "2026-01-01T00:00:00Z" }),
        entry(LOCAL_B, { updated_at: "2026-01-01T00:00:00Z" }),
      ]),
    ).toBe(LOCAL_A);
  });
});

describe("reviewList", () => {
  it("when runner is called then it receives the session cwd", async () => {
    const calls: [string[], string][] = [];
    const runner: TuicrRunner = async (argv, cwd) => {
      calls.push([argv, cwd]);
      return { code: 0, stdout: "[]", stderr: "" };
    };
    await reviewList("/session/cwd", runner);
    expect(calls).toEqual([[["tuicr", "review", "list"], "/session/cwd"]]);
  });

  it("when exit code is nonzero then error carries it", async () => {
    const runner: TuicrRunner = async () => ({ code: 2, stdout: "", stderr: "boom" });
    await expect(reviewList("/cwd", runner)).rejects.toThrow(
      "tuicr review list завершился с кодом 2: boom",
    );
  });

  it("when stdout is not JSON then error is usage", async () => {
    const runner: TuicrRunner = async () => ({ code: 0, stdout: "{broken", stderr: "" });
    await expect(reviewList("/cwd", runner)).rejects.toThrow("некорректный JSON");
  });
});

describe("runReply", () => {
  const activeList = JSON.stringify([{ slug: LOCAL_A, active: true }]);

  function runnerSequence(
    resultBySubcommand: Record<string, { code: number; stdout?: string; stderr?: string }>,
  ): TuicrRunner & { calls: [string[], string, AbortSignal | undefined][] } {
    const calls: [string[], string, AbortSignal | undefined][] = [];
    const runner: TuicrRunner = async (argv, cwd, signal) => {
      calls.push([argv, cwd, signal]);
      const answer = resultBySubcommand[argv[2] ?? ""] ?? { code: 0 };
      return { code: answer.code, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    };
    return Object.assign(runner, { calls });
  }

  it("when reply is sent then runner receives session cwd and signal", async () => {
    const controller = new AbortController();
    const runner = runnerSequence({
      list: { code: 0, stdout: activeList },
      add: { code: 0, stdout: "ok" },
    });
    const result = await runReply(
      "[main/commits/aaa1111..aaa1111] src/a.py:12 +",
      "текст",
      "/session/cwd",
      controller.signal,
      runner,
    );
    expect(result.code).toBe(0);
    expect(runner.calls.map((call) => call[0][2])).toEqual(["list", "add"]);
    for (const call of runner.calls) {
      expect(call[1]).toBe("/session/cwd");
    }
    expect(runner.calls[1]![2]).toBe(controller.signal);
  });

  it("when tuicr returns nonzero code then result carries it", async () => {
    const runner = runnerSequence({
      list: { code: 0, stdout: activeList },
      add: { code: 1, stderr: "ревью не найдено" },
    });
    const result = await runReply("review", "текст", "/cwd", undefined, runner);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("ревью не найдено");
  });
});