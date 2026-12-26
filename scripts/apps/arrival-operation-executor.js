import { SkyholdData } from "../data/store.js";
import { canReadHolding } from "../data/access-guard.js";
import { appendHoldingOperation, findHoldingOperation } from "../data/operations.js";
import { applyArrivalOperation } from "../engines/arrivals/actions.js";

const ARRIVAL_ACTIONS = new Set(["vote", "publish", "edit", "add-custom", "decide", "dismiss", "expire"]);
const OPERATION_ID_PATTERN = /^[A-Za-z0-9:_-]{1,128}$/;
const MAX_PLAYER_PAYLOAD_BYTES = 512;
const MAX_GM_PAYLOAD_BYTES = 32_000;
const UTF8_ENCODER = new globalThis.TextEncoder();

function titleForAction(action) {
  switch (action) {
    case "vote": return "Голос по прибывшим";
    case "publish": return "Публикация прибывших";
    case "edit": return "Правка прибывших";
    case "add-custom": return "Добавлена группа прибывших";
    case "decide": return "Решение по прибывшим";
    case "dismiss": return "Удаление черновика прибывших";
    case "expire": return "Истечение срока прибывших";
    default: return "Прибывшие жители";
  }
}

/**
 * Authoritative GM/player command executor for resident arrivals.
 * Players may only cast or clear their own vote on an open group in a readable holding;
 * all moderation and settlement admission actions require GM authority.
 */
export async function executeArrivalOperation(raw = {}, {
  store = SkyholdData,
  getUser = (id) => (id ? globalThis.game?.users?.get?.(id) : globalThis.game?.user),
  userId = null,
  remote = false,
  now = () => new Date().toISOString()
} = {}) {
  if (!getUser()?.isGM) {
    return { ok: false, forbidden: true, reason: "Только активный ГМ может выполнять операции со списком прибывших." };
  }
  const requester = getUser(userId);
  if (!requester || (remote && requester.isGM)) {
    return { ok: false, forbidden: true, reason: "Недопустимый отправитель операции прибывших." };
  }
  const operationId = String(raw.operationId ?? "").trim();
  const holdingId = String(raw.holdingId ?? "").trim();
  const expectedRevision = Number(raw.expectedRevision);
  const action = String(raw.action ?? "").trim();
  if (!OPERATION_ID_PATTERN.test(operationId) || !holdingId || holdingId.length > 128
    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !ARRIVAL_ACTIONS.has(action)) {
    return { ok: false, invalid: true, reason: "Некорректные данные операции прибывших." };
  }
  const payload = raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload) ? raw.payload : {};
  let requestSignature;
  try {
    requestSignature = JSON.stringify({ action, payload });
  } catch {
    return { ok: false, invalid: true, reason: "Некорректные параметры операции прибывших." };
  }
  const maxBytes = requester.isGM ? MAX_GM_PAYLOAD_BYTES : MAX_PLAYER_PAYLOAD_BYTES;
  if (UTF8_ENCODER.encode(requestSignature).byteLength > maxBytes) {
    return { ok: false, invalid: true, reason: "Параметры операции прибывших слишком велики." };
  }

  const actorId = String(requester.id ?? "").trim();
  const result = await store.updateHolding(holdingId, (holding, data) => {
    if (!getUser()?.isGM) {
      return store.skipTransaction({ ok: false, forbidden: true, reason: "Полномочия ГМа утрачены." });
    }
    const user = getUser(userId);
    if (!user) {
      return store.skipTransaction({ ok: false, forbidden: true, reason: "Недопустимый отправитель операции прибывших." });
    }
    if (!user.isGM && (action !== "vote" || !canReadHolding(holding, user))) {
      return store.skipTransaction({ ok: false, forbidden: true, reason: "Нет права на это действие со списком прибывших." });
    }
    const prior = findHoldingOperation(holding, operationId);
    if (prior) {
      const sameActor = prior.payload?.actorId === actorId || (!prior.payload?.actorId && user.isGM);
      if (prior.type === "arrivals" && prior.payload?.requestSignature === requestSignature && sameActor) {
        const cached = prior.payload?.result && typeof prior.payload.result === "object"
          ? prior.payload.result
          : { ok: true, operationId, summary: prior.summary };
        return store.skipTransaction({ ...cached, ok: true, operationId, replay: true });
      }
      return store.skipTransaction({ ok: false, conflict: true, reason: "Идентификатор действия уже использован." });
    }
    if (expectedRevision !== Number(data?.meta?.revision)) {
      return store.skipTransaction({
        ok: false,
        conflict: true,
        reason: "Данные поселения изменились. Повторите действие после обновления окна."
      });
    }
    const timestamp = now();
    const applied = applyArrivalOperation(holding, {
      action,
      payload,
      user,
      currentQd: holding?.gm?.calendaria?.lastQd ?? 0,
      now: timestamp
    });
    if (!applied.ok) {
      return store.skipTransaction({ ok: false, invalid: true, reason: applied.reason });
    }
    const response = { ...applied, ok: true, operationId };
    appendHoldingOperation(holding, {
      operationId,
      type: "arrivals",
      createdAt: timestamp,
      title: titleForAction(action),
      summary: applied.summary,
      payload: {
        action,
        requestSignature,
        actorId,
        result: response
      }
    });
    return response;
  }, { fallback: false, reason: `arrivals:${action}` });

  return result ?? { ok: false, invalid: true, reason: "Поселение не найдено." };
}
