import { activeSkyholdGm } from "./authority.js";
import { acceptsGmSocketResponse, acceptsPlayerSocketRequest } from "./socket-auth.js";
import { MODULE_ID } from "./constants.js";
import { makeId } from "./utils.js";
import { COMMAND_ERROR, commandError, commandFailure, commandResultFromPayload, commandSuccess, transportOutcomeError } from "./command-result.js";

export function createArrivalsSocketApi({
  executeArrivalOperation,
  getData,
  onArrivalsPublished = null,
  writeTimeoutMs = 8000
} = {}) {
  const pending = new Map();
  let publishedListener = typeof onArrivalsPublished === "function" ? onArrivalsPublished : null;
  const failure = (operationId, code, message, retryable = true) => commandError(commandFailure({
    operationId, code, message, retryable
  }));

  function setArrivalsPublishedListener(listener) {
    publishedListener = typeof listener === "function" ? listener : null;
  }

  function emitArrivalsPublished({ holdingId = "", groupIds = [] } = {}) {
    if (!game.user?.isGM || !game.socket) return false;
    const id = String(holdingId ?? "").trim();
    const ids = Array.isArray(groupIds) ? groupIds.map((value) => String(value ?? "").trim()).filter(Boolean).slice(0, 40) : [];
    if (!id || !ids.length) return false;
    game.socket.emit(`module.${MODULE_ID}`, {
      type: "arrivalsPublishedNotice",
      gmId: game.user.id,
      holdingId: id,
      groupIds: ids
    });
    return true;
  }

  function requestArrivalOperation(raw = {}) {
    const operation = { ...raw, operationId: raw.operationId || makeId("arrival", 20) };
    if (game.user?.isGM) return executeArrivalOperation(operation, { userId: game.user.id });
    if (!game.socket) return Promise.reject(failure(operation.operationId, COMMAND_ERROR.SOCKET_UNAVAILABLE, "Socket недоступен."));
    if (!activeSkyholdGm()) return Promise.reject(failure(operation.operationId, COMMAND_ERROR.AUTHORITY_OFFLINE, "Нет активного ГМа."));
    if (pending.has(operation.operationId)) return Promise.reject(failure(operation.operationId, COMMAND_ERROR.CONFLICT, "Действие уже ожидает ответа.", false));
    return new Promise((resolve, reject) => {
      const entry = { operationId: operation.operationId, resolve, reject, attempts: 0, timeout: null, authorities: new Set() };
      const stop = (error) => { pending.delete(operation.operationId); clearTimeout(entry.timeout); reject(error); };
      function emit() {
        const gm = activeSkyholdGm();
        const dispatched = entry.attempts > 0;
        if (!gm) {
          return stop(transportOutcomeError({
            operationId: operation.operationId,
            dispatched,
            reason: "offline",
            offlineMessage: "Нет активного ГМа.",
            unknownMessage: "Связь с ГМом потеряна после отправки: проверьте, учтён ли ваш голос, перед повтором."
          }));
        }
        entry.attempts += 1;
        entry.authorities.add(gm.id);
        entry.timeout = setTimeout(
          () => (entry.attempts < 2
            ? emit()
            : stop(transportOutcomeError({
              operationId: operation.operationId,
              dispatched: true,
              unknownMessage: "Ответ ГМа не получен: исход неизвестен. Проверьте, учтён ли ваш голос, перед повтором."
            }))),
          writeTimeoutMs
        );
        try {
          game.socket.emit(`module.${MODULE_ID}`, {
            type: "playerArrivalOperationRequest",
            requestId: operation.operationId,
            operationId: operation.operationId,
            expectedRevision: operation.expectedRevision,
            userId: game.user.id,
            targetGmId: gm.id,
            operation
          });
        } catch (error) {
          stop(transportOutcomeError({
            operationId: operation.operationId,
            dispatched,
            reason: "socket",
            socketMessage: error?.message || "Не удалось отправить запрос через socket.",
            unknownMessage: error?.message || "Связь потеряна при повторе: проверьте, учтён ли ваш голос, перед повтором."
          }));
        }
      }
      pending.set(operation.operationId, entry);
      emit();
    });
  }

  async function handleArrivalsPayload(payload, senderId) {
    if (payload.type === "arrivalsPublishedNotice") {
      const sender = game.users?.get?.(senderId);
      if (!sender?.isGM || (payload.gmId && payload.gmId !== senderId)) return true;
      if (typeof publishedListener === "function") {
        publishedListener({
          holdingId: String(payload.holdingId ?? ""),
          groupIds: Array.isArray(payload.groupIds) ? payload.groupIds.map(String) : [],
          gmId: senderId
        });
      }
      return true;
    }

    if (payload.type === "playerArrivalOperationResponse") {
      if (payload.userId !== game.user?.id) return true;
      const entry = pending.get(payload.requestId);
      if (!acceptsGmSocketResponse(payload, senderId, entry)) return true;
      clearTimeout(entry.timeout);
      pending.delete(payload.requestId);
      const command = commandResultFromPayload(payload, { operationId: payload.requestId });
      if (command.ok) entry.resolve(payload.result);
      else entry.reject(commandError(command));
      return true;
    }

    if (payload.type !== "playerArrivalOperationRequest") return false;
    if (!acceptsPlayerSocketRequest(payload, senderId)) return true;

    let command;
    let result;
    try {
      if (payload.requestId !== payload.operationId
        || payload.operation?.operationId !== payload.operationId
        || payload.expectedRevision !== payload.operation?.expectedRevision) {
        throw Object.assign(new Error("Метаданные операции прибывших не совпадают."), { code: COMMAND_ERROR.INVALID });
      }
      result = await executeArrivalOperation(payload.operation, { userId: senderId, remote: true });
      const revision = getData()?.meta?.revision;
      if (result?.ok) {
        command = commandSuccess({ operationId: payload.operationId, revision });
      } else {
        const code = result?.conflict ? COMMAND_ERROR.CONFLICT
          : result?.forbidden ? COMMAND_ERROR.FORBIDDEN
            : COMMAND_ERROR.INVALID;
        command = commandFailure({
          operationId: payload.operationId,
          code,
          message: result?.reason || "Действие со списком прибывших отклонено.",
          revision
        });
      }
    } catch (error) {
      let revision = error?.revision ?? null;
      if (revision === null) {
        try { revision = getData()?.meta?.revision ?? null; } catch { revision = null; }
      }
      command = commandFailure({
        operationId: payload.operationId,
        code: error.code ?? COMMAND_ERROR.EXECUTION_FAILED,
        message: error.playerMessage ?? error.userMessage ?? error.message,
        revision
      });
    }
    game.socket?.emit?.(`module.${MODULE_ID}`, {
      type: "playerArrivalOperationResponse",
      requestId: payload.requestId,
      operationId: payload.operationId,
      userId: payload.userId,
      gmId: game.user.id,
      ok: command.ok,
      command,
      result
    });
    return true;
  }

  return {
    requestArrivalOperation,
    handleArrivalsPayload,
    emitArrivalsPublished,
    setArrivalsPublishedListener
  };
}
