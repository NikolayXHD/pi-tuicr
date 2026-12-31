import { describe, expect, it } from "vitest";

import {
  parseAddress,
  parseAnchor,
  replyArgv,
  resolveReplySlug,
  type ReviewListEntry,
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
    ).toThrow("несколько активных");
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
    ).toThrow("метка ревью не уникальна");
  });
});