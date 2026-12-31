/**
 * pi-tuicr — расширение для работы с ревью tuicr из pi-сессии.
 *
 * Жизненный цикл: `session_start` — запустить наблюдение за живыми ревью
 * каталога, `session_shutdown` — остановить. Доставка дельт новых
 * комментариев: сессия простаивает — сообщение сразу запускает ответ
 * агента; агент занят — сообщение вплетается в текущую работу (steer).
 *
 * Интерфейс: `tuicr_list` — список комментариев, `tuicr_reply` — ответ
 * на комментарий ревью. Протокол поведения агента — в promptGuidelines
 * инструментов.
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
      "Все комментарии живых ревью tuicr текущего каталога, каждое со своей меткой ревью. Если живых ревью нет — список самого свежего ревью.",
    parameters: Type.Object({}),
    promptGuidelines: [
      "Используй tuicr_list, чтобы увидеть все комментарии живых ревью tuicr текущего каталога.",
    ],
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
      "Отправить ответ на комментарий ревью tuicr. Адрес — первая строка блока дельты до « — »: метка, путь, номер строки и знак ± — всё часть адреса.",
    parameters: Type.Object({
      address: Type.String({
        description:
          "Адрес комментария из блока дельты: '[метка] src/a.py:12 +', '[метка] src/a.py:30 -', '[метка] src/a.py', '[метка] review'",
      }),
      text: Type.String({ description: "Текст ответа" }),
    }),
    promptGuidelines: [
      "Отвечай на комментарии ревью tuicr только через tuicr_reply; адрес копируй из первой строки блока дельты до « — » как есть.",
      "Строки после первой в блоке дельты (hunk или «ошибка: …») — продолжение этого комментария, не новые комментарии.",
      "Строка «ошибка: …» в блоке дельты — явный сбой пересборки дифф-контекста, не тихий пропуск: скажи о ней пользователю.",
      "Адрес без метки принимается, только когда в каталоге ровно одно ревью.",
      "Оформление реплик: изложение должно быть внятным, тезисы на отдельных абзацах.",
      "Диалог по ревью не должен выплёскиваться в чат pi ни в каком виде: всё, что касается ответа на комментарий ревью, пишется в ответный комментарий и больше никуда.",
      "Протокол правок по ревью: предложи решение, получи одобрение пользователя, вноси правки.",
    ],
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const result = await runReply(params.address, params.text, ctx.cwd, signal);
        const parts = [result.stdout.trim(), result.stderr].filter(Boolean);
        const text =
          parts.length > 0 ? parts.join("\n") : `tuicr review add: код ${result.code}`;
        return {
          content: [{ type: "text", text }],
          details: { code: result.code },
          isError: result.code !== 0,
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