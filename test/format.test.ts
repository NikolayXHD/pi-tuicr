import { describe, expect, it } from "vitest";

import { anchor, commentsWord, formatDelta, formatListing } from "../src/format.ts";
import { extractComments, listComments, type Comment, type TuicrSession } from "../src/reviews.ts";
import { parseAddress } from "../src/reply.ts";
import {
  fileSession,
  lineSession,
  makeLineComment,
  reviewSession,
} from "./helpers.ts";

function comment(partial: Partial<Comment> & Pick<Comment, "id">): Comment {
  return {
    path: null,
    line: null,
    side: null,
    author: "user",
    content: "текст",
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

describe("formatDelta", () => {
  it("when new comment has anchor form then line is address and text", () => {
    expect(
      formatDelta(["c1"], new Map([["c1", comment({ id: "c1", path: "src/a.py", line: "12", side: "new", content: "вопрос" })]])),
    ).toBe("src/a.py:12 + — вопрос");
  });

  it("when content has newlines then line keeps them", () => {
    expect(
      formatDelta(["c1"], new Map([["c1", comment({ id: "c1", path: "src/a.py", line: "1", content: "первая\nвторая" })]])),
    ).toBe("src/a.py:1 + — первая\nвторая");
  });

  it("when delta has context then block is head plus lines", () => {
    const contexts = new Map([["c1", ["    @@ -9,7 +9,9 @@", "     a", "    >> +b", "     c"]]]);
    expect(
      formatDelta(["c1"], new Map([["c1", comment({ id: "c1", path: "src/a.py", line: "12", side: "new", content: "вопрос" })]]), contexts),
    ).toBe(
      "src/a.py:12 + — вопрос\n" +
        "    @@ -9,7 +9,9 @@\n     a\n    >> +b\n     c",
    );
  });

  it("when delta mixes context and error then blocks keep order", () => {
    const c1 = comment({ id: "c1", path: "src/a.py", line: "12", side: "new", content: "вопрос 1" });
    const c2 = comment({ id: "c2", path: "src/b.py", line: "30", side: "old", content: "вопрос 2" });
    const contexts = new Map([
      ["c1", ["    @@ -9,7 +9,9 @@", "    >> +b"]],
      ["c2", ["    ошибка: не удалось собрать дифф-контекст для src/b.py:30 -: …"]],
    ]);
    expect(formatDelta(["c1", "c2"], new Map([["c1", c1], ["c2", c2]]), contexts)).toBe(
      "src/a.py:12 + — вопрос 1\n    @@ -9,7 +9,9 @@\n    >> +b\n" +
        "src/b.py:30 - — вопрос 2\n    ошибка: не удалось собрать дифф-контекст для src/b.py:30 -: …",
    );
  });

  it("when delta has label then block starts with it", () => {
    const contexts = new Map([["c1", ["    @@ -3,8 +3,9 @@"]]]);
    expect(
      formatDelta(["c1"], new Map([["c1", comment({ id: "c1", path: "src/a.py", line: "12", side: "new", content: "вопрос" })]]), contexts, "main/commits/aaa1111..aaa1111"),
    ).toBe(
      "[main/commits/aaa1111..aaa1111] src/a.py:12 + — вопрос\n" + "    @@ -3,8 +3,9 @@",
    );
  });
});

describe("formatListing", () => {
  const listingData = {
    files: {
      "src/a.py": {
        line_comments: {
          "12": [
            { id: "c1", side: "new", author: "kolia", created_at: "2026-01-02T00:00:00Z", content: "первый" },
            { id: "c2", side: "new", author: "pi", created_at: "2026-01-01T00:00:00Z", content: "fixed" },
          ],
          "30": [
            { id: "c3", side: "old", author: "kolia", created_at: "2026-01-03T00:00:00Z", content: "о старой\nстроке" },
          ],
        },
        file_comments: [
          { id: "c4", author: "kolia", created_at: "2026-01-04T00:00:00Z", content: "по файлу" },
        ],
      },
    },
    review_comments: [
      { id: "c5", author: "kolia", created_at: "2026-01-05T00:00:00Z", content: "общий" },
    ],
  };

  it("when listing has comments then blocks are chronological and verbatim", () => {
    expect(formatListing(listComments(listingData))).toBe(
      "src/a.py:12 + [pi 2026-01-01T00:00:00Z]\nfixed\n\n" +
        "src/a.py:12 + [kolia 2026-01-02T00:00:00Z]\nпервый\n\n" +
        "src/a.py:30 - [kolia 2026-01-03T00:00:00Z]\nо старой\nстроке\n\n" +
        "src/a.py [kolia 2026-01-04T00:00:00Z]\nпо файлу\n\n" +
        "review [kolia 2026-01-05T00:00:00Z]\nобщий",
    );
  });

  it("when listing has context then blocks carry it", () => {
    const label = "main/worktree/abc1234";
    const c1 = comment({ id: "c1", path: "src/a.py", line: "12", side: "new", author: "kolia", createdAt: "2026-01-02T00:00:00Z", content: "первый" });
    const c2 = comment({ id: "c2", path: "src/a.py", line: "12", side: "new", author: "pi", createdAt: "2026-01-01T00:00:00Z", content: "fixed" });
    const contexts = new Map([
      ["c1", ["    @@ -1,1 +1,1 @@"]],
      ["c2", ["    ошибка: …"]],
    ]);
    expect(formatListing([c2, c1], contexts, label)).toBe(
      `ревью [${label}]: 2 комментария\n\n` +
        `[${label}] src/a.py:12 + [pi 2026-01-01T00:00:00Z]\nfixed\n    ошибка: …\n\n` +
        `[${label}] src/a.py:12 + [kolia 2026-01-02T00:00:00Z]\nпервый\n    @@ -1,1 +1,1 @@`,
    );
  });

  it("when listing contexts are empty then output is unchanged", () => {
    const c1 = comment({ id: "c1", path: "src/b.py", author: "kolia", createdAt: "2026-01-02T00:00:00Z", content: "по файлу" });
    const c2 = comment({ id: "c2", author: "kolia", createdAt: "2026-01-03T00:00:00Z", content: "общий" });
    expect(formatListing([c1, c2], new Map())).toBe(
      "src/b.py [kolia 2026-01-02T00:00:00Z]\nпо файлу\n\n" +
        "review [kolia 2026-01-03T00:00:00Z]\nобщий",
    );
  });

  it("when listing has label then header carries label and count", () => {
    const c1 = comment({ id: "c1", path: "src/a.py", line: "1", side: "new", author: "kolia", createdAt: "2026-01-01T00:00:00Z", content: "один" });
    const c2 = comment({ id: "c2", path: "src/a.py", line: "2", side: "new", author: "kolia", createdAt: "2026-01-02T00:00:00Z", content: "два" });
    const label = "main/commits/abc1234..def5678";
    expect(formatListing([c1, c2], null, label)).toBe(
      `ревью [${label}]: 2 комментария\n\n` +
        `[${label}] src/a.py:1 + [kolia 2026-01-01T00:00:00Z]\nодин\n\n` +
        `[${label}] src/a.py:2 + [kolia 2026-01-02T00:00:00Z]\nдва`,
    );
  });

  it("when listing has zero comments then header stays visible", () => {
    expect(formatListing([], null, "main/commits/abc1234..def5678")).toBe(
      "ревью [main/commits/abc1234..def5678]: 0 комментариев",
    );
  });

  it("when comment count changes then header word inflects", () => {
    const expected: Record<number, string> = {
      0: "0 комментариев",
      1: "1 комментарий",
      2: "2 комментария",
      5: "5 комментариев",
      11: "11 комментариев",
      21: "21 комментарий",
    };
    const single = comment({ id: "c1", path: "src/a.py", line: "1", side: "new", author: "kolia", createdAt: "2026-01-01T00:00:00Z", content: "x" });
    for (const [n, word] of Object.entries(expected)) {
      const header = formatListing(Array.from({ length: Number(n) }, () => single), null, "l").split("\n")[0];
      expect(header).toBe(`ревью [l]: ${word}`);
      expect(commentsWord(Number(n))).toBe(word.split(" ")[1]);
    }
  });
});

describe("roundtrip дельта → parseAddress", () => {
  it("when blocks follow then head lines roundtrip through parseAddress", () => {
    const label = "main/commits/aaa1111..aaa1111";
    const first = comment({ id: "c1", path: "src/a.py", line: "12", side: "new", content: "один" });
    const second = comment({ id: "c2", path: "src/b.py", line: "30", side: "old", content: "два" });
    const contexts = new Map([
      ["c1", ["    @@ -9,7 +9,9 @@", "    >> +b"]],
      ["c2", ["    ошибка: …"]],
    ]);
    const message = formatDelta(
      ["c1", "c2"],
      new Map([["c1", first], ["c2", second]]),
      contexts,
      label,
    );
    const heads = message.split("\n").filter((line) => line && !line.startsWith(" "));
    expect(heads.map((head) => parseAddress(head.split(" — ")[0]!))).toEqual([
      { label, path: "src/a.py", line: "12", side: "new" },
      { label, path: "src/b.py", line: "30", side: "old" },
    ]);
  });
});

describe("extractComments через формат дельты", () => {
  const cases: [string, TuicrSession, string][] = [
    ["line", lineSession(), "src/a.py:12 + — текст"],
    ["file", fileSession(), "src/a.py — текст"],
    ["review", reviewSession(), "review — текст"],
  ];
  it.each(cases)("when %s anchor comes from session builder then delta line matches", (_name, data, expected) => {
    const comment = [...extractComments(data).values()][0]!;
    expect(formatDelta(["c1"], new Map([["c1", comment]]))).toBe(expected);
  });
});
