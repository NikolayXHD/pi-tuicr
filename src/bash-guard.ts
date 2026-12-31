/**
 * Шлюз bash-команд, обходящих инструменты расширения: прямые вызовы
 * `tuicr review add` и старый протокол скила (`review.py --reply/--notify`)
 * перехватываются на tool_call и заменяются указанием использовать
 * tuicr_reply. Модель с долгой историей сессии может по инерции повторять
 * старый паттерн из транскрипта, игнорируя guidelines.
 */

const TUICR_ADD_RE = /(^|[\s|;&`(])tuicr\s+review\s+add\b/;
const OLD_PROTOCOL_RE = /review\.py\s+--(reply|notify)\b/;

const BLOCK_REASON =
  "Ответ на комментарий ревью tuicr отправляет только инструмент tuicr_reply: " +
  "адрес — первая строка блока дельты до « — », текст — параметр text. " +
  "Не вызови tuicr CLI и review.py через bash и не пиши текст во временный файл: " +
  "прямые вызовы заблокированы расширением pi-tuicr.";

/** Причина блокировки для bash-команды; null — команда не обходит инструменты. */
export function tuicrBypassReason(command: string): string | null {
  if (TUICR_ADD_RE.test(command) || OLD_PROTOCOL_RE.test(command)) {
    return BLOCK_REASON;
  }
  return null;
}