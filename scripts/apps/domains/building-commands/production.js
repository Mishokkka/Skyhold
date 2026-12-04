import { productionOperationFunctionId } from "../../../data/access-guard.js";
import { COMMAND_ERROR } from "../../../data/command-result.js";
import { appendStorageLogEntries } from "../../../data/storage-log.js";
import { financeBuildingFunctionBlockState } from "../../../engines/economy/finance-obligations.js";
import { productionSeasonAtQd, startAgricultureSowing } from "../../../engines/production/agriculture.js";
import { buildingProductionStatus } from "../../../engines/production/building-queries.js";
import { cancelAllCraftBatches, cancelCraftBatch, normalizeCraftOperation, productionOutputRoom } from "../../../engines/production/craft.js";
import { normalizeLivestockOperation } from "../../../engines/production/livestock.js";
import { choice, text, whole } from "../../../engines/production/operation-fields.js";
import { storeProductionOutput } from "../../../engines/production/storage.js";
import { confirmation, exactFields, reject, requireBuilding, requireTarget, unavailable } from "./contract.js";

const editable = {
  craft: ["recipeId", "runLimit", "drainOnly"],
  agriculture: ["cropId", "autoSow"],
  livestock: ["orders", "feedingMode", "feedPriority"],
  service: []
};
const boolean = (value) => choice(value, [true, false], "flag");

export function applyOperationSettings({ holding, building, user }, operationId, patch) {
  const op = building.production.operations.find((row) => row.id === operationId);
  if (!op) unavailable();
  const target = { sourceId: building.id, functionId: productionOperationFunctionId(op) };
  requireTarget(holding, user, target.sourceId, target.functionId);
  exactFields(patch, ["enabled", ...(op.kind === "service" ? [] : ["preferredRoomId"]), ...editable[op.kind]]);
  const targets = [target];
  if (Object.hasOwn(patch, "preferredRoomId")) {
    const roomId = text(patch.preferredRoomId, "preferredRoomId");
    if (productionOutputRoom(holding, roomId, { user }) !== roomId) unavailable();
    op.preferredRoomId = roomId;
    if (roomId !== "outdoors") targets.push({ sourceId: roomId, storageRoom: true });
  }
  if (Object.hasOwn(patch, "enabled")) op.enabled = boolean(patch.enabled);
  if (op.kind === "craft") {
    if (Object.hasOwn(patch, "recipeId")) {
      const recipeId = text(patch.recipeId, "recipeId");
      const recipe = (op.allowedRecipes ?? [op.recipe]).find((row) => row.id === recipeId && (user.isGM || row.visibility !== "gm"));
      if (!recipe) unavailable();
      op.recipe = normalizeCraftOperation({ ...op, recipe }).recipe;
      op.recipeId = recipeId;
    }
    if (Object.hasOwn(patch, "runLimit")) op.runLimit = patch.runLimit === null ? null : whole(patch.runLimit, "runLimit");
    if (Object.hasOwn(patch, "drainOnly")) op.drainOnly = boolean(patch.drainOnly);
  } else if (op.kind === "agriculture") {
    if (Object.hasOwn(patch, "cropId")) {
      if (op.phase !== "empty" && op.cropId !== patch.cropId) reject("Сначала завершите текущий посев.");
      op.cropId = choice(patch.cropId, op.crops.map((row) => row.id), "cropId");
    }
    if (Object.hasOwn(patch, "autoSow")) op.autoSow = boolean(patch.autoSow);
  } else if (op.kind === "livestock") {
    if (Object.hasOwn(patch, "orders")) {
      exactFields(patch.orders, ["slaughterQty", "shearQty", ...(user.isGM ? ["slaughterBreedingMales"] : [])]);
      for (const [field, value] of Object.entries(patch.orders)) whole(value, field);
    }
    for (const [field, choices] of [["feedingMode", ["seasonal", "stored"]], ["feedPriority", ["adults", "young"]]]) {
      if (Object.hasOwn(patch, field)) choice(patch[field], choices, field);
    }
    let normalized;
    try {
      normalized = normalizeLivestockOperation({ ...op, ...patch, orders: { ...op.orders, ...patch.orders } });
    } catch (error) {
      if (error instanceof TypeError) reject("Недопустимые параметры заказа скота.");
      throw error;
    }
    Object.assign(op, { orders: normalized.orders, feedingMode: normalized.feedingMode, feedPriority: normalized.feedPriority });
  }
  return targets;
}

export function productionCommand(context) {
  const { command, holding, building, user, seasonAtQd = productionSeasonAtQd } = context;
  requireBuilding(building);
  const args = command.args;
  const fields = ["operationId"];
  if (command.action === "configure") {
    exactFields(args, [...fields, "patch"]);
    return { targets: applyOperationSettings(context, args.operationId, args.patch) };
  }
  const op = building.production.operations.find((row) => row.id === args?.operationId);
  if (!op) unavailable();
  const target = { sourceId: building.id, functionId: productionOperationFunctionId(op) };
  requireTarget(holding, user, target.sourceId, target.functionId);
  const targets = [target];
  const currentQd = holding.gm?.calendaria?.lastQd ?? 0;
  if (command.action === "setCraftMode" && op.kind === "craft") {
    exactFields(args, [...fields, "mode", "runLimit"]);
    const mode = choice(args.mode, ["continuous", "runLimit", "drainOnly", "paused"], "mode");
    if (mode !== "runLimit" && Object.hasOwn(args, "runLimit")) reject("Лимит задаётся только для ограниченного выпуска.");
    Object.assign(op, { enabled: mode !== "paused", drainOnly: mode === "drainOnly",
      runLimit: mode === "runLimit" ? whole(args.runLimit, "runLimit", 1) : null });
  } else if (command.action === "startSowing" && op.kind === "agriculture") {
    exactFields(args, fields);
    const crop = op.crops.find((row) => row.id === op.cropId);
    const { seasonId, yearKey } = seasonAtQd(currentQd);
    if (op.phase !== "empty" || !op.enabled || !buildingProductionStatus(holding, building).operational
      || financeBuildingFunctionBlockState({ finance: holding.finance, buildingId: building.id, functionId: target.functionId }).blocked
      || !crop.sowingSeasons.includes(seasonId) || (op.harvestYearKey === yearKey && op.harvestsThisYear >= crop.annualHarvestLimit)) {
      reject("Сейчас нельзя начать посев.");
    }
    const started = startAgricultureSowing(holding, op, crop, { acceptPayment: ({ receipt }) => {
      for (const lot of receipt.refundableInputs) {
        requireTarget(holding, user, lot.sourceRoomId);
        if (lot.sourceRoomId !== "outdoors") targets.push({ sourceId: lot.sourceRoomId });
      }
      return true;
    } });
    if (!started) reject("На складе не хватает доступных семян.");
  } else if (["cancelCraftBatch", "cancelAllCraftBatches"].includes(command.action) && op.kind === "craft") {
    const single = command.action === "cancelCraftBatch";
    exactFields(args, single ? [...fields, "batchId"] : fields);
    const active = op.activeBatches.filter((batch) => !single || batch.batchId === args.batchId);
    if (!active.length) reject("Нет партий для отмены.", COMMAND_ERROR.CONFLICT);
    for (const batch of active) for (const lot of [...batch.inputReceipt.refundableInputs, ...batch.inputReceipt.fuelConsumedOnStart]) {
      requireTarget(holding, user, lot.sourceRoomId);
      if (lot.sourceRoomId !== "outdoors") targets.push({ sourceId: lot.sourceRoomId });
    }
    const deps = { storeOutput: storeProductionOutput, user };
    const cancellation = single ? cancelCraftBatch(holding, op, args.batchId, { currentQd }, deps)
      : cancelAllCraftBatches(holding, op, { currentQd }, deps);
    for (const refund of cancellation.refunds) {
      requireTarget(holding, user, refund.roomId);
      if (refund.roomId !== "outdoors") targets.push({ sourceId: refund.roomId });
    }
    const returned = { cancelled: cancellation.cancelled, refunds: cancellation.refunds, discardedQty: cancellation.discardedQty,
      consumedFuelQty: active.reduce((sum, batch) => sum + batch.inputReceipt.fuelConsumedOnStart.reduce((qty, lot) => qty + lot.qty, 0), 0) };
    const prompt = confirmation(command, returned);
    if (prompt) return prompt;
    holding.storage = cancellation.holding.storage;
    op.activeBatches = cancellation.operation.activeBatches;
    appendStorageLogEntries(holding, returned.refunds.map((refund) => ({ ...refund, ...target,
      visibility: building.visibility === "gm" || op.visibility === "gm" ? "gm" : "public",
      kind: "production", source: "Возврат из партии", operationId: command.operationId })));
  } else reject("Недопустимое действие операции.");
  return { targets };
}
