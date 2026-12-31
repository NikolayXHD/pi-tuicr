import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  entriesBySlug,
  extractComments,
  liveSessions,
  normPath,
  readActiveSessions,
  readSessionFile,
  reviewLabel,
  sessionPathForSlug,
  defaultTuicrPaths,
  type TuicrPaths,
  type TuicrSession,
} from "../src/reviews.ts";
import { fileSession, lineSession, makeLineComment, reviewSession, writeSessionFile } from "./helpers.ts";

async function tempPaths(): Promise<{ dir: string; paths: TuicrPaths }> {
  const dir = await mkdtemp(join(tmpdir(), "tuicr-test-"));
  return { dir, paths: { activeSessions: join(dir, "active_sessions.json"), revDir: dir } };
}

async function writeActiveSessions(
  paths: TuicrPaths,
  sessions: unknown[],
): Promise<void> {
  await writeFile(paths.activeSessions, JSON.stringify({ version: "1.0", sessions }), "utf8");
}

function expectedComment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "c1",
    path: null,
    line: null,
    side: null,
    author: "user",
    content: "текст",
    createdAt: "",
    ...overrides,
  };
}

describe("extractComments", () => {
  it("when comment has anchor form then snapshot records it", () => {
    const cases: [TuicrSession, Record<string, unknown>][] = [
      [lineSession(), expectedComment({ path: "src/a.py", line: "12" })],
      [fileSession(), expectedComment({ path: "src/a.py" })],
      [reviewSession(), expectedComment()],
    ];
    for (const [data, expected] of cases) {
      const comments = extractComments(data);
      expect(comments.size).toBe(1);
      expect(comments.get("c1")).toEqual(expected);
    }
  });

  it("when comment is from agent then snapshot excludes it", () => {
    const data = lineSession("src/a.py", "12", makeLineComment("c1", "pi"));
    expect(extractComments(data).size).toBe(0);
  });

  it("when comment has no id then snapshot excludes it", () => {
    const comment = makeLineComment();
    delete comment["id"];
    expect(extractComments(lineSession("src/a.py", "12", comment)).size).toBe(0);
  });

  it("when comment has no author then snapshot uses question mark", () => {
    const comment = makeLineComment();
    delete comment["author"];
    const comments = extractComments(lineSession("src/a.py", "12", comment));
    expect(comments.get("c1")?.author).toBe("?");
  });

  it("when comment has no content then snapshot uses empty string", () => {
    const comment = makeLineComment();
    delete comment["content"];
    const comments = extractComments(lineSession("src/a.py", "12", comment));
    expect(comments.get("c1")?.content).toBe("");
  });

  it("when session has no files then snapshot is empty", () => {
    expect(extractComments({}).size).toBe(0);
  });

  it("when file comments is dict instead of list then no crash", () => {
    const data = {
      files: {
        "src/a.py": {
          line_comments: {},
          file_comments: { "0": [makeLineComment()] },
        },
      },
    };
    expect(extractComments(data).size).toBe(0);
  });

  it("when extracting for delta then pi comments are excluded", () => {
    const data = {
      files: {
        "src/a.py": {
          line_comments: {
            "12": [
              { id: "c1", author: "kolia", created_at: "2026-01-01T00:00:00Z", content: "первый" },
              { id: "c2", author: "pi", created_at: "2026-01-02T00:00:00Z", content: "ответ" },
            ],
          },
        },
      },
    };
    expect([...extractComments(data).keys()]).toEqual(["c1"]);
    expect([...extractComments(data, true).keys()]).toEqual(["c1", "c2"]);
  });
});

describe("liveSessions", () => {
  const SLUG = "owner/repo@main/commits/aaa1111..aaa1111";

  async function fixture(): Promise<{ dir: string; paths: TuicrPaths; repo: string }> {
    const { dir, paths } = await tempPaths();
    const repo = join(dir, "repo");
    const sessionFile = await writeSessionFile(dir, "s.json", { repo_path: repo });
    await writeFile(
      paths.activeSessions,
      JSON.stringify({
        sessions: [{ pid: 4242, slug: SLUG, path: sessionFile }],
      }),
      "utf8",
    );
    return { dir, paths, repo };
  }

  it("when pid is dead then entry is skipped", async () => {
    const { paths, repo } = await fixture();
    const live = await liveSessions(repo, paths, () => false);
    expect(live).toEqual([]);
  });

  it("when pid is alive and repo matches then entry is live", async () => {
    const { paths, repo } = await fixture();
    const live = await liveSessions(repo, paths, (pid) => pid === 4242);
    expect(live).toHaveLength(1);
    expect(live[0]?.slug).toBe(SLUG);
  });

  it("when repo path differs from cwd then entry is skipped", async () => {
    const { paths } = await fixture();
    const live = await liveSessions("/some/other/repo", paths, () => true);
    expect(live).toEqual([]);
  });

  it("when slug is a pr session then entry is skipped", async () => {
    const { dir, paths } = await tempPaths();
    const repo = join(dir, "repo");
    const sessionFile = await writeSessionFile(dir, "s.json", { repo_path: repo });
    await writeActiveSessions(paths, [
      { pid: 1, slug: "gh:owner/repo/pr/125", path: sessionFile },
    ]);
    const live = await liveSessions(repo, paths, () => true);
    expect(live).toEqual([]);
  });

  it("when repo path has trailing slash then cwd still matches", async () => {
    const { dir, paths } = await tempPaths();
    const repo = join(dir, "repo");
    const sessionFile = await writeSessionFile(dir, "s.json", { repo_path: repo + "/" });
    await writeActiveSessions(paths, [{ pid: 1, slug: "owner/repo@main/x", path: sessionFile }]);
    const live = await liveSessions(repo, paths, () => true);
    expect(live).toHaveLength(1);
  });

  it("when active sessions file is broken then live list is empty", async () => {
    const { paths } = await tempPaths();
    await writeFile(paths.activeSessions, "{broken", "utf8");
    expect(await readActiveSessions(paths)).toEqual([]);
  });
});

describe("entriesBySlug", () => {
  it("when one review has two files then entries group by slug", () => {
    const grouped = entriesBySlug([
      { pid: 1, slug: "s@l", path: "/a.json" },
      { pid: 1, slug: "s@l", path: "/b.json" },
      { pid: 2, slug: "t@l", path: "/c.json" },
    ]);
    expect([...grouped.keys()]).toEqual(["s@l", "t@l"]);
    expect(grouped.get("s@l")).toHaveLength(2);
  });
});

describe("reviewLabel", () => {
  it("when slug has label then part after last @ is the label", () => {
    expect(reviewLabel("owner/repo@main/commits/aaa1111..aaa1111")).toBe(
      "main/commits/aaa1111..aaa1111",
    );
  });
});

describe("sessionPathForSlug", () => {
  it("when index has candidates then newest by updated_at wins", async () => {
    const { dir, paths } = await tempPaths();
    await writeFile(
      join(dir, "index.json"),
      JSON.stringify({
        entries: {
          "s@l": [
            { path: "sessions/old.json", updated_at: "2026-01-01T00:00:00Z" },
            { path: "sessions/new.json", updated_at: "2026-02-01T00:00:00Z" },
          ],
        },
      }),
      "utf8",
    );
    expect(await sessionPathForSlug("s@l", paths)).toBe(join(dir, "sessions/new.json"));
  });

  it("when index has no entry then path is null", async () => {
    const { dir, paths } = await tempPaths();
    await writeFile(join(dir, "index.json"), JSON.stringify({ entries: {} }), "utf8");
    expect(await sessionPathForSlug("s@l", paths)).toBeNull();
  });

  it("when index is missing then path is null", async () => {
    const { paths } = await tempPaths();
    expect(await sessionPathForSlug("s@l", paths)).toBeNull();
  });

  it("when updated_at is equal then the first candidate wins", async () => {
    const { dir, paths } = await tempPaths();
    await writeFile(
      join(dir, "index.json"),
      JSON.stringify({
        entries: {
          "s@l": [
            { path: "sessions/first.json", updated_at: "2026-01-01T00:00:00Z" },
            { path: "sessions/second.json", updated_at: "2026-01-01T00:00:00Z" },
          ],
        },
      }),
      "utf8",
    );
    expect(await sessionPathForSlug("s@l", paths)).toBe(join(dir, "sessions/first.json"));
  });
});

describe("readSessionFile", () => {
  it("when file is a json object then it is returned", async () => {
    const { dir } = await tempPaths();
    const path = await writeSessionFile(dir, "s.json", { repo_path: "/r" });
    expect(await readSessionFile(path)).toEqual({ repo_path: "/r" });
  });

  it("when file is broken then it raises", async () => {
    const { dir } = await tempPaths();
    const path = join(dir, "broken.json");
    await writeFile(path, "{broken", "utf8");
    await expect(readSessionFile(path)).rejects.toThrow();
  });

  it("when file is a json array then it raises", async () => {
    const { dir } = await tempPaths();
    const path = await writeSessionFile(dir, "arr.json", [1, 2]);
    await expect(readSessionFile(path)).rejects.toThrow("ожидался JSON-объект");
  });
});

describe("normPath", () => {
  it("when path has home prefix then it expands to home directory", () => {
    expect(normPath("~")).toBe(process.env.HOME);
    expect(normPath("~/x")).toBe(join(process.env.HOME!, "x"));
  });

  it("when path has redundant separators then it normalizes them", () => {
    expect(normPath("/a//b/./c")).toBe("/a/b/c");
  });
});

describe("defaultTuicrPaths", () => {
  it("when defaults are used then they point at the tuicr data directory", () => {
    expect(defaultTuicrPaths.activeSessions).toContain(".local/share/tuicr/reviews");
    expect(defaultTuicrPaths.revDir).toContain(".local/share/tuicr/reviews");
  });
});