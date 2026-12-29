import { CREW_ALREADY_ROLLED } from "../../engines/economy/construction-stages.js";
import { COMMAND_ERROR } from "../../data/command-result.js";
import { makeId } from "../../utils/id.js";

const previewActions = new Set([
  "demolition.demolish", "construction.cancel", "production.cancelCraftBatch",
  "production.cancelAllCraftBatches", "gm-template-modify.delete", "gm-building-modify.patch", "instance-edit.patch"
]);
const unknownMessage = "Результат действия неизвестен. Проверьте текущее состояние перед повторной отправкой.";
const conflictMessage = "Данные изменились. Проверьте обновлённые сведения и введённые поля.";
const PUBLIC_CONFLICT_MESSAGES = new Set([
  CREW_ALREADY_ROLLED,
  "Пока не выполнены требования чертежа.",
  "Бригада сейчас не может начать работы.",
  "Этот проект нельзя отменить.",
  "Сначала решите, что делать со стадом.",
  "Сейчас нельзя начать ремонт.",
  "Этот вид скота не даёт мяса, шкур или жира при забое. Продайте или выпустите животных вместо забоя."
]);

function failureMessage(error, user, command) {
  if (!user?.isGM && error.code === COMMAND_ERROR.FORBIDDEN && command.type === "demolition" && command.action === "demolish") {
    return "Нельзя снести это здание — уточните у ГМа.";
  }
  if ((error.code === COMMAND_ERROR.CONFLICT || error.code === COMMAND_ERROR.INVALID) && PUBLIC_CONFLICT_MESSAGES.has(error.message)) return error.message;
  if (error.code === COMMAND_ERROR.CONFLICT) return (user?.isGM && error.message) || conflictMessage;
  if (error.code === COMMAND_ERROR.FORBIDDEN) return "Действие недоступно. Обновите окно или обратитесь к ГМу.";
  if (user?.isGM && error.code === COMMAND_ERROR.INVALID && error.message) return error.message;
  return "Не удалось выполнить действие. Проверьте введённые данные.";
}

function committedMessage(command, result) {
  if (command.type === "construction" && command.action === "roll" && Array.isArray(result?.rolls)) {
    const rolls = result.rolls.join(", ");
    const progress = `${result.oldProgress} → ${result.nextProgress}/${result.target}`;
    const tail = [
      result.completed ? "Завершено." : "",
      result.missingText ? `Не хватило материалов: ${result.missingText}.` : "",
      result.rerollNote || ""
    ].filter(Boolean).join(" ");
    return `Бросок строительства (${result.dicePool}к6): [${rolls}], прогресс ${progress}.${tail ? ` ${tail}` : ""}`;
  }
  return "Изменения сохранены.";
}

export function createBuildingCommandClient({ dispatch, refresh, confirm, notify = () => {}, user, newId = () => makeId("building-action") }) {
  let busy = false;
  let replay;

  async function send(command) {
    const result = await dispatch(structuredClone(command));
    if (!result?.ok) throw Object.assign(new Error(result?.message), { code: result?.code });
    return result;
  }

  async function execute(intent, request, stage, button) {
    busy = true;
    if (button) button.disabled = true;
    try {
      while (true) {
        let result;
        try {
          result = await send(request);
        } catch (error) {
          if (error.code === COMMAND_ERROR.OUTCOME_UNKNOWN) {
            replay = { intent, request, stage };
            notify({ tone: "warning", message: unknownMessage, canRetry: true });
            return null;
          }
          if (error.code === COMMAND_ERROR.CONFLICT) {
            notify({ tone: "warning", message: failureMessage(error, user?.(), intent.command) });
            await refresh();
            intent.onConflict?.();
            return null;
          }
          notify({ tone: "error", message: failureMessage(error, user?.(), intent.command) });
          return null;
        }
        if (stage === "preview" || result.requiresConfirmation) {
          if (!result.preview || typeof result.token !== "string" || !result.token) {
            notify({ tone: "error", message: "Не удалось подготовить предпросмотр." });
            return null;
          }
          if (result.requiresConfirmation && !await confirm(result.preview, intent.command)) return null;
          request = { ...intent.command, confirmed: true, token: result.token };
          stage = "commit";
          continue;
        }
        intent.onCommitted?.(result);
        notify({ tone: "info", message: committedMessage(intent.command, result) });
        await refresh();
        return result;
      }
    } finally {
      busy = false;
      if (button) button.disabled = false;
    }
  }

  return {
    get busy() { return busy; },
    get canRetry() { return Boolean(replay); },
    run(command, { button, onCommitted, onConflict } = {}) {
      if (busy || replay) return Promise.resolve(null);
      const { type, action } = command;
      const operationId = newId();
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) throw new TypeError("Invalid building command id");
      const preview = previewActions.has(`${type}.${action}`);
      const intent = { command: { ...structuredClone(command), operationId }, preview, onCommitted, onConflict };
      return execute(intent, preview ? { ...intent.command, preview: true } : intent.command, preview ? "preview" : "commit", button);
    },
    retry({ button } = {}) {
      if (busy || !replay) return Promise.resolve(null);
      const { intent, request, stage } = replay;
      replay = null;
      return execute(intent, request, stage, button);
    }
  };
}
