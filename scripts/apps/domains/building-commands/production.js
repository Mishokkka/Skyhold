import { resourceLabel } from "../../../core/resources.js";
import { productionOperationFunctionId } from "../../../data/access-guard.js";
import { COMMAND_ERROR } from "../../../data/command-result.js";
import { appendStorageLogEntries } from "../../../data/storage-log.js";
import { livestockHasSlaughterYield } from "../../../engines/economy/livestock.js";
import { financeBuildingFunctionBlockState } from "../../../engines/economy/finance-obligations.js";
import { productionSeasonAtQd, startAgricultureSowing } from "../../../engines/production/agriculture.js";
import { buildingProductionStatus } from "../../../engines/production/building-queries.js";
import { cancelAllCraftBatches, cancelCraftBatch, normalizeCraftOperation, productionOutputRoom } from "../../../engines/production/craft.js";
import { progressUnits, WORK_UNITS_PER_QD } from "../../../engines/production/effective-work.js";
import { normalizeLivestockOperation } from "../../../engines/production/livestock.js";
import { choice, text, whole } from "../../../engines/production/operation-fields.js";
import { storeProductionOutput } from "../../../engines/production/storage.js";
import { confirmation, exactFields, reject, requireBuilding, requireTarget, unavailable } from "./contract.js";
import { buildingFieldPolicy } from "./field-policy.js";
import { livestockCommand } from "./livestock.js";

const boolean = (value) => choice(value, [true, false], "flag");

export function zeroYieldSlaughterConfirmationItem(op, patch, user) {
  if (!user?.isGM || op?.kind !== "livestock" || livestockHasSlaughterYield(op.profile)) return null;
  if (!Object.hasOwn(patch ?? {}, "orders")) return null;
  const rawOrders = patch.orders ?? {};
  const nextSlaughter = Object.hasOwn(rawOrders, "slaughterQty")
    ? Number(rawOrders.slaughterQty)
    : Number(op.orders?.slaughterQty ?? 0);
  if (!Number.isSafeInteger(nextSlaughter) || nextSlaughter <= 0) return null;
  const approvedQty = op.orders?.allowZeroYieldSlaughter === true ? Number(op.orders?.slaughterQty ?? 0) : 0;
  if (nextSlaughter <= approvedQty) return null;
  return {
    kind: "zero-yield-slaughter",
    operationId: op.id,
    speciesId: op.speciesId,
    label: op.profile.label,
    slaughterQty: nextSlaughter,
    warning: "Этот вид скота не даёт мяса, шкур или жира. Подтвердить выбраковку?"
  };
}

export function applyOperationSettings({ holding, building, user }, operationId, patch, { approveZeroYieldSlaughter = false } = {}) {
  const policy = buildingFieldPolicy(holding, user);
  const op = building.production.operations.find((row) => row.id === operationId);
  if (!policy || !op) unavailable();
  const target = { sourceId: building.id, functionId: productionOperationFunctionId(op) };
  requireTarget(holding, user, target.sourceId, target.functionId);
  exactFields(patch, policy.operation[op.kind]);
  if (Object.hasOwn(patch, "useWorkerQualification")) op.useWorkerQualification = boolean(patch.useWorkerQualification);
  const targets = [target];
  if (Object.hasOwn(patch, "preferredRoomId")) {
    const roomId = text(patch.preferredRoomId, "preferredRoomId");
    if (roomId !== "auto" && productionOutputRoom(holding, roomId, { user }) !== roomId) unavailable();
    op.preferredRoomId = roomId;
    if (roomId !== "auto" && roomId !== "outdoors") targets.push({ sourceId: roomId, storageRoom: true });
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
      exactFields(patch.orders, policy.livestockOrders);
      for (const [field, value] of Object.entries(patch.orders)) whole(value, field);
      const requestedSlaughter = Object.hasOwn(patch.orders, "slaughterQty") ? patch.orders.slaughterQty : 0;
      const requestedMales = Object.hasOwn(patch.orders, "slaughterBreedingMales") ? patch.orders.slaughterBreedingMales : 0;
      if ((requestedSlaughter > 0 || requestedMales > 0) && !livestockHasSlaughterYield(op.profile) && !user.isGM) {
        reject("Этот вид скота не даёт мяса, шкур или жира при забое. Продайте или выпустите животных вместо забоя.");
      }
    }
    for (const [field, choices] of [["feedingMode", ["seasonal", "stored"]], ["feedPriority", ["adults", "young"]]]) {
      if (Object.hasOwn(patch, field)) choice(patch[field], choices, field);
    }
    const mergedOrders = { ...op.orders, ...patch.orders };
    if (!livestockHasSlaughterYield(op.profile)) {
      const nextSlaughter = mergedOrders.slaughterQty ?? 0;
      const previouslyApproved = op.orders?.allowZeroYieldSlaughter === true;
      const approvedQty = previouslyApproved ? (op.orders?.slaughterQty ?? 0) : 0;
      if (nextSlaughter <= 0) {
        delete mergedOrders.allowZeroYieldSlaughter;
      } else if (previouslyApproved && nextSlaughter <= approvedQty) {
        mergedOrders.allowZeroYieldSlaughter = true;
      } else if (user.isGM && approveZeroYieldSlaughter === true && Object.hasOwn(patch, "orders")) {
        mergedOrders.allowZeroYieldSlaughter = true;
      } else {
        delete mergedOrders.allowZeroYieldSlaughter;
      }
    } else if ((mergedOrders.slaughterQty ?? 0) <= 0) {
      delete mergedOrders.allowZeroYieldSlaughter;
    }
    let normalized;
    try {
      normalized = normalizeLivestockOperation({ ...op, ...patch, orders: mergedOrders });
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
  const policy = buildingFieldPolicy(holding, user);
  if (!policy) unavailable();
  requireBuilding(building);
  const args = command.args;
  const fields = ["operationId"];
  if (command.action === "configure") {
    exactFields(args, [...fields, "patch"]);
    const targetOp = building.production.operations.find((row) => row.id === args.operationId);
    const zeroYield = zeroYieldSlaughterConfirmationItem(targetOp, args.patch, user);
    if (zeroYield) {
      applyOperationSettings({ ...context, building: structuredClone(building) }, args.operationId, args.patch, { approveZeroYieldSlaughter: false });
      const prompt = confirmation(command, zeroYield);
      if (prompt) return prompt;
    }
    return { targets: applyOperationSettings(context, args.operationId, args.patch, { approveZeroYieldSlaughter: Boolean(zeroYield) }) };
  }
  const op = building.production.operations.find((row) => row.id === args?.operationId);
  if (!op) unavailable();
  const target = { sourceId: building.id, functionId: productionOperationFunctionId(op) };
  requireTarget(holding, user, target.sourceId, target.functionId);
  if (!policy.productionActions[op.kind].includes(command.action)) reject("Недопустимое действие операции.");
  const targets = [target];
  const currentQd = Number(holding.gm?.calendaria?.lastQd ?? 0);
  if (op.kind === "livestock") return livestockCommand(context, op, target, seasonAtQd(currentQd + 1).seasonKey);
  if (command.action === "setCraftMode") {
    exactFields(args, [...fields, "mode", "runLimit"]);
    const mode = choice(args.mode, ["continuous", "runLimit", "drainOnly", "paused"], "mode");
    if (mode !== "runLimit" && Object.hasOwn(args, "runLimit")) reject("Лимит задаётся только для ограниченного выпуска.");
    Object.assign(op, { enabled: mode !== "paused", drainOnly: mode === "drainOnly",
      runLimit: mode === "runLimit" ? whole(args.runLimit, "runLimit", 1) : null });
  } else if (command.action === "startSowing") {
    exactFields(args, fields);
    const crop = op.crops.find((row) => row.id === op.cropId);
    const { seasonId, yearKey } = seasonAtQd(currentQd + 1);
    if (op.phase !== "empty") reject("Посев уже начат или урожай ещё не убран.");
    if (!op.enabled) reject("Работа приостановлена.");
    if (!buildingProductionStatus(holding, building).operational) reject("Здание сейчас не работает.");
    if (financeBuildingFunctionBlockState({ finance: holding.finance, buildingId: building.id, functionId: target.functionId }).blocked) {
      reject("Не оплачено содержание.");
    }
    if (!crop.sowingSeasons.includes(seasonId)) reject("Сейчас неподходящий сезон для посева.");
    if (op.harvestYearKey === yearKey && op.harvestsThisYear >= crop.annualHarvestLimit) reject("Годовой сбор уже завершён.");
    const started = startAgricultureSowing(holding, op, crop, { acceptPayment: ({ receipt }) => {
      for (const lot of receipt.refundableInputs) {
        requireTarget(holding, user, lot.sourceRoomId);
        if (lot.sourceRoomId !== "outdoors") targets.push({ sourceId: lot.sourceRoomId });
      }
      return true;
    } });
    if (!started) reject("На складе не хватает доступных семян.");
  } else {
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
    const inputs = active.flatMap((batch) => batch.inputReceipt.refundableInputs);
    const refunds = cancellation.refunds.map((row) => {
      const names = new Set(inputs.filter((lot) => lot.resourceId === row.resourceId && lot.name).map((lot) => lot.name));
      return { ...row, name: names.size === 1 ? [...names][0] : resourceLabel({ resourceId: row.resourceId }) };
    });
    const spentUnits = active.reduce((sum, batch) => sum + progressUnits(batch.workUnitsDone, batch.workQdDone ?? 0, "workUnitsDone"), 0);
    const returned = { cancelled: cancellation.cancelled, refunds, discardedQty: cancellation.discardedQty,
      consumedFuelQty: active.reduce((sum, batch) => sum + batch.inputReceipt.fuelConsumedOnStart.reduce((qty, lot) => qty + lot.qty, 0), 0),
      spentWorkQd: Number((spentUnits / WORK_UNITS_PER_QD).toFixed(2)) };
    const prompt = confirmation(command, returned);
    if (prompt) return prompt;
    holding.storage = cancellation.holding.storage;
    op.activeBatches = cancellation.operation.activeBatches;
    appendStorageLogEntries(holding, cancellation.refunds.map((refund) => ({ ...refund, ...target,
      visibility: building.visibility === "gm" || op.visibility === "gm" ? "gm" : "public",
      kind: "production", source: "Возврат из партии", operationId: command.operationId })));
  }
  return { targets };
}
