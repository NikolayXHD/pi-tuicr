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
      "Send a reply to a tuicr review comment. The address is part of the first line of the comment block: up to « — » in the \"tuicr: new review comments\" message or up to \" \" in the tuicr_list output. Review label, path, line number and + or - sign — all part of the address.",
    parameters: Type.Object({
      address: Type.String({
        description:
          "Comment address from the \"tuicr: new review comments\" message or the tuicr_list output, e.g.: '[label] src/a.py:12 +', '[label] src/a.py:30 -', '[label] src/a.py', '[label] review'",
      }),
      text: Type.String({ description: "Reply text" }),
    }),
    promptGuidelines: [
      "tuicr review comments arrive in the chat as \"tuicr: new review comments\" messages. In each block the first line has the form «<address> — <comment text>» (for a line comment the address includes the review label, path, line number and + or - sign); the lines below it are code context, not separate comments.",
      "Reply via tuicr_reply: the address is the first line of the block without the comment text (up to « — » in the message or up to \" \" in tuicr_list), do not change the label, path, line number and sign; the reply text goes in text.",
      "An address without a label is accepted only when there is exactly one review in the directory.",
      "Do not duplicate the reply in the chat: explanatory prose and retelling of the review correspondence are not needed.",
      "An \"error: …\" line means the code context could not be obtained: tell the user about it.",
      "Write the reply text clearly: each thesis in its own paragraph.",
      "Code fixes from a review: propose a solution first, get the user's approval, then make the changes.",
    ],
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const result = await runReply(params.address, params.text, ctx.cwd, signal);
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
        return {
          content: [
            {
              type: "text",
              text: `Reply sent to review: ${params.address}` +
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