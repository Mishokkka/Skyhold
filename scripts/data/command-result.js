export const COMMAND_ERROR = Object.freeze({
  AUTHORITY_OFFLINE: "authority-offline",
  SOCKET_UNAVAILABLE: "socket-unavailable",
  TIMEOUT: "timeout",
  OUTCOME_UNKNOWN: "outcome-unknown",
  CONFLICT: "conflict",
  FORBIDDEN: "forbidden",
  INVALID: "invalid",
  EXECUTION_FAILED: "execution-failed"
});

export const UNCERTAIN_TRANSPORT_ERRORS = Object.freeze([
  COMMAND_ERROR.OUTCOME_UNKNOWN,
  COMMAND_ERROR.TIMEOUT,
  COMMAND_ERROR.AUTHORITY_OFFLINE,
  COMMAND_ERROR.SOCKET_UNAVAILABLE
]);

const CONFIRMED_REJECTION_CODES = new Set([
  COMMAND_ERROR.CONFLICT,
  COMMAND_ERROR.INVALID,
  COMMAND_ERROR.FORBIDDEN,
  COMMAND_ERROR.EXECUTION_FAILED
]);

function operationId(value = "") {
  return String(value ?? "").trim();
}

function commandRevision(value) {
  if (value === null || value === undefined || value === "") return null;
  return Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : null;
}

export function commandSuccess({ operationId: id = "", revision = null } = {}) {
  const normalizedRevision = commandRevision(revision);
  return {
    ok: true,
    operationId: operationId(id),
    code: "ok",
    message: "",
    retryable: false,
    revision: normalizedRevision
  };
}

export function commandFailure({
  operationId: id = "",
  code = COMMAND_ERROR.EXECUTION_FAILED,
  message = "FBL Skyhold | Command failed.",
  retryable = false,
  revision = null
} = {}) {
  const normalizedRevision = commandRevision(revision);
  return {
    ok: false,
    operationId: operationId(id),
    code: String(code || COMMAND_ERROR.EXECUTION_FAILED),
    message: String(message || "FBL Skyhold | Command failed."),
    retryable: Boolean(retryable),
    revision: normalizedRevision
  };
}

export function commandResultFromPayload(payload = {}, fallback = {}) {
  if (payload?.command && typeof payload.command === "object") {
    return payload.command.ok
      ? commandSuccess(payload.command)
      : commandFailure(payload.command);
  }
  const id = payload?.operationId ?? payload?.requestId ?? fallback?.operationId ?? "";
  if (payload?.ok) {
    return commandSuccess({ operationId: id, revision: payload?.revision ?? fallback?.revision });
  }
  return commandFailure({
    operationId: id,
    code: payload?.code ?? fallback?.code,
    message: payload?.error ?? payload?.message ?? fallback?.message,
    retryable: payload?.retryable ?? fallback?.retryable,
    revision: payload?.revision ?? fallback?.revision
  });
}

export function commandError(result, fallbackMessage = "FBL Skyhold | Command failed.") {
  const normalized = result?.ok === false ? result : commandFailure({ message: fallbackMessage });
  const error = new Error(normalized.message || fallbackMessage);
  error.name = "SkyholdCommandError";
  error.code = normalized.code;
  error.operationId = normalized.operationId;
  error.retryable = normalized.retryable;
  error.revision = normalized.revision;
  return error;
}

/**
 * Classify transport failures strictly by whether at least one emit already succeeded.
 * Pre-dispatch failures report offline/socket errors; post-dispatch failures report OUTCOME_UNKNOWN.
 */
export function transportOutcomeError({
  operationId: id = "",
  dispatched = false,
  reason = "timeout",
  offlineMessage = "Нет активного ГМа.",
  socketMessage = "Socket недоступен.",
  unknownMessage = "Исход операции неизвестен. Проверьте состояние данных перед повтором.",
  retryable = true
} = {}) {
  if (dispatched) {
    return commandError(commandFailure({
      operationId: id,
      code: COMMAND_ERROR.OUTCOME_UNKNOWN,
      message: unknownMessage,
      retryable
    }));
  }
  const code = reason === "offline" ? COMMAND_ERROR.AUTHORITY_OFFLINE : COMMAND_ERROR.SOCKET_UNAVAILABLE;
  const message = reason === "offline" ? offlineMessage : socketMessage;
  return commandError(commandFailure({ operationId: id, code, message, retryable: true }));
}

/**
 * Retain a client's pending operationId only when the failure is not a confirmed rejection
 * and either the transport outcome is uncertain or the error explicitly allows safe retry.
 */
export function shouldRetainPendingOperation(error) {
  if (!error || CONFIRMED_REJECTION_CODES.has(error.code)) return false;
  return UNCERTAIN_TRANSPORT_ERRORS.includes(error.code) || Boolean(error.retryable);
}
