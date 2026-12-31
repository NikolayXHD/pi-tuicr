import { mkdtemp, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DiffContextError,
  buildContexts,
  diffRevs,
  hunkFor,
  sessionRevs,
  type DiffRevs,
} from "../src/diff-context.ts";
import type { Comment, TuicrSession } from "../src/reviews.ts";
import { commitFile, fixtureRepo, git, headRev, makeRepo, rangeSession } from "./helpers.ts";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "tuicr-diff-"));
}

function comment(partial: Partial<Comment> & Pick<Comment, "id">): Comment {
  return {
    path: null,
    line: null,
    side: null,
    author: "user",
    content: "x",
    createdAt: "",
    ...partial,
  };
}

describe("diffRevs", () => {
  it("when single commit then revs are that commit", async () => {
    const dir = await tempDir();
    const { repo, second } = await fixtureRepo(dir);
    const revs = diffRevs(rangeSession(repo, second));
    expect(revs).toEqual({ repoPath: repo, baseCommit: second, headCommit: second });
  });

  it("when multi commit then revs span group oldest to newest", () => {
    const revs = diffRevs({
      repo_path: "/r",
      diff_source: "commit_range",
      base_commit: "b",
      commit_range: ["a", "b"],
    });
    expect(revs).toEqual({ repoPath: "/r", baseCommit: "a", headCommit: "b" });
  });

  const unsupported: (string | null)[] = [
    "working_tree",
    "staged",
    "unstaged",
    "staged_and_unstaged",
    "pristine",
    "working_tree_and_commits",
    "staged_unstaged_and_commits",
    "pull_request",
    null,
  ];
  it.each(unsupported.map((s) => [s ?? "missing", s]))(
    "when source is $0 known but unsupported then revs are null",
    (_name, source) => {
      const data: Record<string, unknown> = { repo_path: "/r" };
      if (source !== null) data["diff_source"] = source;
      expect(diffRevs(data)).toBeNull();
    },
  );

  it("when source is unknown then revs raise", () => {
    expect(() =>
      diffRevs({ repo_path: "/r", diff_source: "telepathy" }),
    ).toThrow(DiffContextError);
    expect(() =>
      diffRevs({ repo_path: "/r", diff_source: "telepathy" }),
    ).toThrow("неизвестный источник");
  });

  const invalidRanges: unknown[] = [[], "not-a-list", [123]];
  it.each(invalidRanges.map((r, i) => [String(i), r]))(
    "when commit_range invalid (%s) then revs raise",
    (_name, rangeValue) => {
      expect(() =>
        diffRevs({
          repo_path: "/r",
          diff_source: "commit_range",
          base_commit: "a",
          commit_range: rangeValue,
        }),
      ).toThrow("commit_range");
    },
  );

  it("when base commit is oldest then revs raise", () => {
    expect(() =>
      diffRevs({
        repo_path: "/r",
        diff_source: "commit_range",
        base_commit: "a",
        commit_range: ["a", "b"],
      }),
    ).toThrow("base_commit");
  });

  it("when diff_source is explicitly null then working_tree default applies", () => {
    expect(diffRevs({ repo_path: "/r", diff_source: null })).toBeNull();
  });

  it("when repo path missing then revs raise", () => {
    expect(() =>
      diffRevs({
        diff_source: "commit_range",
        base_commit: "a",
        commit_range: ["a"],
      }),
    ).toThrow("repo_path");
  });

  it("when session revs fails then error string is returned", async () => {
    const result = await sessionRevs({
      diff_source: "pr",
      commit_range: ["a"],
    });
    expect(result).toEqual({
      revs: null,
      error: "ошибка: неизвестный источник диффа: 'pr'",
    });
  });
});

describe("hunkFor", () => {
  const anchorCases = [
    {
      name: "added_line",
      line: "6",
      side: "new",
      expected: [
        "    @@ -3,8 +3,9 @@ l2",
        "     l3",
        "     l4",
        "     l5",
        "    -l6",
        "    -l7",
        "    >> +x",
        "    +y",
        "    +z",
        "     l8",
        "     l9",
        "     l10",
      ],
    },
    {
      name: "deleted_line",
      line: "6",
      side: "old",
      expected: [
        "    @@ -3,8 +3,9 @@ l2",
        "     l3",
        "     l4",
        "     l5",
        "    >> -l6",
        "    -l7",
        "    +x",
        "    +y",
        "    +z",
        "     l8",
        "     l9",
        "     l10",
      ],
    },
    {
      name: "context_line",
      line: "4",
      side: "new",
      expected: [
        "    @@ -3,8 +3,9 @@ l2",
        "     l3",
        "    >>  l4",
        "     l5",
        "    -l6",
        "    -l7",
        "    +x",
        "    +y",
        "    +z",
        "     l8",
        "     l9",
        "    ...",
      ],
    },
  ];
  it.each(anchorCases)("when anchor covers $name line then hunk marks it", async ({ name, line, side, expected }) => {
    const dir = await tempDir();
    const { repo, second } = await fixtureRepo(dir);
    const revs = diffRevs(rangeSession(repo, second, "src/a.py", line, side))!;
    expect(await hunkFor(revs, "src/a.py", line, side)).toEqual(expected);
  });

  it("when hunk exceeds anchor window then block is clipped", async () => {
    const dir = await tempDir();
    const repo = await makeRepo(dir);
    await commitFile(repo, "base.txt", ["x"], "one");
    const lines = Array.from({ length: 40 }, (_, i) => `b${i + 1}`);
    const c2 = await commitFile(repo, "big.txt", lines, "two");
    const revs = diffRevs(rangeSession(repo, c2, "big.txt", "20"))!;
    const block = await hunkFor(revs, "big.txt", "20", "new");
    const expected = [
      "    @@ -0,0 +1,40 @@",
      "    ...",
      ...lines.slice(11, 19).map((l) => `    +${l}`),
      "    >> +b20",
      ...lines.slice(20, 28).map((l) => `    +${l}`),
      "    ...",
    ];
    expect(block).toEqual(expected);
  });

  it("when anchor line outside hunk then error", async () => {
    const dir = await tempDir();
    const { repo, second } = await fixtureRepo(dir);
    const revs = diffRevs(rangeSession(repo, second, "src/a.py", "1"))!;
    await expect(hunkFor(revs, "src/a.py", "1", "new")).rejects.toThrow("строка 1 не найдена");
  });

  it("when file not in diff then error", async () => {
    const dir = await tempDir();
    const { repo, second } = await fixtureRepo(dir);
    const revs = diffRevs(rangeSession(repo, second, "other.py"))!;
    await expect(hunkFor(revs, "other.py", "1", "new")).rejects.toThrow("не содержит hunk");
  });

  it("when commit is root then content is added", async () => {
    const dir = await tempDir();
    const repo = await makeRepo(dir);
    const c1 = await commitFile(repo, "a.txt", ["a1", "a2", "a3"], "root");
    const revs = diffRevs(rangeSession(repo, c1, "a.txt", "2"))!;
    expect(await hunkFor(revs, "a.txt", "2", "new")).toEqual([
      "    @@ -0,0 +1,3 @@",
      "    +a1",
      "    >> +a2",
      "    +a3",
    ]);
  });

  it("when path is commit message then block is message", async () => {
    const dir = await tempDir();
    const repo = await makeRepo(dir);
    const c1 = await commitFile(repo, "a.txt", ["a1"], "subject line\n\nbody line");
    const path = `Commit Message (${c1.slice(0, 7)})`;
    const revs = diffRevs(rangeSession(repo, c1, path, "3"))!;
    expect(await hunkFor(revs, path, "3", "new")).toEqual([
      "     subject line",
      "     ",
      "    >>  body line",
    ]);
  });

  it("when commit message is empty then error says line not found", async () => {
    const dir = await tempDir();
    const repo = await makeRepo(dir);
    const c1 = await commitFile(repo, "a.txt", ["a1"], "");
    const path = `Commit Message (${c1.slice(0, 7)})`;
    const revs = diffRevs(rangeSession(repo, c1, path, "1"))!;
    await expect(hunkFor(revs, path, "1", "new")).rejects.toThrow("не найдена в сообщении");
  });

  it("when commit message line missing then error", async () => {
    const dir = await tempDir();
    const repo = await makeRepo(dir);
    const c1 = await commitFile(repo, "a.txt", ["a1"], "subject");
    const path = `Commit Message (${c1.slice(0, 7)})`;
    const revs = diffRevs(rangeSession(repo, c1, path, "9"))!;
    await expect(hunkFor(revs, path, "9", "new")).rejects.toThrow("не найдена в сообщении");
  });

  it("when file is binary then error", async () => {
    const dir = await tempDir();
    const repo = await makeRepo(dir);
    await commitFile(repo, "b.bin", [Buffer.from("\x00one")], "one");
    const c2 = await commitFile(repo, "b.bin", [Buffer.from("\x00two")], "two");
    const revs = diffRevs(rangeSession(repo, c2, "b.bin"))!;
    await expect(hunkFor(revs, "b.bin", "1", "new")).rejects.toThrow("не содержит hunk");
  });

  it("when file deleted then old side hunk and new side error", async () => {
    const dir = await tempDir();
    const repo = await makeRepo(dir);
    const lines = Array.from({ length: 5 }, (_, i) => `g${i + 1}`);
    await commitFile(repo, "gone.txt", lines, "one");
    await unlink(join(repo, "gone.txt"));
    await git(repo, "add", "--", "gone.txt");
    await git(repo, "commit", "-q", "-m", "two");
    const head = await headRev(repo);
    const revs = diffRevs(rangeSession(repo, head, "gone.txt"))!;
    expect(await hunkFor(revs, "gone.txt", "2", "old")).toEqual([
      "    @@ -1,5 +0,0 @@",
      "    -g1",
      "    >> -g2",
      "    -g3",
      "    -g4",
      "    -g5",
    ]);
    await expect(hunkFor(revs, "gone.txt", "2", "new")).rejects.toThrow("строка 2 не найдена");
  });

  it("when side missing then error", async () => {
    const revs: DiffRevs = { repoPath: "/repo", baseCommit: "a^", headCommit: "a" };
    await expect(hunkFor(revs, "a.py", "1", null)).rejects.toThrow("side должен быть");
  });

  it("when line not a number then error", async () => {
    const dir = await tempDir();
    const { repo, second } = await fixtureRepo(dir);
    const revs = diffRevs(rangeSession(repo, second))!;
    await expect(hunkFor(revs, "src/a.py", "6x", "new")).rejects.toThrow("некорректный номер строки");
  });

  it("when diff has non-utf8 bytes then decode replacement", async () => {
    const dir = await tempDir();
    const repo = await makeRepo(dir);
    await commitFile(repo, "n.txt", [Buffer.from("ok"), Buffer.from("\xff\xfe bad", "latin1"), Buffer.from("rest")], "one");
    await commitFile(repo, "n.txt", [Buffer.from("OK"), Buffer.from("\xff\xfe bad", "latin1"), Buffer.from("rest")], "two");
    const head = await headRev(repo);
    const revs = diffRevs(rangeSession(repo, head, "n.txt"))!;
    expect(await hunkFor(revs, "n.txt", "2", "new")).toEqual([
      "    @@ -1,3 +1,3 @@",
      "    -ok",
      "    +OK",
      "    >>  \ufffd\ufffd bad",
      "     rest",
    ]);
  });
});

describe("buildContexts", () => {
  it("when revs are null then contexts are empty without errors", async () => {
    const contexts = await buildContexts(null, [
      comment({ id: "c1", path: "a.py", line: "1", side: "new" }),
    ]);
    expect(contexts.size).toBe(0);
  });

  it("when rebuild fails then error line is indented one line", async () => {
    const dir = await tempDir();
    const { repo, second } = await fixtureRepo(dir);
    const revs = diffRevs(rangeSession(repo, second, "src/a.py", "1"))!;
    const contexts = await buildContexts(revs, [
      comment({ id: "c1", path: "src/a.py", line: "1", side: "new" }),
    ]);
    expect(contexts.get("c1")).toEqual([
      "    ошибка: не удалось собрать дифф-контекст для src/a.py:1 +: строка 1 не найдена в диффе: 'src/a.py'",
    ]);
  });

  it("when side missing in comment then error line", async () => {
    const dir = await tempDir();
    const { repo, second } = await fixtureRepo(dir);
    const revs = diffRevs(rangeSession(repo, second, "src/a.py", "6", null))!;
    const contexts = await buildContexts(revs, [
      comment({ id: "c1", path: "src/a.py", line: "6", side: null }),
    ]);
    expect(contexts.get("c1")).toEqual([
      "    ошибка: не удалось собрать дифф-контекст для src/a.py:6 +: side должен быть 'new' или 'old': null",
    ]);
  });

  it("when comment has no line then contexts skip it", async () => {
    const dir = await tempDir();
    const { repo, second } = await fixtureRepo(dir);
    const revs = diffRevs(rangeSession(repo, second))!;
    const contexts = await buildContexts(revs, [
      comment({ id: "c1", path: "src/a.py", line: null }),
    ]);
    expect(contexts.size).toBe(0);
  });
});
