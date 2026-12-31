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

import {
  isToolCallEventType,
  type AgentToolResult,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { tuicrBypassReason } from "./bash-guard.ts";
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

  pi.on("tool_call", (event) => {
    if (isToolCallEventType("bash", event)) {
      const reason = tuicrBypassReason(event.input.command);
      if (reason) return { block: true, reason };
    }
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
      "Отвечай на комментарии ревью tuicr только через tuicr_reply: адрес копируй из первой строки блока дельты до « — » как есть, текст передавай параметром text. Не вызывай tuicr CLI и review.py через bash и не пиши текст во временный файл — прямые вызовы заблокированы расширением.",
      "Строки после первой в блоке дельты (hunk или «ошибка: …») — продолжение этого комментария, не новые комментарии.",
      "Строка «ошибка: …» в блоке дельты — явный сбой пересборки дифф-контекста, не тихий пропуск: скажи о ней пользователю.",
      "Адрес без метки принимается, только когда в каталоге ровно одно ревью.",
      "Оформление реплик: изложение должно быть внятным, тезисы на отдельных абзацах.",
      "Диалог по ревью уже отображается в чате pi: входящие комментарии приходят сообщениями наблюдателя, а результат tuicr_reply показывает твой ответ в ревью. Не добавляй к ответу пояснительную прозу и не пересказывай переписку по ревью отдельными сообщениями.",
      "Протокол правок по ревью: предложи решение, получи одобрение пользователя, вноси правки.",
    ],
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      try {
        const result = await runReply(params.address, params.text, ctx.cwd, signal);
        if (result.code !== 0) {
          const detail = [result.stderr, `tuicr review add: код ${result.code}`]
            .filter(Boolean)
            .join("\n");
          return {
            content: [{ type: "text", text: detail }],
            details: { code: result.code },
            isError: true,
          };
        }
        const stdout = result.stdout.trim();
        const text =
          `Отправлено в ревью ${params.address}\n\n${params.text}` +
          (stdout ? `\n\n${stdout}` : "");
        return { content: [{ type: "text", text }], details: { code: 0 } };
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