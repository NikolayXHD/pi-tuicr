import { describe, expect, it } from "vitest";

import { anchor, commentsWord, formatCommentMessage, formatListing } from "../src/format.ts";
import { extractComments, listComments, type Comment } from "../src/reviews.ts";
function comment(partial: Partial<Comment> & Pick<Comment, "id">): Comment {
  return {
    path: null,
    line: null,
    side: null,
    author: "user",
    content: "text",
    createdAt: "",
    ...partial,
  };
}

describe("anchor", () => {
  it("when comment is a line anchor then address carries path, line and sign", () => {
    expect(
      anchor(comment({ id: "c1", path: "src/a.py", line: "12", side: "new" })),
    ).toBe("src/a.py:12 +");
    expect(
      anchor(comment({ id: "c1", path: "src/a.py", line: "30", side: "old" })),
    ).toBe("src/a.py:30 -");
  });

  it("when comment is a file or review anchor then address is path or review", () => {
    expect(anchor(comment({ id: "c1", path: "src/b.py" }))).toBe("src/b.py");
    expect(anchor(comment({ id: "c1" }))).toBe("review");
  });
});

describe("formatListing", () => {
  const listingData = {
    files: {
      "src/a.py": {
        line_comments: {
          "12": [
            { id: "c1", side: "new", author: "kolia", created_at: "2026-01-02T00:00:00Z", content: "first" },
            { id: "c2", side: "new", author: "pi", created_at: "2026-01-01T00:00:00Z", content: "fixed" },
          ],
          "30": [
            { id: "c3", side: "old", author: "kolia", created_at: "2026-01-03T00:00:00Z", content: "about the old\nline" },
          ],
        },
        file_comments: [
          { id: "c4", author: "kolia", created_at: "2026-01-04T00:00:00Z", content: "file-wide" },
        ],
      },
    },
    review_comments: [
      { id: "c5", author: "kolia", created_at: "2026-01-05T00:00:00Z", content: "general" },
    ],
  };

  it("when listing has comments then blocks are chronological and verbatim", () => {
    expect(formatListing(listComments(listingData))).toBe(
      "src/a.py:12 + [pi 2026-01-01T00:00:00Z]\nfixed\n\n" +
        "src/a.py:12 + [kolia 2026-01-02T00:00:00Z]\nfirst\n\n" +
        "src/a.py:30 - [kolia 2026-01-03T00:00:00Z]\nabout the old\nline\n\n" +
        "src/a.py [kolia 2026-01-04T00:00:00Z]\nfile-wide\n\n" +
        "review [kolia 2026-01-05T00:00:00Z]\ngeneral",
    );
  });

  it("when listing has context then blocks carry it", () => {
    const label = "main/worktree/abc1234";
    const c1 = comment({ id: "c1", path: "src/a.py", line: "12", side: "new", author: "kolia", createdAt: "2026-01-02T00:00:00Z", content: "first" });
    const c2 = comment({ id: "c2", path: "src/a.py", line: "12", side: "new", author: "pi", createdAt: "2026-01-01T00:00:00Z", content: "fixed" });
    const contexts = new Map([
      ["c1", ["@@ -1,1 +1,1 @@"]],
      ["c2", ["error: …"]],
    ]);
    expect(formatListing([c2, c1], contexts, label)).toBe(
      `review [${label}]: 2 comments\n\n` +
        `[${label}] src/a.py:12 + [pi 2026-01-01T00:00:00Z]\nfixed\n\nerror: …\n\n` +
        `[${label}] src/a.py:12 + [kolia 2026-01-02T00:00:00Z]\nfirst\n\n@@ -1,1 +1,1 @@`,
    );
  });

  it("when listing contexts are empty then output is unchanged", () => {
    const c1 = comment({ id: "c1", path: "src/b.py", author: "kolia", createdAt: "2026-01-02T00:00:00Z", content: "file-wide" });
    const c2 = comment({ id: "c2", author: "kolia", createdAt: "2026-01-03T00:00:00Z", content: "general" });
    expect(formatListing([c1, c2], new Map())).toBe(
      "src/b.py [kolia 2026-01-02T00:00:00Z]\nfile-wide\n\n" +
        "review [kolia 2026-01-03T00:00:00Z]\ngeneral",
    );
  });

  it("when listing has label then header carries label and count", () => {
    const c1 = comment({ id: "c1", path: "src/a.py", line: "1", side: "new", author: "kolia", createdAt: "2026-01-01T00:00:00Z", content: "one" });
    const c2 = comment({ id: "c2", path: "src/a.py", line: "2", side: "new", author: "kolia", createdAt: "2026-01-02T00:00:00Z", content: "two" });
    const label = "main/commits/abc1234..def5678";
    expect(formatListing([c1, c2], null, label)).toBe(
      `review [${label}]: 2 comments\n\n` +
        `[${label}] src/a.py:1 + [kolia 2026-01-01T00:00:00Z]\none\n\n` +
        `[${label}] src/a.py:2 + [kolia 2026-01-02T00:00:00Z]\ntwo`,
    );
  });

  it("when listing has zero comments then header stays visible", () => {
    expect(formatListing([], null, "main/commits/abc1234..def5678")).toBe(
      "review [main/commits/abc1234..def5678]: 0 comments",
    );
  });

  it("when comment count changes then header word inflects", () => {
    const expected: Record<number, string> = {
      0: "0 comments",
      1: "1 comment",
      2: "2 comments",
      5: "5 comments",
      11: "11 comments",
      21: "21 comments",
    };
    const single = comment({ id: "c1", path: "src/a.py", line: "1", side: "new", author: "kolia", createdAt: "2026-01-01T00:00:00Z", content: "x" });
    for (const [n, word] of Object.entries(expected)) {
      const header = formatListing(Array.from({ length: Number(n) }, () => single), null, "l").split("\n")[0];
      expect(header).toBe(`review [l]: ${word}`);
      expect(commentsWord(Number(n))).toBe(word.split(" ")[1]);
    }
  });
});

describe("formatCommentMessage", () => {
  it("when a line comment then the message lists every reply parameter", () => {
    const c = comment({ id: "c1", path: "src/a.py", line: "12", side: "new", content: "question" });
    expect(formatCommentMessage(c, "main/commits/a..b")).toBe(
      "tuicr — label: main/commits/a..b, path: src/a.py, line: 12, side: new\n" +
        "\n" +
        "question\n" +
        "\n" +
        "**target: src/a.py:12 (new)**",
    );
  });

  it("when a file comment then line and side are absent", () => {
    const c = comment({ id: "c1", path: "src/a.py", content: "file-wide" });
    expect(formatCommentMessage(c, "l")).toBe(
      "tuicr — label: l, path: src/a.py\n\nfile-wide\n\n**target: src/a.py**",
    );
  });

  it("when a review comment then only the label is listed", () => {
    const c = comment({ id: "c1", content: "general" });
    expect(formatCommentMessage(c, "l")).toBe(
      "tuicr — label: l\n\ngeneral\n\n**target: review**",
    );
  });

  it("when contexts exist then the diff window follows the text", () => {
    const c = comment({ id: "c1", path: "src/a.py", line: "12", side: "new", content: "question" });
    const contexts = new Map([["c1", ["@@ -9,7 +9,9 @@", ">> +b"]]]);
    expect(formatCommentMessage(c, "l", contexts)).toContain(
      "question\n\n**target: src/a.py:12 (new)**\n\n```diff\n@@ -9,7 +9,9 @@\n>> +b\n```",
    );
  });

  it("when the comment comes from a session file then the message is built from it", () => {
    const data = {
      files: { "src/a.py": { line_comments: { "12": [{ id: "c1", side: "new", author: "user", content: "question" }] } } },
    };
    const c = [...extractComments(data as never).values()][0]!;
    expect(formatCommentMessage(c, "l")).toContain("tuicr — label: l, path: src/a.py, line: 12, side: new");
  });
});
