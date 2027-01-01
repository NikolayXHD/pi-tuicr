/**
 * pi-tuicr — расширение для работы с ревью tuicr из pi-сессии.
 *
 * Жизненный цикл: `session_start` — запустить наблюдение за открытыми ревью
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
      "Комментарии всех открытых ревью tuicr текущего каталога (у каждого ревью своя метка). Если открытых ревью нет — комментарии самого свежего ревью.",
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
      "Отправить ответ на комментарий ревью tuicr. Адрес — часть первой строки блока комментария: до « — » в сообщении «tuicr: новые комментарии ревью» или до « [» в выводе tuicr_list. Метка ревью, путь, номер строки и знак + или - — всё входит в адрес.",
    parameters: Type.Object({
      address: Type.String({
        description:
          "Адрес комментария из сообщения «tuicr: новые комментарии ревью» или вывода tuicr_list, например: '[метка] src/a.py:12 +', '[метка] src/a.py:30 -', '[метка] src/a.py', '[метка] review'",
      }),
      text: Type.String({ description: "Текст ответа" }),
    }),
    promptGuidelines: [
      "Комментарии ревью tuicr приходят в чат сообщениями «tuicr: новые комментарии ревью». В каждом блоке первая строка имеет вид «<адрес> — <текст комментария>» (для строчного комментария адрес включает метку ревью, путь, номер строки и знак + или -); строки под ней — контекст кода, не отдельные комментарии.",
      "Отвечай через tuicr_reply: адрес — первая строка блока без текста комментария (до « — » в сообщении или до « [» в tuicr_list), метку, путь, номер строки и знак не меняй; текст ответа — в text.",
      "Адрес без метки принимается, только когда в каталоге ровно одно ревью.",
      "Твой ответ уже виден в чате сообщением «tuicr: ответ в ревью»: не добавляй пояснительной прозы и не пересказывай переписку по ревью.",
      "Строка «ошибка: …» означает, что контекст кода получить не удалось: расскажи пользователю.",
      "Текст ответа пиши внятно: каждый тезис — в отдельном абзаце.",
      "Правки кода по итогам ревью: сначала предложи решение, получи одобрение пользователя, потом вноси правки.",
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
        announceReply(pi, params.address, params.text);
        const stdout = result.stdout.trim();
        return {
          content: [
            {
              type: "text",
              text: `Ответ отправлен в ревью: ${params.address}` +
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

/**
 * Ответ показывается в чате отдельным сообщением: свёрнутые строки
 * инструментов pi-tidy прячет, сообщения — рисует фреймом. Ход не
 * запускается: сообщение добавляется после конца текущего хода.
 */
function announceReply(
  pi: ExtensionAPI,
  address: string,
  text: string,
): void {
  try {
    pi.sendMessage({
      customType: "tuicr-reply",
      content: `tuicr: ответ в ревью\n\n${address}\n\n${text}`,
      display: true,
    });
  } catch (e) {
    console.error(
      `[pi-tuicr] ответ не показан в чате: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

function errorResult(e: unknown): AgentToolResult {
  const text = e instanceof Error ? e.message : String(e);
  return { content: [{ type: "text", text }], details: {}, isError: true };
}