import { withResourceCatalog } from "../core/resources.js";
import { SkyholdData } from "../data/store.js";
import { canReadResident } from "../data/access-guard.js";
import { appendHoldingOperation, findHoldingOperation } from "../data/operations.js";
import { COMMAND_ERROR, commandError, commandFailure, commandSuccess } from "../data/command-result.js";
import { canonicalSignatureV1 } from "../data/sha256.js";
import { productionOutputRoom } from "../engines/production/craft.js";
import { createHoldingChatMessage } from "../integrations/foundry-runtime.js";
import { BuildingCommandRejection, exactFields, reject, requireAccess, requireTarget, unavailable } from "./domains/building-commands/contract.js";
import { constructionCommand } from "./domains/building-commands/construction.js";
import { productionCommand } from "./domains/building-commands/production.js";
import { instanceEditCommand } from "./domains/building-commands/instance-edit.js";
import { gmBuildingModifyCommand } from "./domains/building-commands/gm-building-modify.js";
import { demolitionCommand } from "./domains/building-commands/demolition.js";

const handlers = new Map([
  ["construction", constructionCommand], ["production", productionCommand], ["instance-edit", instanceEditCommand],
  ["gm-building-modify", gmBuildingModifyCommand], ["demolition", demolitionCommand]
]);

function sender(senderId) {
  const game = globalThis.game;
  if (senderId === game?.user?.id) return game.user;
  return game?.users?.get?.(senderId) ?? game?.users?.contents?.find((user) => user.id === senderId);
}

function validateCommand(raw) {
  exactFields(raw, ["operationId", "expectedRevision", "type", "holdingId", "buildingId", "action", "args", "preview", "token", "confirmed"]);
  if (!handlers.has(raw.type) || typeof raw.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw.operationId)
    || typeof raw.holdingId !== "string" || !raw.holdingId || (raw.buildingId !== undefined && (typeof raw.buildingId !== "string" || !raw.buildingId))
    || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0
    || [raw.preview, raw.confirmed].some((flag) => flag !== undefined && typeof flag !== "boolean")
    || (raw.token !== undefined && typeof raw.token !== "string")) reject("Недопустимая команда здания.");
  return structuredClone(raw);
}

export function createBuildingOperationExecutor({ transaction = SkyholdData.transaction.bind(SkyholdData), userById = sender,
  whisper = createHoldingChatMessage, rollDice } = {}) {
  return async function executeBuildingOperation(raw, { senderId, userId, remote = false } = {}) {
    let command, user, holding, awaitingCommit = false;
    try {
      command = validateCommand(raw);
      const actualSender = remote ? senderId ?? userId : globalThis.game?.user?.id ?? senderId ?? userId;
      user = actualSender ? userById(actualSender) : null;
      return await transaction((draft, { skip }) => {
        holding = draft.holdings.find((row) => row.id === command.holdingId);
        requireAccess(holding, user, command.type);
        if (command.buildingId) requireTarget(holding, user, command.buildingId);
        const building = holding.buildings.list.find((row) => row.id === command.buildingId);
        const signature = canonicalSignatureV1(command);
        const prior = draft.holdings.map((row) => findHoldingOperation(row, command.operationId)).find(Boolean);
        if (prior) {
          const receipt = prior.payload;
          if (receipt?.kind !== "building-v74" || receipt.signature !== signature || receipt.senderId !== actualSender) {
            reject("ID действия уже использован.", COMMAND_ERROR.CONFLICT);
          }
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
        if (command.expectedRevision !== revision) reject("Владение изменилось. Обновите окно.", COMMAND_ERROR.CONFLICT);
        if (command.buildingId && building?.production?.version !== 2) unavailable();
        const handled = withResourceCatalog(draft.catalog?.resources,
          () => handlers.get(command.type)({ command, holding, building, draft, user, rollDice }));
        if (handled.preview) return skip({ ...commandSuccess({ operationId: command.operationId, revision }), ...handled });
        if (command.preview) reject("У этого действия нет отдельного предпросмотра.");
        const result = { ...commandSuccess({ operationId: command.operationId, revision: revision + 1 }),
          buildingId: handled.buildingId ?? command.buildingId ?? "", ...handled.result };
        appendHoldingOperation(holding, { type: "system", operationId: command.operationId,
          payload: { kind: "building-v74", signature, senderId: actualSender, visibility: user.isGM ? "gm" : "public",
            targets: handled.targets ?? [], residentIds: [...new Set(handled.residentIds ?? [])], result: structuredClone(result) } });
        awaitingCommit = true;
        return result;
      }, { reason: "building-v74", scope: "holdings", localAuthority: true });
    } catch (error) {
      const operationId = command?.operationId ?? "";
      if (awaitingCommit && error?.partialCommit === true) {
        try {
          await whisper(holding, { content: `Не все изменения здания записаны (${operationId}). Проверьте здание, склад и журнал действий перед повтором.` }, { gmOnly: true });
        } catch (whisperError) {
          console.error("FBL Skyhold | Building operation GM whisper failed", whisperError);
        }
      }
      const code = error?.code === COMMAND_ERROR.OUTCOME_UNKNOWN || (awaitingCommit && error?.partialCommit === true) ? COMMAND_ERROR.OUTCOME_UNKNOWN
        : error instanceof BuildingCommandRejection || awaitingCommit ? error.code ?? COMMAND_ERROR.EXECUTION_FAILED
          : error instanceof TypeError ? COMMAND_ERROR.INVALID : COMMAND_ERROR.EXECUTION_FAILED;
      const message = code === COMMAND_ERROR.OUTCOME_UNKNOWN ? "Исход записи неизвестен. Обновите окно и проверьте результат; не повторяйте действие вслепую."
        : error instanceof BuildingCommandRejection ? error.message : "Не удалось выполнить действие со зданием.";
      throw commandError(commandFailure({ operationId, code, message }));
    }
  };
}

export const executeBuildingOperation = createBuildingOperationExecutor();
