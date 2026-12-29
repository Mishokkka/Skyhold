import { activeSkyholdGm } from "./authority.js";
import { acceptsGmSocketResponse, acceptsPlayerSocketRequest } from "./socket-auth.js";
import { MODULE_ID } from "./constants.js";
import { makeId } from "./utils.js";
import { COMMAND_ERROR, commandError, commandFailure, commandResultFromPayload, commandSuccess, transportOutcomeError } from "./command-result.js";

export function createShipSocketApi({ executeShipOperation, getData, getShipRevision = () => getData()?.meta?.revision, writeTimeoutMs = 8000 }) {
  const pending = new Map();
  function failure(operationId, code, message) {
    return commandError(commandFailure({ operationId, code, message, retryable: true }));
  }
  function requestShipOperation(raw) {
    const operation = { ...raw, operationId: raw.operationId || makeId("ship-op", 20) };
    if (game.user?.isGM) return executeShipOperation(operation, { userId: game.user.id });
    if (!game.socket) return Promise.reject(failure(operation.operationId, COMMAND_ERROR.SOCKET_UNAVAILABLE, "Socket недоступен."));
    if (!activeSkyholdGm()) return Promise.reject(failure(operation.operationId, COMMAND_ERROR.AUTHORITY_OFFLINE, "Нет активного ГМ."));
    if (pending.has(operation.operationId)) return Promise.reject(failure(operation.operationId, COMMAND_ERROR.CONFLICT, "Операция уже ожидает ответа."));
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, attempts: 0, timeout: null, authorities: new Set() };
      const unknown = () => transportOutcomeError({
        operationId: operation.operationId,
        dispatched: true,
        unknownMessage: "Исход операции корабля неизвестен. Проверьте состояние корабля и казну перед повтором."
      });
      function stop(error) { pending.delete(operation.operationId); clearTimeout(entry.timeout); reject(error); }
      function emit() {
        const gm = activeSkyholdGm();
        const dispatched = entry.attempts > 0;
        if (!gm) return stop(dispatched ? unknown() : transportOutcomeError({
          operationId: operation.operationId, dispatched: false, reason: "offline", offlineMessage: "Нет активного ГМ."
        }));
        entry.attempts++;
        entry.authorities.add(gm.id);
        entry.timeout = setTimeout(() => {
          if (entry.attempts < 2) emit();
          else stop(unknown());
        }, writeTimeoutMs);
        try {
          game.socket.emit(`module.${MODULE_ID}`, {
            type: "playerShipOperationRequest", requestId: operation.operationId,
            operationId: operation.operationId, expectedRevision: operation.expectedRevision,
            userId: game.user.id, targetGmId: gm.id, operation
          });
        } catch (error) {
          stop(dispatched ? unknown() : transportOutcomeError({
            operationId: operation.operationId, dispatched: false, reason: "socket", socketMessage: error?.message || "Socket недоступен."
          }));
        }
      }
      pending.set(operation.operationId, entry);
      emit();
    });
  }
  async function handleShipPayload(payload, senderId) {
    if (payload.type === "playerShipOperationResponse") {
      if (payload.userId !== game.user?.id) return true;
      const entry = pending.get(payload.requestId);
      if (!acceptsGmSocketResponse(payload, senderId, entry)) return true;
      clearTimeout(entry.timeout);
      pending.delete(payload.requestId);
      const command = commandResultFromPayload(payload, { operationId: payload.requestId });
      if (command.revision != null) {
        for (const delay of [30, 60, 120, 240, 480]) {
          try {
            const current = getShipRevision();
            if (Number.isFinite(current) && current >= command.revision) break;
          } catch (_error) { /* Broadcast partitions may still be landing. */ }
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
      if (command.ok) entry.resolve(payload.result);
      else entry.reject(commandError(command));
      return true;
    }
    if (payload.type !== "playerShipOperationRequest") return false;
    if (!acceptsPlayerSocketRequest(payload, senderId)) return true;
    let command;
    let result;
    try {
      if (payload.requestId !== payload.operationId || payload.operation?.operationId !== payload.operationId || payload.expectedRevision !== payload.operation?.expectedRevision) {
        throw Object.assign(new Error("Метаданные операции корабля не совпадают."), { code: COMMAND_ERROR.INVALID });
      }
      result = await executeShipOperation(payload.operation, { userId: senderId, remote: true });
      command = commandSuccess({ operationId: payload.operationId, revision: getData()?.meta?.revision });
    } catch (error) {
      let revision = error?.revision ?? null;
      if (revision === null) {
        try { revision = getData()?.meta?.revision ?? null; } catch { revision = null; }
      }
      command = commandFailure({ operationId: payload.operationId, code: error.code ?? COMMAND_ERROR.EXECUTION_FAILED, message: error.playerMessage ?? error.userMessage ?? error.message, revision });
    }
    game.socket?.emit?.(`module.${MODULE_ID}`, {
      type: "playerShipOperationResponse", requestId: payload.requestId, operationId: payload.operationId,
      userId: payload.userId, gmId: game.user.id, ok: command.ok, command, result
    });
    return true;
  }
  return { requestShipOperation, handleShipPayload };
}
