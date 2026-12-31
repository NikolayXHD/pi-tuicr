import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { listingFor, runList } from "../src/listing.ts";
import type { TuicrRunner } from "../src/reply.ts";
import type { LiveEntry, TuicrPaths } from "../src/reviews.ts";
import { writeSessionFile } from "./helpers.ts";

const SLUG = "owner/repo@main/commits/aaa1111..aaa1111";
const LABEL = "main/commits/aaa1111..aaa1111";

async function tempPaths(): Promise<{ dir: string; paths: TuicrPaths }> {
  const dir = await mkdtemp(join(tmpdir(), "tuicr-listing-"));
  return { dir, paths: { activeSessions: join(dir, "active_sessions.json"), revDir: dir } };
}

function comment(cid: string, path: string | null, line: string | null, created: string) {
  return { id: cid, side: "new", author: "kolia", created_at: created, content: cid };
}

describe("listingFor", () => {
  it("when comments scattered then listing follows reading order", async () => {
    const { dir, paths } = await tempPaths();
    const data = {
      repo_path: "/repo",
      diff_source: "pristine",
      files: {
        "src/b.py": { line_comments: { "2": [comment("b2", "src/b.py", "2", "02")] } },
        "src/a.py": {
          line_comments: {
            "30": [comment("a30", "src/a.py", "30", "03")],
            "5": [
              comment("a5-late", "src/a.py", "5", "09"),
              comment("a5-early", "src/a.py", "5", "01"),
            ],
          },
          file_comments: [comment("a-file", "src/a.py", null, "04")],
        },
      },
      review_comments: [comment("whole", null, null, "05")],
    };
    const path = await writeSessionFile(dir, "s.json", data);
    const out = await listingFor(SLUG, [{ pid: 1, slug: SLUG, path }], paths);
    const blocks = out.trim().split("\n\n");
    expect(blocks[0]).toBe(`ревью [${LABEL}]: 6 комментариев`);
    const heads = blocks.slice(1).map((block) => block.split("\n")[0]!);
    const anchors = heads.map((head) => head.split("] ")[1]!.split(" [")[0]!);
    expect(anchors).toEqual([
      "src/b.py:2 +",
      "src/a.py:5 +",
      "src/a.py:5 +",
      "src/a.py:30 +",
      "src/a.py",
      "review",
    ]);
    expect(heads[0]!.startsWith(`[${LABEL}]`)).toBe(true);
    expect(out.indexOf("a5-early")).toBeLessThan(out.indexOf("a5-late"));
  });

  it("when listing session has no comments then header stays visible", async () => {
    const { dir, paths } = await tempPaths();
    const data = {
      repo_path: "/repo",
      diff_source: "staged_and_unstaged",
      files: {},
      review_comments: [],
    };
    const path = await writeSessionFile(dir, "s.json", data);
    const out = await listingFor(SLUG, [{ pid: 1, slug: SLUG, path }], paths);
    expect(out.trim()).toBe(`ревью [${LABEL}]: 0 комментариев`);
  });

  it("when session file is unreadable then warning is logged and listing continues", async () => {
    const { dir, paths } = await tempPaths();
    const broken = join(dir, "broken.json");
    await writeFile(broken, "{not json", "utf8");
    const good = await writeSessionFile(dir, "good.json", {
      repo_path: "/repo",
      diff_source: "pristine",
      files: {
        "src/a.py": { line_comments: { "1": [comment("c1", "src/a.py", "1", "01")] } },
      },
    });
    const warnings: string[] = [];
    const out = await listingFor(
      SLUG,
      [
        { pid: 1, slug: SLUG, path: broken },
        { pid: 1, slug: SLUG, path: good },
      ],
      paths,
      (m) => warnings.push(m),
    );
    expect(warnings.join("\n")).toContain("не читается");
    expect(out).toContain("c1");
  });

  it("when several reviews share a listing then entries merge by slug", async () => {
    const { dir, paths } = await tempPaths();
    const first = await writeSessionFile(dir, "a.json", {
      repo_path: "/repo",
      diff_source: "pristine",
      files: { "src/a.py": { line_comments: { "1": [comment("c1", "src/a.py", "1", "01")] } } },
    });
    const second = await writeSessionFile(dir, "b.json", {
      repo_path: "/repo",
      diff_source: "pristine",
      files: { "src/b.py": { line_comments: { "2": [comment("c2", "src/b.py", "2", "02")] } } },
    });
    const entries: LiveEntry[] = [
      { pid: 1, slug: SLUG, path: first },
      { pid: 1, slug: SLUG, path: second },
    ];
    const out = await listingFor(SLUG, entries, paths);
    expect(out).toContain(`ревью [${LABEL}]: 2 комментария`);
    expect(out).toContain("c1");
    expect(out).toContain("c2");
  });
});
describe("runList", () => {
  it("when live reviews exist then the listing carries their labels", async () => {
    const { dir, paths } = await tempPaths();
    const sessionPath = await writeSessionFile(dir, "s.json", {
      repo_path: dir,
      diff_source: "pristine",
      files: { "src/a.py": { line_comments: { "1": [comment("c1", "src/a.py", "1", "01")] } } },
    });
    await writeFile(
      paths.activeSessions,
      JSON.stringify({ sessions: [{ pid: process.pid, slug: SLUG, path: sessionPath }] }),
      "utf8",
    );
    const out = await runList(dir, { paths });
    expect(out).toContain(`ревью [${LABEL}]: 1 комментарий`);
    expect(out).toContain("c1");
  });

  it("when no live reviews then the freshest review from the index is listed", async () => {
    const { dir, paths } = await tempPaths();
    const sessionPath = await writeSessionFile(dir, "s.json", {
      repo_path: "/repo",
      diff_source: "pristine",
      files: { "src/a.py": { line_comments: { "1": [comment("c1", "src/a.py", "1", "01")] } } },
    });
    await writeFile(
      join(dir, "index.json"),
      JSON.stringify({ entries: { [SLUG]: [{ path: sessionPath, updated_at: "2026-01-01T00:00:00Z" }] } }),
      "utf8",
    );
    const runner: TuicrRunner = async () => ({
      code: 0,
      stdout: JSON.stringify([{ slug: SLUG, active: true }]),
      stderr: "",
    });
    const out = await runList("/cwd", { paths, runner });
    expect(out).toContain(`ревью [${LABEL}]: 1 комментарий`);
    expect(out).toContain("c1");
  });

  it("when index does not give a session file then error is usage", async () => {
    const { paths } = await tempPaths();
    const runner: TuicrRunner = async () => ({
      code: 0,
      stdout: JSON.stringify([{ slug: SLUG, active: true }]),
      stderr: "",
    });
    await expect(runList("/cwd", { paths, runner })).rejects.toThrow(
      "индекс не даёт файл сессии",
    );
  });
});
