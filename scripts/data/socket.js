import { isActorStorageTransfer, MODULE_ID } from "./constants.js";
import { activeSkyholdGm } from "./authority.js";
import { COMMAND_ERROR, commandError, commandFailure, commandResultFromPayload, commandSuccess, transportOutcomeError } from "./command-result.js";
import { prepareSkyholdCommit } from "./commit-preparation.js";
import { applyPlayerPatch, buildPlayerPatch, validatePlayerPatch } from "./player-write-guard.js";
import { makeId, toNumber } from "./utils.js";
import { createShipSocketApi } from "./ship-socket.js";
import { createPoliticsSocketApi } from "./politics-socket.js";
import { createArrivalsSocketApi } from "./arrivals-socket.js";
import { createWorkforceSocketApi } from "./workforce-socket.js";
import { acceptsGmSocketResponse, acceptsPlayerSocketRequest, acceptsStorageSocketRequest } from "./socket-auth.js";
import { appendHoldingOperation, findHoldingOperation } from "./operations.js";

const PENDING_PLAYER_WRITES = new Map();
const PENDING_STORAGE_OPERATIONS = new Map();
const PENDING_MARKET_OPERATIONS = new Map();
const PENDING_CONSTRUCTION_OPERATIONS = new Map();
const GM_WRITE_TIMEOUT_MS = 8_000;
const COMPLETED_PLAYER_OPERATION_LIMIT = 256;

const EXPECTED_DOMAIN_REJECTION_CODES = new Set([
  COMMAND_ERROR.FORBIDDEN,
  COMMAND_ERROR.CONFLICT,
  COMMAND_ERROR.INVALID
]);

function resultForError(error, { operationId = "", revision = null } = {}) {
  return commandFailure({
    operationId,
    code: error?.code ?? COMMAND_ERROR.EXECUTION_FAILED,
    message: error?.playerMessage ?? error?.userMessage ?? error?.message ?? String(error),
    retryable: Boolean(error?.retryable),
    revision
  });
}

function logUnexpectedSocketFailure(label, error, command) {
  if (!error?.unexpected && EXPECTED_DOMAIN_REJECTION_CODES.has(command?.code)) return;
  console.error(label, error);
}

/**
 * Build player command transport and authenticated GM handlers around the injected store.
 * Player mutations travel as patches or operations; the GM validates and persists them.
 * @param {object} [options={}] Store callbacks, operation executors and response timeout.
 * @returns {object} Request methods and a socket payload handler.
 */
export function createSkyholdSocketApi({
  assertStorageWritable = () => {},
  getData,
  getShipRevision,
  enqueueWrite,
  persistData,
  notifyChanged,
  executeStorageOperation,
  executeMarketOperation,
  executeConstructionOperation,
  executeShipOperation,
  executePoliticsOperation,
  executeArrivalOperation,
  workforceStore,
  writeTimeoutMs = GM_WRITE_TIMEOUT_MS
} = {}) {
  const completedPlayerOperations = new Map();
  const safeCurrentRevision = () => {
    try {
      return Math.max(0, toNumber(getData()?.meta?.revision, 0));
    } catch {
      return 0;
    }
  };
  const ships = createShipSocketApi({ executeShipOperation, getData, getShipRevision, writeTimeoutMs });
  const politics = createPoliticsSocketApi({ executePoliticsOperation, getData, writeTimeoutMs });
  const arrivals = createArrivalsSocketApi({ executeArrivalOperation, getData, writeTimeoutMs });
  const workforce = createWorkforceSocketApi({ store: workforceStore, writeTimeoutMs });

  /**
   * Emit one pending request, rejecting its caller and releasing its ID on transport failure.
   * @returns {boolean} Whether emit completed without a synchronous error, not a GM acknowledgement.
   */
  function emitRequest(pendingRequests, requestId, payload, onEmitError = null) {
    try {
      game.socket.emit(`module.${MODULE_ID}`, payload);
      return true;
    } catch (error) {
      const pending = pendingRequests.get(requestId);
      pendingRequests.delete(requestId);
      clearTimeout(pending?.timeout);
      const rejection = typeof onEmitError === "function"
        ? onEmitError(error)
        : (onEmitError ?? commandError(commandFailure({ operationId: pending?.operationId ?? requestId,
          code: COMMAND_ERROR.SOCKET_UNAVAILABLE, message: error?.message, retryable: true })));
      pending?.reject(rejection);
      return false;
    }
  }

  /** Wait for one player operation, retaining its ID and accepting either tried authority. */
  function requestPlayerOperation(operation, { requests, payload, offlineError, timeoutError, unknownError = timeoutError,
    pinAuthority = false, requestId = operation.operationId, maxAttempts = 2 }) {
    const { operationId } = operation;
    if (requests.has(requestId) || [...requests.values()].some((entry) => entry.operationId === operationId)) {
      return Promise.reject(commandError(commandFailure({ operationId, code: COMMAND_ERROR.CONFLICT,
        message: "Операция уже ожидает ответа." })));
    }
    return new Promise((resolve, reject) => {
      const pending = { operationId, resolve, reject, timeout: null, attempts: 0, authorities: new Set() };
      const rejectPending = (error) => {
        requests.delete(requestId);
        clearTimeout(pending.timeout);
        reject(error);
      };
      const emitAttempt = () => {
        const targetGm = activeSkyholdGm();
        const dispatched = pending.attempts > 0;
        if (!targetGm) return rejectPending(dispatched ? unknownError() : offlineError());
        pending.attempts += 1;
        pending.authorities.add(targetGm.id);
        if (!emitRequest(requests, requestId, {
          ...payload, requestId, userId: game.user?.id ?? null, targetGmId: targetGm.id, operation
        }, dispatched ? () => unknownError() : null)) return;
        pending.timeout = setTimeout(() => {
          if (pending.attempts >= maxAttempts) return rejectPending(timeoutError());
          if (!pinAuthority || activeSkyholdGm()?.id === targetGm.id) return emitAttempt();
          // The first GM may still be applying or compensating the Actor edit.
          // Keep listening for that result without starting a second transfer.
          pending.timeout = setTimeout(() => rejectPending(unknownError()), writeTimeoutMs);
        }, writeTimeoutMs);
      };
      requests.set(requestId, pending);
      emitAttempt();
    });
  }

  function rememberPlayerOperation(key, result) {
    if (!key || !result?.ok) return;
    completedPlayerOperations.delete(key);
    completedPlayerOperations.set(key, result);
    while (completedPlayerOperations.size > COMPLETED_PLAYER_OPERATION_LIMIT) {
      completedPlayerOperations.delete(completedPlayerOperations.keys().next().value);
    }
  }

  /**
   * Diff a proposed player root and ask the authority GM to validate the resulting patch.
   * A no-op resolves locally; retries retain the operation ID and never write player settings.
   * @param {object} data Proposed root from the player's transaction.
   * @param {object} base Snapshot from before the transaction updater ran.
   * @returns {Promise<object>} Current or acknowledged data; rejects on transport or GM failure.
   */
  function requestGmDataPatch(data, base = getData()) {
    const patch = buildPlayerPatch(base, data);
    if (!patch.changes.length) return Promise.resolve(getData());
    if (!game.socket) {
      globalThis.ui?.notifications?.warn?.("Не удалось отправить изменение: socket Foundry недоступен.");
      return Promise.reject(commandError(commandFailure({
        code: COMMAND_ERROR.SOCKET_UNAVAILABLE,
        message: "FBL Skyhold | Socket is not available for player write request.",
        retryable: true
      })));
    }

    const targetGm = activeSkyholdGm();
    if (!targetGm) {
      globalThis.ui?.notifications?.warn?.("Изменения игроков сохраняет активный ГМ. Сейчас в мире нет активного ГМа.");
      return Promise.reject(commandError(commandFailure({
        code: COMMAND_ERROR.AUTHORITY_OFFLINE,
        message: "FBL Skyhold | No active GM is available for player write request.",
        retryable: true
      })));
    }

    const operationId = makeId("data-op", 20);
    const requestId = operationId;
    return new Promise((resolve, reject) => {
      const pending = { operationId, resolve, reject, timeout: null, attempts: 0, authorities: new Set(), proposed: data };
      const unknown = () => transportOutcomeError({
        operationId,
        dispatched: true,
        unknownMessage: "Исход сохранения изменений неизвестен. Проверьте данные поселения перед повтором."
      });
      /** Send the same patch ID to the current authority and arm its bounded retry timeout. */
      const emitAttempt = () => {
        const authorityGm = activeSkyholdGm();
        const dispatched = pending.attempts > 0;
        if (!authorityGm) {
          PENDING_PLAYER_WRITES.delete(requestId);
          reject(dispatched ? unknown() : transportOutcomeError({
            operationId,
            dispatched: false,
            reason: "offline",
            offlineMessage: "FBL Skyhold | No active GM is available for player write request."
          }));
          return;
        }
        pending.attempts += 1;
        pending.authorities.add(authorityGm.id);
        if (!emitRequest(PENDING_PLAYER_WRITES, requestId, {
          type: "playerDataPatchRequest",
          requestId,
          operationId,
          expectedRevision: patch.baseRevision,
          userId: game.user?.id ?? null,
          targetGmId: authorityGm.id,
          patch
        }, dispatched ? () => unknown() : null)) return;
        /** Retry once after a missed acknowledgement, then reject as OUTCOME_UNKNOWN and release the pending ID. */
        pending.timeout = setTimeout(() => {
          if (pending.attempts < 2) {
            emitAttempt();
            return;
          }
          PENDING_PLAYER_WRITES.delete(requestId);
          reject(unknown());
        }, writeTimeoutMs);
      };

      PENDING_PLAYER_WRITES.set(requestId, pending);
      emitAttempt();
    });
  }

  /**
   * Run the entire storage command on the authority GM, including any Actor mutation.
   * Duplicate pending IDs reject without replacing the first caller; retries reuse that ID.
   * @param {object} [rawOperation={}] Storage command, optionally carrying an operationId.
   * @returns {Promise<object>} Executor result or matching GM acknowledgement.
   */
  function requestStorageOperation(rawOperation = {}) {
    const operation = {
      ...rawOperation,
      operationId: String(rawOperation?.operationId ?? "").trim() || makeId("storage-op", 20)
    };
    const authority = activeSkyholdGm();
    if (game.user?.isGM && (!authority || authority.id === game.user.id)) {
      if (typeof executeStorageOperation !== "function") {
        return Promise.reject(new Error("FBL Skyhold | Storage operation executor is not configured."));
      }
      return executeStorageOperation(operation, { userId: game.user?.id ?? null });
    }
    if (!game.socket) {
      globalThis.ui?.notifications?.warn?.("Не удалось отправить операцию: socket Foundry недоступен.");
      return Promise.reject(transportOutcomeError({
        operationId: operation.operationId,
        dispatched: false,
        reason: "socket",
        socketMessage: "FBL Skyhold | Socket is not available for storage operation."
      }));
    }
    if (!authority) {
      globalThis.ui?.notifications?.warn?.("Операции с хранилищем выполняет активный ГМ. Сейчас в мире нет активного ГМа.");
      return Promise.reject(transportOutcomeError({
        operationId: operation.operationId,
        dispatched: false,
        reason: "offline",
        offlineMessage: "FBL Skyhold | No active GM is available for storage operation."
      }));
    }

    const actorTransfer = isActorStorageTransfer(operation.type);
    const unknown = () => transportOutcomeError({
      operationId: operation.operationId,
      dispatched: true,
      retryable: !actorTransfer,
      unknownMessage: actorTransfer
        ? "Нет подтверждения обмена. Сверьте склад и инвентарь персонажа перед повтором."
        : "Исход операции со складом неизвестен. Проверьте склад перед повтором с тем же идентификатором."
    });
    return requestPlayerOperation(operation, {
      requests: PENDING_STORAGE_OPERATIONS,
      payload: { type: "playerStorageOperationRequest" },
      pinAuthority: actorTransfer,
      offlineError: () => transportOutcomeError({
        operationId: operation.operationId,
        dispatched: false,
        reason: "offline",
        offlineMessage: "FBL Skyhold | No active GM is available for storage operation."
      }),
      timeoutError: unknown,
      unknownError: unknown
    });
  }

  /**
   * Submit a market command with its revision/source token, using the local executor for a GM.
   * A player keeps one pending caller per operation ID and receives protocol errors on failure.
   * @param {object} [rawOperation={}] Market command and its concurrency metadata.
   * @returns {Promise<object>} Executor result or matching authority acknowledgement.
   */
  function requestMarketOperation(rawOperation = {}) {
    const operation = {
      ...rawOperation,
      operationId: String(rawOperation?.operationId ?? "").trim() || makeId("market-op", 20)
    };
    if (game.user?.isGM) {
      if (typeof executeMarketOperation !== "function") {
        return Promise.reject(commandError(commandFailure({
          operationId: operation.operationId,
          code: COMMAND_ERROR.EXECUTION_FAILED,
          message: "FBL Skyhold | Market operation executor is not configured."
        })));
      }
      return executeMarketOperation(operation, { userId: game.user?.id ?? null });
    }
    if (!game.socket) {
      globalThis.ui?.notifications?.warn?.("Не удалось отправить рыночную операцию: socket Foundry недоступен.");
      return Promise.reject(commandError(commandFailure({
        operationId: operation.operationId,
        code: COMMAND_ERROR.SOCKET_UNAVAILABLE,
        message: "FBL Skyhold | Socket is not available for market operation.",
        retryable: true
      })));
    }
    if (!activeSkyholdGm()) {
      globalThis.ui?.notifications?.warn?.("Рыночные операции подтверждает активный ГМ. Сейчас в мире нет активного ГМа.");
      return Promise.reject(commandError(commandFailure({
        operationId: operation.operationId,
        code: COMMAND_ERROR.AUTHORITY_OFFLINE,
        message: "FBL Skyhold | No active GM is available for market operation.",
        retryable: true
      })));
    }

    const unknown = () => transportOutcomeError({
      operationId: operation.operationId,
      dispatched: true,
      unknownMessage: "Исход рыночной операции неизвестен. Проверьте казну и заказы перед повтором с тем же идентификатором."
    });
    return requestPlayerOperation(operation, {
      requests: PENDING_MARKET_OPERATIONS,
      payload: { type: "playerMarketOperationRequest", operationId: operation.operationId,
        expectedRevision: operation.expectedRevision, sourceToken: operation.sourceToken },
      offlineError: () => transportOutcomeError({
        operationId: operation.operationId,
        dispatched: false,
        reason: "offline",
        offlineMessage: "FBL Skyhold | No active GM is available for market operation."
      }),
      timeoutError: unknown,
      unknownError: unknown
    });
  }

  /**
   * Route construction rolls through the GM executor without replacing an existing pending ID.
   * Player retries preserve the operation and expected revision so the executor can detect replay.
   * @param {object} [rawOperation={}] Construction command and its expected revision.
   * @returns {Promise<object>} Executor result or matching GM acknowledgement.
   */
  function requestConstructionOperation(rawOperation = {}) {
    const operationId = String(rawOperation?.operationId ?? "").trim() || makeId("building-op", 20);
    const operation = { ...rawOperation, operationId };
    return dispatchBuilding(operation).catch((error) => {
      if (operation.preview || error?.code !== COMMAND_ERROR.TIMEOUT) throw error;
      throw commandError(commandFailure({ operationId, code: COMMAND_ERROR.OUTCOME_UNKNOWN,
        message: "Нет подтверждения записи. Проверьте состояние здания или чертежа перед повтором." }));
    });
  }

  async function dispatchBuilding(operation) {
    if (game.user?.isGM && activeSkyholdGm()?.id === game.user.id) {
      if (typeof executeConstructionOperation !== "function") {
        return Promise.reject(commandError(commandFailure({
          operationId: operation.operationId,
          code: COMMAND_ERROR.EXECUTION_FAILED,
          message: "FBL Skyhold | Construction operation executor is not configured."
        })));
      }
      return executeConstructionOperation(operation, { userId: game.user?.id ?? null });
    }
    if (!game.socket) {
      globalThis.ui?.notifications?.warn?.("Не удалось отправить действие со зданием: socket Foundry недоступен.");
      return Promise.reject(commandError(commandFailure({
        operationId: operation.operationId,
        code: COMMAND_ERROR.SOCKET_UNAVAILABLE,
        message: "FBL Skyhold | Socket is not available for construction operation.",
        retryable: true
      })));
    }
    if (!activeSkyholdGm()) {
      globalThis.ui?.notifications?.warn?.("Действия со зданиями подтверждает активный ГМ. Сейчас в мире нет активного ГМа.");
      return Promise.reject(commandError(commandFailure({
        operationId: operation.operationId,
        code: COMMAND_ERROR.AUTHORITY_OFFLINE,
        message: "FBL Skyhold | No active GM is available for construction operation.",
        retryable: true
      })));
    }

    return requestPlayerOperation(operation, {
      requests: PENDING_CONSTRUCTION_OPERATIONS, requestId: makeId("building-request", 20), maxAttempts: 1,
      payload: { type: "playerConstructionOperationRequest", operationId: operation.operationId,
        expectedRevision: operation.expectedRevision },
      offlineError: () => commandError(commandFailure({ operationId: operation.operationId, code: COMMAND_ERROR.AUTHORITY_OFFLINE,
        message: "FBL Skyhold | No active GM is available for construction operation retry.", retryable: true })),
      timeoutError: () => commandError(commandFailure({ operationId: operation.operationId, code: COMMAND_ERROR.TIMEOUT,
        message: "FBL Skyhold | GM construction operation timed out.", retryable: true }))
    });
  }

  async function handleSkyholdSocketPayload(payload, senderId) {
    if (!payload || typeof payload !== "object") return false;
    if (await ships.handleShipPayload(payload, senderId)) return true;
    if (await politics.handlePoliticsPayload(payload, senderId)) return true;
    if (await arrivals.handleArrivalsPayload(payload, senderId)) return true;
    if (await workforce.handleWorkforcePayload(payload, senderId)) return true;
    if (["playerStorageOperationRequest", "playerConstructionOperationRequest"].includes(payload.type)
      && !acceptsStorageSocketRequest(payload, senderId)) return true;
    if (["playerMarketOperationRequest", "playerDataPatchRequest"].includes(payload.type)
      && !acceptsPlayerSocketRequest(payload, senderId)) return true;

    if (payload.type === "playerMarketOperationResponse") {
      if (payload.userId && payload.userId !== game.user?.id) return true;
      const pending = PENDING_MARKET_OPERATIONS.get(payload.requestId);
      if (!acceptsGmSocketResponse(payload, senderId, pending)) return true;
      clearTimeout(pending.timeout);
      PENDING_MARKET_OPERATIONS.delete(payload.requestId);
      const command = commandResultFromPayload(payload, {
        operationId: payload.requestId,
        message: "FBL Skyhold | GM market operation failed."
      });
      if (command.ok) pending.resolve(payload.result ?? { ok: true, operationId: command.operationId });
      else pending.reject(commandError(command, "FBL Skyhold | GM market operation failed."));
      return true;
    }

    if (payload.type === "playerStorageOperationResponse") {
      if (payload.userId && payload.userId !== game.user?.id) return true;
      const pending = PENDING_STORAGE_OPERATIONS.get(payload.requestId);
      if (!acceptsGmSocketResponse(payload, senderId, pending)) return true;
      clearTimeout(pending.timeout);
      PENDING_STORAGE_OPERATIONS.delete(payload.requestId);
      const command = commandResultFromPayload(payload, {
        operationId: payload.requestId,
        message: "FBL Skyhold | GM storage operation failed."
      });
      if (command.ok) pending.resolve(payload.result ?? { ok: true, operationId: command.operationId });
      else pending.reject(commandError(command, "FBL Skyhold | GM storage operation failed."));
      return true;
    }

    if (payload.type === "playerConstructionOperationResponse") {
      if (payload.userId && payload.userId !== game.user?.id) return true;
      const requestId = payload.requestId;
      const pending = PENDING_CONSTRUCTION_OPERATIONS.get(requestId);
      if (!acceptsGmSocketResponse(payload, senderId, pending)) return true;
      clearTimeout(pending.timeout);
      PENDING_CONSTRUCTION_OPERATIONS.delete(requestId);
      const command = commandResultFromPayload(payload);
      if (command.ok) pending.resolve(payload.result ?? command);
      else pending.reject(commandError(command));
      return true;
    }

    if (payload.type === "playerDataPatchResponse") {
      if (payload.userId && payload.userId !== game.user?.id) return true;
      const pending = PENDING_PLAYER_WRITES.get(payload.requestId);
      if (!acceptsGmSocketResponse(payload, senderId, pending)) return true;
      clearTimeout(pending.timeout);
      PENDING_PLAYER_WRITES.delete(payload.requestId);
      const command = commandResultFromPayload(payload, {
        operationId: payload.requestId,
        message: "FBL Skyhold | GM write request failed."
      });
      if (command.ok) {
        const current = getData();
        if (current?.meta?.revision >= command.revision) pending.resolve(current);
        else {
          const saved = pending.proposed ?? current;
          if (payload.holding?.id) saved.holdings = saved.holdings.map((row) => row.id === payload.holding.id ? payload.holding : row);
          saved.meta = { ...saved.meta, ...(payload.meta ?? {}), revision: command.revision };
          pending.resolve(saved);
        }
      }
      else pending.reject(commandError(command, "FBL Skyhold | GM write request failed."));
      return true;
    }

    if (payload.type === "playerStorageOperationRequest") {
      if (!game.user?.isGM) return true;
      if (payload.targetGmId && payload.targetGmId !== game.user?.id) return true;
      let command, result;
      try {
        if (!payload.requestId || payload.requestId !== payload.operation?.operationId) {
          throw commandError(commandFailure({ operationId: payload.requestId, code: COMMAND_ERROR.INVALID,
            message: "Storage operation transport metadata does not match its payload." }));
        }
        if (typeof executeStorageOperation !== "function") {
          throw new Error("FBL Skyhold | Storage operation executor is not configured.");
        }
        result = await executeStorageOperation(payload.operation, { userId: senderId, remote: true });
        command = commandSuccess({ operationId: payload.requestId });
      } catch (error) {
        command = resultForError(error, { operationId: payload.requestId });
        logUnexpectedSocketFailure("FBL Skyhold | Failed to apply storage operation", error, command);
      }
      try {
        game.socket?.emit?.(`module.${MODULE_ID}`, {
          type: "playerStorageOperationResponse",
          requestId: payload.requestId,
          operationId: payload.requestId,
          userId: senderId,
          gmId: game.user.id,
          ok: command.ok,
          ...(command.ok ? { result } : { code: command.code, error: command.message, retryable: command.retryable }),
          command
        });
      } catch (error) {
        console.warn("FBL Skyhold | Storage operation response could not be delivered.", error);
      }
      return true;
    }

    if (payload.type === "playerMarketOperationRequest") {
      if (!game.user?.isGM) return true;
      if (payload.targetGmId && payload.targetGmId !== game.user?.id) return true;
      const operationId = String(payload.operationId ?? payload.requestId ?? "").trim();
      try {
        if (typeof executeMarketOperation !== "function") {
          const error = new Error("FBL Skyhold | Market operation executor is not configured.");
          error.code = COMMAND_ERROR.EXECUTION_FAILED;
          throw error;
        }
        if (!payload.requestId || !payload.operationId || String(payload?.operation?.operationId ?? "") !== operationId
          || Number(payload?.operation?.expectedRevision) !== Number(payload?.expectedRevision)
          || String(payload?.operation?.sourceToken ?? "") !== String(payload?.sourceToken ?? "")) {
          const error = new Error("FBL Skyhold | Market operation transport metadata does not match its payload.");
          error.code = COMMAND_ERROR.INVALID;
          throw error;
        }
        const result = await executeMarketOperation(payload.operation, { userId: senderId, remote: true });
        const revision = Math.max(0, toNumber(getData()?.meta?.revision, 0));
        const command = commandSuccess({ operationId, revision });
        game.socket?.emit?.(`module.${MODULE_ID}`, {
          type: "playerMarketOperationResponse",
          requestId: payload.requestId,
          operationId,
          userId: senderId,
          gmId: game.user.id,
          ok: true,
          revision,
          command,
          result
        });
      } catch (error) {
        const command = resultForError(error, {
          operationId,
          revision: error?.revision ?? safeCurrentRevision()
        });
        logUnexpectedSocketFailure("FBL Skyhold | Failed to apply player market operation", error, command);
        game.socket?.emit?.(`module.${MODULE_ID}`, {
          type: "playerMarketOperationResponse",
          requestId: payload.requestId,
          operationId,
          userId: senderId,
          gmId: game.user.id,
          ok: false,
          code: command.code,
          error: command.message,
          retryable: command.retryable,
          revision: command.revision,
          command
        });
      }
      return true;
    }

    if (payload.type === "playerConstructionOperationRequest") {
      if (!game.user?.isGM) return true;
      if (!payload.targetGmId || payload.targetGmId !== game.user?.id) return true;
      const operationId = String(payload.operationId ?? payload.requestId ?? "").trim();
      try {
        if (typeof executeConstructionOperation !== "function") {
          throw commandError(commandFailure({
            operationId,
            code: COMMAND_ERROR.EXECUTION_FAILED,
            message: "FBL Skyhold | Construction operation executor is not configured."
          }));
        }
        if (!payload.requestId || !payload.operationId || String(payload?.operation?.operationId ?? "") !== operationId
          || Number(payload?.operation?.expectedRevision) !== Number(payload?.expectedRevision)) {
          throw commandError(commandFailure({
            operationId,
            code: COMMAND_ERROR.INVALID,
            message: "FBL Skyhold | Construction operation transport metadata does not match its payload."
          }));
        }
        const result = await executeConstructionOperation(payload.operation, { userId: senderId, remote: true });
        const revision = Math.max(0, toNumber(getData()?.meta?.revision, 0));
        const command = commandSuccess({ operationId, revision });
        game.socket?.emit?.(`module.${MODULE_ID}`, {
          type: "playerConstructionOperationResponse",
          requestId: payload.requestId,
          operationId,
          userId: senderId,
          gmId: game.user.id,
          ok: true,
          revision,
          command,
          result
        });
      } catch (error) {
        const command = resultForError(error, {
          operationId,
          revision: error?.revision ?? safeCurrentRevision()
        });
        logUnexpectedSocketFailure("FBL Skyhold | Failed to apply player construction operation", error, command);
        game.socket?.emit?.(`module.${MODULE_ID}`, {
          type: "playerConstructionOperationResponse",
          requestId: payload.requestId,
          operationId,
          userId: senderId,
          gmId: game.user.id,
          ok: false,
          code: command.code,
          error: command.message,
          retryable: command.retryable,
          revision: command.revision,
          command
        });
      }
      return true;
    }

    if (payload.type === "playerDataPatchRequest") {
      if (!game.user?.isGM) return true;
      if (payload.targetGmId && payload.targetGmId !== game.user?.id) return true;

      const operationId = String(payload.operationId ?? payload.requestId ?? "").trim();
      const operationKey = `${String(payload.userId ?? "anonymous")}:${operationId}`;
      const signature = JSON.stringify([payload.expectedRevision, payload.patch]);
      try {
        if (payload.requestId !== operationId) throw commandError(commandFailure({ operationId,
          code: COMMAND_ERROR.INVALID, message: "ID запроса не совпадает с ID изменения." }));
        const command = await enqueueWrite(async () => {
          const completed = completedPlayerOperations.get(operationKey);
          if (completed) {
            if (completed.signature !== signature) throw commandError(commandFailure({ operationId,
              code: COMMAND_ERROR.CONFLICT, message: "Этот ID уже использован другим изменением." }));
            return completed.result;
          }

          const current = getData();
          const prior = current.holdings.map((holding) => findHoldingOperation(holding, operationId)).find(Boolean);
          if (prior) {
            if (prior.payload?.kind !== "player-patch" || prior.payload.signature !== signature || prior.payload.userId !== senderId) {
              throw commandError(commandFailure({ operationId, code: COMMAND_ERROR.CONFLICT,
                message: "Этот ID уже использован другим изменением." }));
            }
            return commandSuccess({ operationId, revision: current.meta.revision });
          }
          assertStorageWritable({ isGM: false });
          const currentRevision = Math.max(0, toNumber(current?.meta?.revision, 0));
          const patchRevision = Math.max(0, toNumber(payload?.patch?.baseRevision, 0));
          const expectedRevision = Math.max(0, toNumber(payload?.expectedRevision, patchRevision));
          if (!/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) {
            const error = new Error("FBL Skyhold | Player patch operation id is missing or invalid.");
            error.code = COMMAND_ERROR.INVALID;
            throw error;
          }
          if (expectedRevision !== patchRevision) {
            const error = new Error("FBL Skyhold | Player patch expected revision does not match its base revision.");
            error.code = COMMAND_ERROR.INVALID;
            throw error;
          }

          const validation = validatePlayerPatch(current, payload.patch, senderId);
          if (!validation.ok) {
            const error = new Error(validation.error);
            error.code = currentRevision > patchRevision ? COMMAND_ERROR.CONFLICT : COMMAND_ERROR.FORBIDDEN;
            error.revision = currentRevision;
            throw error;
          }

          const prepared = prepareSkyholdCommit(applyPlayerPatch(current, payload.patch), {
            scope: "holdings",
            baseRevision: currentRevision
          });
          const next = prepared.data;
          const holdingIndex = Number(validation.changes?.[0]?.match(/^holdings\.(\d+)/)?.[1]);
          const changedHolding = next.holdings[holdingIndex];
          if (changedHolding) appendHoldingOperation(changedHolding, { operationId, type: "system",
            title: "Изменение игрока", summary: validation.action,
            payload: { kind: "player-patch", signature, userId: senderId } });
          await persistData(next, { normalized: true, scope: prepared.scope });
          notifyChanged(next.meta.revision);
          const success = commandSuccess({ operationId, revision: next.meta.revision });
          rememberPlayerOperation(operationKey, { ok: true, signature, result: success });
          return success;
        });
        const saved = getData();
        const savedHolding = saved.holdings.find((holding) => findHoldingOperation(holding, operationId));
        game.socket?.emit?.(`module.${MODULE_ID}`, {
          type: "playerDataPatchResponse",
          requestId: payload.requestId,
          operationId,
          userId: senderId,
          gmId: game.user.id,
          ok: true,
          revision: command.revision,
          command,
          holding: savedHolding,
          meta: saved.meta
        });
      } catch (error) {
        const command = resultForError(error, {
          operationId,
          revision: error?.revision ?? safeCurrentRevision()
        });
        logUnexpectedSocketFailure("FBL Skyhold | Failed to apply player patch request", error, command);
        game.socket?.emit?.(`module.${MODULE_ID}`, {
          type: "playerDataPatchResponse",
          requestId: payload.requestId,
          operationId,
          userId: senderId,
          gmId: game.user.id,
          ok: false,
          code: command.code,
          error: command.message,
          retryable: command.retryable,
          revision: command.revision,
          command
        });
      }
      return true;
    }

    return false;
  }

  return {
    handleSkyholdSocketPayload,
    requestConstructionOperation,
    requestGmDataPatch,
    requestMarketOperation,
    requestShipOperation: ships.requestShipOperation,
    requestPoliticsOperation: politics.requestPoliticsOperation,
    requestArrivalOperation: arrivals.requestArrivalOperation,
    emitArrivalsPublished: arrivals.emitArrivalsPublished,
    setArrivalsPublishedListener: arrivals.setArrivalsPublishedListener,
    requestWorkforceOperation: workforce.requestWorkforceOperation,
    requestStorageOperation
  };
}
