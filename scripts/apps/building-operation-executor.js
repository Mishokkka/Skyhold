import { withResourceCatalog } from "../core/resources.js";
import { SkyholdData } from "../data/store.js";
import { canReadResident } from "../data/access-guard.js";
import { appendHoldingOperation, findHoldingOperation } from "../data/operations.js";
import { SKYHOLD_SCHEMA_VERSION } from "../data/schema-version.js";
import { COMMAND_ERROR, commandError, commandFailure, commandSuccess } from "../data/command-result.js";
import { canonicalSignatureV1 } from "../data/sha256.js";
import { productionSeasonAtQd } from "../engines/production/agriculture.js";
import { productionOutputRoom } from "../engines/production/craft.js";
import { getCalendariaSeasonSnapshot, getCalendariaSnapshot } from "../integrations/calendaria-bridge.js";
import { createHoldingChatMessage, foundryChatSpeaker } from "../integrations/foundry-runtime.js";
import { escapeHtml } from "../utils/html.js";
import { BuildingCommandRejection, exactFields, reject, requireAccess, requireTarget, unavailable } from "./domains/building-commands/contract.js";
import { constructionCommand } from "./domains/building-commands/construction.js";
import { productionCommand } from "./domains/building-commands/production.js";
import { instanceEditCommand, readBuildingReorder } from "./domains/building-commands/instance-edit.js";
import { gmBuildingModifyCommand } from "./domains/building-commands/gm-building-modify.js";
import { gmTemplateModifyCommand } from "./domains/building-commands/gm-template-modify.js";
import { demolitionCommand } from "./domains/building-commands/demolition.js";

const handlers = new Map([
  ["construction", { handle: constructionCommand }], ["production", { handle: productionCommand }],
  ["instance-edit", { handle: instanceEditCommand }], ["gm-building-modify", { handle: gmBuildingModifyCommand }],
  ["demolition", { handle: demolitionCommand }], ["gm-template-modify", { handle: gmTemplateModifyCommand, scope: "catalog" }]
]);
const CATALOG_RECEIPT_LIMIT = 250;

function sender(senderId) {
  const game = globalThis.game;
  if (senderId === game?.user?.id) return game.user;
  return game?.users?.get?.(senderId) ?? game?.users?.contents?.find((user) => user.id === senderId);
}

function validateCommand(raw) {
  exactFields(raw, ["operationId", "expectedRevision", "type", "holdingId", "buildingId", "action", "args", "preview", "token", "confirmed"]);
  const handler = handlers.get(raw.type);
  const catalog = handler?.scope === "catalog";
  if (!handler || typeof raw.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw.operationId)
    || ((!catalog || raw.holdingId !== undefined) && (typeof raw.holdingId !== "string" || !raw.holdingId))
    || (raw.buildingId !== undefined && (catalog || typeof raw.buildingId !== "string" || !raw.buildingId))
    || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0
    || [raw.preview, raw.confirmed].some((flag) => flag !== undefined && typeof flag !== "boolean")
    || (raw.token !== undefined && typeof raw.token !== "string")) reject("Недопустимая команда здания.");
  return structuredClone(raw);
}

function assertReceipt(receipt, signature, senderId) {
  if (receipt?.kind !== "building-v74" || receipt.signature !== signature || receipt.senderId !== senderId) {
    reject("ID действия уже использован.", COMMAND_ERROR.CONFLICT);
  }
}

function worldTransaction(updater, { reason, scope }) {
  // The v73 normalizers convert production to legacy fields.
  if (SKYHOLD_SCHEMA_VERSION < 74) unavailable();
  return SkyholdData.transaction(updater, { reason, scope: scope === "catalog" ? "catalog" : "holdings", localAuthority: true });
}

function resolveHoldingSeasonAtQd(holding, currentQd) {
  const calendar = holding?.gm?.calendaria ?? {};
  const snapshot = getCalendariaSeasonSnapshot(calendar.lastDateTime ?? null, calendar.lastDateText ?? calendar.lastDateKey ?? "")
    ?? getCalendariaSnapshot();
  const seasonId = snapshot?.season?.key;
  if (!seasonId) return productionSeasonAtQd(currentQd);
  const yearKey = snapshot?.dateTime?.year ?? Math.floor(Math.max(0, currentQd - 1) / 960);
  return { seasonId, seasonKey: `${yearKey}:${seasonId}`, yearKey };
}

function hasFoundryChatApi() {
  return Boolean(globalThis.foundry?.documents?.ChatMessage?.create);
}

function defaultPostChat(targetHolding, data, options) {
  if (!hasFoundryChatApi()) return null;
  const speaker = data.speaker ?? foundryChatSpeaker({ alias: targetHolding?.name || "Владение" });
  return createHoldingChatMessage(targetHolding, { ...data, speaker }, options);
}

function formatConstructionChatCard(chat) {
  const title = chat.kind === "repair" ? `Ремонт: ${chat.buildingName}` : `Строительство: ${chat.buildingName}`;
  const bonusText = chat.successBonus > 0 ? ` (+${chat.successBonus} центр)` : "";
  const lines = [
    `<p><strong>Бригада:</strong> ${escapeHtml(chat.crewName)}</p>`,
    `<p><strong>Бросок (${chat.dicePool}к6):</strong> ${chat.rolls.join(", ")} — успехов ${chat.successes}${bonusText}</p>`,
    `<p><strong>Прогресс:</strong> ${chat.oldProgress} → ${chat.nextProgress}/${chat.target}${chat.completed ? " (Завершено)" : ""}</p>`
  ];
  if (chat.missingText) lines.push(`<p><strong>Не хватило материалов:</strong> ${escapeHtml(chat.missingText)}</p>`);
  if (chat.rerollNote) lines.push(`<p><strong>Builder:</strong> ${escapeHtml(chat.rerollNote)}</p>`);
  return `<div class="fbls-chat-card"><h3>${escapeHtml(title)}</h3>${lines.join("")}</div>`;
}

export function createBuildingOperationExecutor({ transaction = worldTransaction, userById = sender,
  whisper = createHoldingChatMessage, postChat = defaultPostChat, rollDice, seasonAtQd, now } = {}) {
  return async function executeBuildingOperation(raw, { senderId, userId, remote = false } = {}) {
    let command, holding, catalog, awaitingCommit = false, committedChat = null;
    try {
      command = validateCommand(raw);
      const actualSender = remote ? senderId ?? userId : globalThis.game?.user?.id ?? senderId ?? userId;
      const user = actualSender ? userById(actualSender) : null;
      const { handle, scope = "holdings" } = handlers.get(command.type);
      catalog = scope === "catalog";
      if (catalog && !user?.isGM) unavailable();
      const signature = canonicalSignatureV1(command);
      const committed = await transaction((draft, { skip }) => {
        let building, reorder;
        if (!catalog) {
          holding = draft.holdings.find((row) => row.id === command.holdingId);
          requireAccess(holding, user, command.type);
          if (command.buildingId) requireTarget(holding, user, command.buildingId);
          building = holding.buildings.list.find((row) => row.id === command.buildingId);
          if (!user.isGM && command.type === "instance-edit" && command.action === "reorder") {
            reorder = readBuildingReorder({ command, holding, user });
          }
        }
        const catalogOperations = draft.meta.catalogOperations ?? [];
        const prior = catalog ? catalogOperations.find((row) => row.operationId === command.operationId)
          : draft.holdings.map((row) => findHoldingOperation(row, command.operationId)).find(Boolean);
        if (prior) {
          const receipt = prior.payload;
          assertReceipt(receipt, signature, actualSender);
          const removesBuilding = command.type === "demolition" || (command.type === "construction" && command.action === "cancel");
          if (!user.isGM) {
            if (receipt.visibility !== "public") unavailable();
            const resultId = receipt.result.buildingId;
            if (resultId) {
              if (!removesBuilding && !holding.buildings.list.some((row) => row.id === resultId)) unavailable();
              requireTarget(holding, user, resultId);
            }
            for (const target of receipt.targets) {
              if (target.storageRoom && productionOutputRoom(holding, target.sourceId, { user }) !== target.sourceId) unavailable();
              requireTarget(holding, user, target.sourceId, target.functionId);
            }
            if (receipt.residentIds?.some((id) => !canReadResident(holding.people?.list?.find((person) => person.id === id), user))) unavailable();
          }
          return skip(structuredClone(receipt.result));
        }
        const revision = draft.meta.revision;
        if (command.expectedRevision !== revision) reject(catalog ? "Каталог изменился. Обновите окно."
          : "Владение изменилось. Обновите окно. Черновик сохранён — после обновления можно нажать «Сохранить» ещё раз.", COMMAND_ERROR.CONFLICT);
        if (command.buildingId && building?.production?.version !== 2) unavailable();
        const resolveSeason = (qd) => (seasonAtQd ? seasonAtQd(qd, holding) : resolveHoldingSeasonAtQd(holding, qd));
        const handled = withResourceCatalog(draft.catalog?.resources,
          () => handle({ command, holding, building, draft, user, rollDice, reorder, seasonAtQd: resolveSeason, now }));
        if (handled.preview) return skip({ ...commandSuccess({ operationId: command.operationId, revision }), ...handled });
        if (command.preview) reject("У этого действия нет отдельного предпросмотра.");
        const result = { ...commandSuccess({ operationId: command.operationId, revision: revision + 1 }),
          ...(catalog ? {} : { buildingId: handled.buildingId ?? command.buildingId ?? "" }), ...handled.result };
        const payload = { kind: "building-v74", signature, senderId: actualSender, result: structuredClone(result) };
        if (catalog) {
          draft.meta.catalogOperations = [...catalogOperations, { operationId: command.operationId, payload }].slice(-CATALOG_RECEIPT_LIMIT);
        } else {
          appendHoldingOperation(holding, { type: "system", operationId: command.operationId,
            payload: { ...payload, visibility: user.isGM ? "gm" : "public",
              targets: handled.targets ?? [], residentIds: [...new Set(handled.residentIds ?? [])] } });
        }
        committedChat = handled.chat ?? null;
        awaitingCommit = true;
        return result;
      }, { reason: "building-v74", scope, localAuthority: true });
      if (committedChat && postChat && (postChat !== defaultPostChat || hasFoundryChatApi())) {
        try {
          const hasSpeakerApi = Boolean(globalThis.foundry?.documents?.ChatMessage?.getSpeaker);
          await postChat(holding, {
            speaker: hasSpeakerApi ? foundryChatSpeaker({ alias: committedChat.holdingName }) : { alias: committedChat.holdingName },
            content: formatConstructionChatCard(committedChat)
          }, { gmOnly: committedChat.gmOnly });
        } catch (chatError) {
          console.error("FBL Skyhold | Building operation chat card failed", chatError);
        }
      }
      return committed;
    } catch (error) {
      const operationId = command?.operationId ?? "";
      if (awaitingCommit && error?.partialCommit === true) {
        try {
          const content = catalog ? `Не все изменения каталога записаны (${operationId}). Проверьте чертёж и журнал действий перед повтором.`
            : `Не все изменения здания записаны (${operationId}). Проверьте здание, склад и журнал действий перед повтором.`;
          await whisper(holding, { content }, { gmOnly: true });
        } catch (whisperError) {
          console.error("FBL Skyhold | Building operation GM whisper failed", whisperError);
        }
      }
      const code = error?.code === COMMAND_ERROR.OUTCOME_UNKNOWN || (awaitingCommit && error?.partialCommit === true) ? COMMAND_ERROR.OUTCOME_UNKNOWN
        : error instanceof BuildingCommandRejection || awaitingCommit ? error.code ?? COMMAND_ERROR.EXECUTION_FAILED
          : error instanceof TypeError ? COMMAND_ERROR.INVALID : COMMAND_ERROR.EXECUTION_FAILED;
      const message = code === COMMAND_ERROR.OUTCOME_UNKNOWN ? "Исход записи неизвестен. Обновите окно и проверьте результат; не повторяйте действие вслепую."
        : error instanceof BuildingCommandRejection ? error.message : catalog ? "Не удалось изменить каталог чертежей." : "Не удалось выполнить действие со зданием.";
      const wrapped = commandError(commandFailure({ operationId, code, message }));
      if (!(error instanceof BuildingCommandRejection)) {
        wrapped.cause = error;
        wrapped.unexpected = true;
      }
      throw wrapped;
    }
  };
}

export const executeBuildingOperation = createBuildingOperationExecutor();
