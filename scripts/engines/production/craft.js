import { availableResourceBatchInventory, resourceBatchAgeDelayQd, resourceBatchInventory, resourceBatchTotal } from "../../core/resource-batches.js";
import { fifoSort } from "../../core/resource-batch-data.js";
import { storageResourceId, storageShelfLifeForRow } from "../../core/resources.js";
import { storageExpiresInQd } from "../economy/perishable-storage.js";
import { normalizeStorageRoomId } from "../storage/capacity.js";
import { buildingProductionStatus, isAvailableProductionStorageRoom } from "./building-queries.js";

import { normalizeCraftOperation, craftError as say, craftWhole as whole, craftText as text, recipeSnapshot, inputReceipt } from "./craft-normalizer.js";

export { normalizeCraftOperation };

const GENERAL_ROOM = "outdoors";
const customResourceName = (value) => String(value ?? "").trim().toLowerCase();

export function reserveProductionInputs(holding, recipe, excludedLotIds = new Set(), expiresIn = storageExpiresInQd) {
  excludedLotIds = excludedLotIds instanceof Set ? excludedLotIds : new Set(excludedLotIds);
  const required = new Set([...recipe.inputs, ...recipe.fuel].map((row) => row.resourceId));
  const candidates = (holding.storage?.resources ?? []).flatMap((row) => {
    const resourceId = storageResourceId(row);
    if (!required.has(resourceId)) return [];
    return availableResourceBatchInventory(row, holding, { compact: false })
      .filter((lot) => !excludedLotIds.has(lot.id))
      .filter((lot) => expiresIn(holding, row, lot.ageQd) > 0)
      .map((lot) => ({ row, lot, resourceId, available: lot.qty }));
  }).sort((left, right) => fifoSort(left.lot, right.lot));
  const debits = new Map();
  const reserve = (demands) => {
    const receipt = [];
    for (const demand of demands) {
      let remaining = demand.qty;
      for (const candidate of candidates) {
        if (candidate.resourceId !== demand.resourceId || !candidate.available) continue;
        if (demand.resourceId === "custom" && customResourceName(candidate.row.name) !== customResourceName(demand.name)) continue;
        const qty = Math.min(remaining, candidate.available);
        const { row, lot, resourceId } = candidate;
        const sourceRoomId = normalizeStorageRoomId(row.roomId ?? row.storageRoomId);
        const ageDelayQd = resourceBatchAgeDelayQd(holding, lot);
        receipt.push({ resourceId, name: row.name || demand.name, qty, lotId: lot.id, sourceRoomId,
          originalAgeQd: lot.ageQd, ...(ageDelayQd ? { ageDelayQd } : {}), shelfLifeQd: storageShelfLifeForRow(row) });
        if (!debits.has(row)) debits.set(row, new Map());
        const lots = debits.get(row);
        lots.set(lot.id, (lots.get(lot.id) ?? 0) + qty);
        candidate.available -= qty;
        remaining -= qty;
        if (!remaining) break;
      }
      if (remaining) return null;
    }
    return receipt;
  };
  const refundableInputs = reserve(recipe.inputs);
  const fuelConsumedOnStart = refundableInputs && reserve(recipe.fuel);
  if (!fuelConsumedOnStart) return null;
  return { receipt: inputReceipt({ refundableInputs, fuelConsumedOnStart }), debits };
}

export function debitProductionInputs(debits) {
  for (const [row, amounts] of debits) {
    row.batches = resourceBatchInventory(row, { compact: false })
      .map((lot) => ({ ...lot, qty: lot.qty - (amounts.get(lot.id) ?? 0) })).filter((lot) => lot.qty > 0);
    row.qty = resourceBatchTotal(row.batches);
  }
}

export function productionOutputRoom(holding, requested, { user, canUseRoom } = {}) {
  if (requested === GENERAL_ROOM) return GENERAL_ROOM;
  const room = (holding.buildings?.list ?? []).find((building) => String(building.id) === requested);
  if (!isAvailableProductionStorageRoom(holding, room, user) || canUseRoom?.(holding, room) === false) return GENERAL_ROOM;
  return requested;
}

function store(holding, resource, ageQd, roomId, deps, lotId) {
  if (typeof deps.storeOutput !== "function") throw say("storeOutput dependency");
  const batch = { qty: resource.qty, ageQd, ...(lotId ? { id: lotId } : {}) };
  return deps.storeOutput(holding, { ...resource, roomId, batches: [batch] }, resource.qty);
}

export function advanceCraftOperation(holding, building, raw, options, deps = {}) {
  return stepCraftOperation(structuredClone(holding), building, raw, options, deps);
}

export function stepCraftOperation(draft, building, raw, { currentQd, reservationQd = currentQd, workQd = 0, excludedLotIds = [], funded = true }, deps = {}) {
  whole(currentQd, "currentQd");
  if (whole(reservationQd, "reservationQd") > currentQd) throw say("batch clock");
  whole(workQd, "workQd");
  const operation = normalizeCraftOperation(raw);
  const excluded = excludedLotIds instanceof Set ? excludedLotIds : new Set(excludedLotIds);
  const results = { holding: draft, operation, started: [], completed: [], spoiled: [], workQdUsed: 0 };
  const working = funded && operation.enabled && buildingProductionStatus(draft, building).operational;
  const usedIds = new Set(operation.activeBatches.map((batch) => batch.batchId));
  const expiresIn = deps.expiresIn ?? storageExpiresInQd;

  const settle = (batch) => {
    if (batch.finishedAtQd === null) return false;
    const ageQd = currentQd - batch.finishedAtQd - batch.recipeSnapshot.agingQd;
    if (ageQd < 0) return false;
    const { shelfLifeQd, outputs } = batch.recipeSnapshot;
    if (shelfLifeQd !== null && ageQd >= shelfLifeQd) results.spoiled.push(batch.batchId);
    else {
      const user = deps.user ?? { isGM: building.visibility === "gm" || operation.visibility === "gm" };
      const roomId = productionOutputRoom(draft, operation.preferredRoomId, { ...deps, user });
      for (const row of outputs) store(draft, { ...row, shelfLifeQd }, ageQd, roomId, deps);
      results.completed.push(batch.batchId);
    }
    return true;
  };

  if (operation.activeBatches.some((batch) => (batch.finishedAtQd ?? batch.startedAtQd) > currentQd)) throw say("batch clock");
  operation.activeBatches = operation.activeBatches.filter((batch) => !settle(batch));
  if (!working) return results;

  while (workQd > 0) {
    let batch = operation.activeBatches.find((entry) => entry.finishedAtQd === null);
    if (!batch) {
      if (operation.drainOnly || operation.runLimit === 0) break;
      const reservation = reserveProductionInputs(draft, operation.recipe, excluded, expiresIn);
      if (!reservation) break;
      let ordinal = results.started.length + 1;
      while (usedIds.has(`${operation.id}:${currentQd}:${ordinal}`)) ordinal++;
      const batchId = `${operation.id}:${currentQd}:${ordinal}`;
      batch = { batchId, startedAtQd: reservationQd, recipeSnapshot: recipeSnapshot(operation.recipe),
        inputReceipt: reservation.receipt, workQdDone: 0, finishedAtQd: null };
      debitProductionInputs(reservation.debits);
      deps.onConsume?.(reservation.receipt);
      if (operation.runLimit !== null) operation.runLimit--;
      usedIds.add(batchId);
      operation.activeBatches.push(batch);
      results.started.push(batchId);
    }
    const used = Math.min(workQd, batch.recipeSnapshot.workQdTotal - batch.workQdDone);
    workQd -= used;
    results.workQdUsed += used;
    batch.workQdDone += used;
    if (batch.workQdDone < batch.recipeSnapshot.workQdTotal) continue;
    batch.finishedAtQd = currentQd;
    if (settle(batch)) operation.activeBatches = operation.activeBatches.filter((entry) => entry !== batch);
  }
  return results;
}

function cancelBatches(holding, raw, batchId, { currentQd }, deps) {
  whole(currentQd, "currentQd");
  const operation = normalizeCraftOperation(raw);
  const selected = operation.activeBatches.filter((batch) => batchId === null || batch.batchId === batchId);
  if (batchId !== null && !selected.length) return { ok: false, reason: "batchNotFound" };
  const draft = structuredClone(holding);
  const refunds = [];
  let discardedQty = 0;
  const expiresIn = deps.expiresIn ?? storageExpiresInQd;
  const placements = selected.flatMap((batch) => {
    const elapsed = currentQd - batch.startedAtQd;
    if (elapsed < 0 || (batch.finishedAtQd ?? 0) > currentQd) throw say("batch clock");
    return batch.inputReceipt.refundableInputs.map((lot) => {
      const ageQd = whole(lot.originalAgeQd + Math.max(0, elapsed - (lot.ageDelayQd ?? 0)), "refund ageQd");
      const roomId = productionOutputRoom(draft, lot.sourceRoomId, deps);
      const { resourceId, name, qty, shelfLifeQd } = lot;
      return { ageQd, roomId, lotId: lot.lotId, resource: { resourceId, name, qty, shelfLifeQd } };
    });
  });
  for (const { resource, roomId, ageQd, lotId } of placements) {
    if (expiresIn(draft, { ...resource, roomId }, ageQd) <= 0) discardedQty += resource.qty;
    else {
      const placed = store(draft, resource, ageQd, roomId, deps, lotId);
      if (Array.isArray(placed)) {
        for (const entry of placed) {
          if (entry.qty > 0) refunds.push({ resourceId: resource.resourceId, qty: entry.qty, roomId: entry.roomId });
          discardedQty += entry.spoiledQty ?? 0;
        }
      } else refunds.push({ resourceId: resource.resourceId, qty: resource.qty, roomId });
    }
  }
  const cancelled = new Set(selected.map((batch) => batch.batchId));
  operation.activeBatches = operation.activeBatches.filter((batch) => !cancelled.has(batch.batchId));
  return { ok: true, holding: draft, operation, cancelled: [...cancelled], refunds, discardedQty };
}

export function cancelCraftBatch(holding, operation, batchId, options, deps = {}) {
  return cancelBatches(holding, operation, text(batchId, "batchId"), options, deps);
}

export function cancelAllCraftBatches(holding, operation, options, deps = {}) {
  return cancelBatches(holding, operation, null, options, deps);
}
