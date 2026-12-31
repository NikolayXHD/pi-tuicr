import { describe, expect, it } from "vitest";

import { tuicrBypassReason } from "../src/bash-guard.ts";

describe("tuicrBypassReason", () => {
  const blocked: [string, string][] = [
    ["прямой вызов", "tuicr review add --session slug --username pi -- текст"],
    ["после cd &&", "cd /repo && tuicr review add --session slug -- текст"],
    ["после записи в файл", "cat > /tmp/reply.txt <<'EOF'\nтекст\nEOF\ntuicr review add --session slug -- \"$(cat /tmp/reply.txt)\""],
    ["старый review.py --reply", "python3 ~/.pi/agent/skills/tuicr/review.py --reply '[l] src/a.py:1 + @/tmp/reply.txt'"],
    ["старый review.py --notify", "python3 review.py --notify &"],
  ];
  it.each(blocked)("when command is %s then bypass reason is returned", (_name, command) => {
    expect(tuicrBypassReason(command)).toContain("tuicr_reply");
  });

  const allowed: [string, string][] = [
    ["grep строки в кавычках", "grep -rn 'tuicr review add' docs/"],
    ["git commit с этой строкой", "git commit -m 'tuicr review add'"],
    ["чтение файла ответа", "cat /tmp/reply_listing_fixtures.txt"],
    ["список ревью", "tuicr review list"],
    ["обычная сборка", "cargo test"],
  ];
  it.each(allowed)("when command is %s then no block", (_name, command) => {
    expect(tuicrBypassReason(command)).toBeNull();
  });
});