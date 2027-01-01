/**
 * pi-tuicr — a pi extension for tuicr code review from a pi session.
 *
 * Lifecycle: `session_start` starts watching the open reviews of the
 * directory, `session_shutdown` stops it. Delivery of new-comment deltas:
 * an idle session triggers the agent's reply immediately; a busy agent gets
 * the message woven into its current work (steer).
 *
 * Interface: `tuicr_list` — the comment list, `tuicr_reply` — a reply to a
 * review comment. The agent behaviour protocol lives in the tools'
 * promptGuidelines.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { runList } from "./listing.ts";
import { runReply } from "./reply.ts";
import { Watcher } from "./watcher.ts";

export default function (pi: ExtensionAPI): void {
  let watcher: Watcher | null = null;

  pi.on("session_start", (_event, ctx) => {
    watcher?.stop();
    watcher = new Watcher({
      cwd: ctx.cwd,
      sessionId: ctx.sessionManager.getSessionId(),
      deliver: (text) => {
        pi.sendMessage(
          { customType: "tuicr-review", content: text, display: true },
          ctx.isIdle() ? { triggerTurn: true } : { deliverAs: "steer" },
        );
      },
      log: (message) => console.error(`[pi-tuicr] ${message}`),
    });
    watcher.start();
  });

  pi.on("session_shutdown", () => {
    watcher?.stop();
    watcher = null;
  });

  pi.registerTool({
    name: "tuicr_list",
    label: "Tuicr list",
    description:
      "Comments of all open tuicr reviews of the current directory (each review has its own label). If there are no open reviews — the comments of the freshest review.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      try {
        const warnings: string[] = [];
        const text = await runList(ctx.cwd, {
          log: (message) => warnings.push(message),
        });
        const body = warnings.length > 0 ? `${text}\n\n${warnings.join("\n")}` : text;
        return { content: [{ type: "text", text: body }], details: {} };
      } catch (e) {
        return errorResult(e);
      }
    },
  });

  pi.registerTool({
    name: "tuicr_reply",
    label: "Tuicr reply",
    description:
      "Send a reply to a tuicr review comment. The comment location comes from the first line of its message: «tuicr: [label] path:line ± — comment text». Pass the location as label/path/line/side parameters and the reply text in text.",
    parameters: Type.Object({
      label: Type.Optional(
        Type.String({
          description:
            "Review label — the text in brackets in the first line of the comment message; omit when there is exactly one review in the directory",
        }),
      ),
      path: Type.Optional(
        Type.String({
          description:
            "Path of the commented file — the part before the colon in the first line; omit for a whole-review comment",
        }),
      ),
      line: Type.Optional(
        Type.Number({
          description:
            "Line number — the number after the colon in the first line; omit for a file-level comment",
        }),
      ),
      side: Type.Optional(
        Type.Union([Type.Literal("new"), Type.Literal("old")], {
          description:
            "Side of the commented line: new for an added line (+ in the message), old for a deleted line (-)",
        }),
      ),
      text: Type.String({ description: "Reply text" }),
    }),
    promptGuidelines: [
      "Each tuicr review comment arrives in the chat as its own message: the first line is «tuicr: [label] path:line ± — comment text»; below it, separated by a blank line, is the code context.",
      "Reply via tuicr_reply: pass the comment location as parameters — label (the text in brackets), path, line, side (new for +, old for -) — and the reply text in text.",
      "Omit label when there is exactly one review in the directory; omit path, line and side for a whole-review comment; omit line and side for a file comment.",
      "Do not duplicate the reply in the chat: explanatory prose and retelling of the review correspondence are not needed.",
      "An \"error: …\" line means the code context could not be obtained: tell the user about it.",
      "Write the reply text clearly: each thesis in its own paragraph.",
      "Code fixes from a review: propose a solution first, get the user's approval, then make the changes.",
    ],
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const result = await runReply(
          { label: params.label, path: params.path, line: params.line, side: params.side },
          params.text,
          ctx.cwd,
          signal,
        );
        if (result.code !== 0) {
          const detail = [result.stderr, `tuicr review add: exit code ${result.code}`]
            .filter(Boolean)
            .join("\n");
          return {
            content: [{ type: "text", text: detail }],
            details: { code: result.code },
            isError: true,
          };
        }
        const stdout = result.stdout.trim();
        const location: string[] = [];
        if (params.label) location.push(`[${params.label}]`);
        if (params.path) {
          let where = params.path;
          if (params.line !== undefined) where += `:${params.line}`;
          if (params.side) where += params.side === "new" ? " +" : " -";
          location.push(where);
        }
        return {
          content: [
            {
              type: "text",
              text: `Reply sent to review: ${location.join(" ")}` +
                (stdout ? `\n\n${stdout}` : ""),
            },
          ],
          details: { code: 0 },
        };
      } catch (e) {
        return errorResult(e);
      }
    },
  });
}

function errorResult(e: unknown): AgentToolResult {
  const text = e instanceof Error ? e.message : String(e);
  return { content: [{ type: "text", text }], details: {}, isError: true };
}