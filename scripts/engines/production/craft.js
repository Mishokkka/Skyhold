import { applyMoraleYield } from "./morale-yield.js";
import { workBudget, WORK_UNITS_PER_QD } from "./effective-work.js";
import { availableResourceBatchInventory, resourceBatchAgeDelayQd, resourceBatchInventory, resourceBatchTotal } from "../../core/resource-batches.js";
import { fifoSort } from "../../core/resource-batch-data.js";
import { resourceDef, storageResourceId, storageShelfLifeForRow } from "../../core/resources.js";
import { resourceMatchesMaterialGroup } from "../../core/material-groups.js";
import { storageExpiresInQd } from "../economy/perishable-storage.js";
import { politicsRuntimeEffects, politicsProductionOutcome, politicsProductionBonus } from "../politics/runtime-effects.js";
import { normalizeStorageRoomId } from "../storage/capacity.js";
import { buildingProductionStatus, isAvailableProductionStorageRoom } from "./building-queries.js";

import { normalizeCraftOperation, craftError as say, craftWhole as whole, craftText as text, recipeSnapshot, inputReceipt } from "./craft-normalizer.js";

export { normalizeCraftOperation };

const GENERAL_ROOM = "outdoors";
const customResourceName = (value) => String(value ?? "").trim().toLowerCase();

const ROW_META_STRINGS = Object.freeze(["img", "itemUuid", "itemId", "itemType", "cost", "notes", "foodType", "categoryTag", "visibility"]);
const ROW_META_BOOLS = Object.freeze(["forSale", "noAutoConsume", "foodEdible"]);

function captureRowMeta(row) {
  const meta = {};
  for (const key of ROW_META_STRINGS) if (typeof row?.[key] === "string" && row[key]) meta[key] = row[key];
  for (const key of ROW_META_BOOLS) if (row?.[key] === true) meta[key] = true;
  if (Number.isSafeInteger(row?.shelfLifeQd) && row.shelfLifeQd > 0) meta.shelfLifeQd = row.shelfLifeQd;
  return Object.keys(meta).length ? meta : undefined;
}

export function reserveProductionInputs(holding, recipe, excludedLotIds = new Set(), expiresIn = storageExpiresInQd) {
  excludedLotIds = excludedLotIds instanceof Set ? excludedLotIds : new Set(excludedLotIds);
  const required = new Set([...recipe.inputs, ...recipe.fuel].map((row) => row.resourceId));
  const grouped = (demand) => demand.resourceId.startsWith("group:");
  const groups = [...required].filter((id) => id.startsWith("group:"));
  const candidates = (holding.storage?.resources ?? []).flatMap((row) => {
    const resourceId = storageResourceId(row);
    const definition = resourceDef(resourceId);
    const matches = row.noAutoConsume !== true && definition?.noAutoConsume !== true
      ? groups.filter((id) => resourceMatchesMaterialGroup(row, id.slice(6), definition)) : [];
    if (!required.has(resourceId) && !matches.length) return [];
    return availableResourceBatchInventory(row, holding, { compact: false })
      .filter((lot) => !excludedLotIds.has(lot.id))
      .filter((lot) => expiresIn(holding, row, lot.ageQd) > 0)
      .map((lot) => ({ row, lot, resourceId, matches, available: lot.qty }));
  }).sort((left, right) => fifoSort(left.lot, right.lot));
  const debits = new Map();
  const reserve = (demands, targetDebits = debits, pool = candidates) => {
    const receipt = [];
    for (const demand of demands) {
      let remaining = demand.qty;
      for (const candidate of pool) {
        if (!candidate.available || (candidate.resourceId !== demand.resourceId && !candidate.matches.includes(demand.resourceId))) continue;
        if (demand.resourceId === "custom" && customResourceName(candidate.row.name) !== customResourceName(demand.name)) continue;
        const qty = Math.min(remaining, candidate.available);
        const { row, lot, resourceId } = candidate;
        const sourceRoomId = normalizeStorageRoomId(row.roomId ?? row.storageRoomId);
        const ageDelayQd = resourceBatchAgeDelayQd(holding, lot);
        const meta = captureRowMeta(row);
        receipt.push({ resourceId, name: row.name || demand.name, qty, lotId: lot.id, sourceRoomId,
          originalAgeQd: lot.ageQd, ...(ageDelayQd ? { ageDelayQd } : {}), shelfLifeQd: storageShelfLifeForRow(row),
          ...(meta ? { meta } : {}) });
        if (!targetDebits.has(row)) targetDebits.set(row, new Map());
        const lots = targetDebits.get(row);
        lots.set(lot.id, (lots.get(lot.id) ?? 0) + qty);
        candidate.available -= qty;
        remaining -= qty;
        if (!remaining) break;
      }
      if (remaining) return null;
    }
    return receipt;
  };
  const exact = (row) => !grouped(row);
  const fuelRows = recipe.fuel ?? [];
  const fuelOr = recipe.fuelMode === "or" && fuelRows.length > 1;
  const refundableInputs = reserve(groups.length ? recipe.inputs.filter(exact) : recipe.inputs);
  if (!refundableInputs) return null;
  if (groups.length) {
    const groupedInputs = reserve(recipe.inputs.filter(grouped));
    if (!groupedInputs) return null;
    refundableInputs.push(...groupedInputs);
  }
  let fuelConsumedOnStart;
  if (fuelOr) {
    fuelConsumedOnStart = null;
    for (const option of fuelRows) {
      const trialPool = candidates.map((candidate) => ({ ...candidate }));
      const trialDebits = new Map();
      const trialReceipt = reserve([option], trialDebits, trialPool);
      if (!trialReceipt) continue;
      for (let i = 0; i < candidates.length; i++) candidates[i].available = trialPool[i].available;
      for (const [row, lots] of trialDebits) {
        if (!debits.has(row)) debits.set(row, new Map());
        const target = debits.get(row);
        for (const [lotId, qty] of lots) target.set(lotId, (target.get(lotId) ?? 0) + qty);
      }
      fuelConsumedOnStart = trialReceipt;
      break;
    }
    if (!fuelConsumedOnStart) return null;
  } else {
    fuelConsumedOnStart = reserve(groups.length ? fuelRows.filter(exact) : fuelRows);
    if (!fuelConsumedOnStart) return null;
    if (groups.length) {
      const groupedFuel = reserve(fuelRows.filter(grouped));
      if (!groupedFuel) return null;
      fuelConsumedOnStart.push(...groupedFuel);
    }
  }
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
  const place = lotId ? deps.storeRefund ?? deps.storeOutput : deps.storeOutput;
  if (typeof place !== "function") throw say("storeOutput dependency");
  const batch = { qty: resource.qty, ageQd, ...(lotId ? { id: lotId } : {}) };
  return place(holding, { ...resource, roomId, batches: [batch] }, resource.qty);
}

function outputKey(row) {
  return row.resourceId === "custom" ? `custom:${customResourceName(row.name)}` : row.resourceId;
}

function bonusOutput(operation, row, percent) {
  const key = outputKey(row);
  const remainder = operation.productionBonusRemainder ??= {};
  const bonus = politicsProductionBonus(row.qty, percent, remainder[key]);
  if (bonus.remainderUnits) remainder[key] = bonus.remainderUnits;
  else {
    delete remainder[key];
    if (!Object.keys(remainder).length) delete operation.productionBonusRemainder;
  }
  return bonus.total;
}

function refundInputs(draft, batch, currentQd, deps, lost = 1, base = 1) {
  const elapsed = currentQd - batch.startedAtQd;
  if (elapsed < 0 || (batch.finishedAtQd ?? 0) > currentQd) throw say("batch clock");
  const expiresIn = deps.expiresIn ?? storageExpiresInQd;
  const refunds = [], spoiledRefunds = [];
  const remainingByResource = new Map();
  const lotKey = (lot) => lot.resourceId === "custom" ? `custom:${customResourceName(lot.name)}` : lot.resourceId;
  for (const lot of batch.inputReceipt.refundableInputs) {
    const key = lotKey(lot);
    remainingByResource.set(key, (remainingByResource.get(key) ?? 0) + lot.qty);
  }
  for (const [key, total] of remainingByResource) remainingByResource.set(key, Math.floor(total * lost / base));
  for (const lot of batch.inputReceipt.refundableInputs) {
    const key = lotKey(lot);
    const remaining = remainingByResource.get(key) ?? 0;
    const qty = Math.min(lot.qty, remaining);
    if (!qty) continue;
    remainingByResource.set(key, remaining - qty);
    const ageQd = whole(lot.originalAgeQd + Math.max(0, elapsed - (lot.ageDelayQd ?? 0)), "refund ageQd");
    const roomId = productionOutputRoom(draft, lot.sourceRoomId, deps);
    const { resourceId, name, shelfLifeQd, meta } = lot;
    const rowShelfLifeQd = meta?.shelfLifeQd ?? (resourceId === "custom" ? shelfLifeQd : 0);
    const resource = { ...(meta ?? {}), resourceId, name, qty, ...(rowShelfLifeQd ? { shelfLifeQd: rowShelfLifeQd } : {}) };
    const details = { resourceId, name, ageQd, lotId: lot.lotId, sourceRoomId: lot.sourceRoomId };
    if (expiresIn(draft, { ...resource, shelfLifeQd, roomId }, ageQd) <= 0) {
      spoiledRefunds.push({ ...details, roomId, qty });
      continue;
    }
    const placed = store(draft, resource, ageQd, roomId, deps, lot.lotId);
    for (const entry of Array.isArray(placed) ? placed : [{ roomId, qty }]) {
      if (entry.qty > 0) refunds.push({ ...details, roomId: entry.roomId, qty: entry.qty });
      if (entry.spoiledQty > 0) spoiledRefunds.push({ ...details, roomId: entry.roomId, qty: entry.spoiledQty });
    }
  }
  return { refunds, spoiledRefunds };
}

export function advanceCraftOperation(holding, building, raw, options, deps = {}) {
  return stepCraftOperation(structuredClone(holding), building, raw, options, deps);
}

export function stepCraftOperation(draft, building, raw, { currentQd, reservationQd = currentQd, workQd = 0, workSlots, excludedLotIds = [], funded = true }, deps = {}) {
  whole(currentQd, "currentQd");
  if (whole(reservationQd, "reservationQd") > currentQd) throw say("batch clock");
  whole(workQd, "workQd");
  const operation = normalizeCraftOperation(raw);
  const excluded = excludedLotIds instanceof Set ? excludedLotIds : new Set(excludedLotIds);
  const results = { holding: draft, operation, started: [], completed: [], spoiled: [], losses: [] };
  const budget = workBudget(operation, workSlots, workQd, results);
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
      const percent = politicsRuntimeEffects(draft)?.productionPercent ?? 0;
      const outcomes = [];
      let totalBase = 0, totalLost = 0;
      for (const row of outputs) {
        let qty = row.qty;
        if (percent > 0) qty = bonusOutput(operation, row, percent);
        else if (percent < 0) {
          const outcome = politicsProductionOutcome(row.qty, percent, deps.random ?? Math.random);
          outcomes.push({ ...row, ...outcome });
          totalBase += row.qty;
          totalLost += outcome.lost;
          qty = outcome.total;
        }
        qty = applyMoraleYield(draft, operation, outputKey(row), qty);
        if (qty > 0) store(draft, { ...row, qty, shelfLifeQd }, ageQd, roomId, deps);
      }
      if (totalLost) results.losses.push({ batchId: batch.batchId, percent, totalLost, totalBase, outcomes,
        probabilistic: outcomes.some((row) => row.probabilistic),
        ...refundInputs(draft, batch, currentQd, { ...deps, user: { isGM: true } }, totalLost, totalBase) });
      results.completed.push(batch.batchId);
    }
    return true;
  };

  if (operation.activeBatches.some((batch) => (batch.finishedAtQd ?? batch.startedAtQd) > currentQd)) throw say("batch clock");
  operation.activeBatches = operation.activeBatches.filter((batch) => !settle(batch));
  if (!working) return results;

  while (budget.remaining > 0) {
    let batch = operation.activeBatches.find((entry) => entry.finishedAtQd === null);
    if (!batch) {
      if (operation.drainOnly || operation.runLimit === 0) break;
      const reservation = reserveProductionInputs(draft, operation.recipe, excluded, expiresIn);
      if (!reservation) break;
      let ordinal = results.started.length + 1;
      while (usedIds.has(`${operation.id}:${currentQd}:${ordinal}`)) ordinal++;
      const batchId = `${operation.id}:${currentQd}:${ordinal}`;
      batch = { batchId, startedAtQd: reservationQd, recipeSnapshot: recipeSnapshot(operation.recipe),
        inputReceipt: reservation.receipt, workUnitsDone: 0, workQdDone: 0, finishedAtQd: null };
      debitProductionInputs(reservation.debits);
      deps.onConsume?.(reservation.receipt);
      if (operation.runLimit !== null) operation.runLimit--;
      usedIds.add(batchId);
      operation.activeBatches.push(batch);
      results.started.push(batchId);
    }
    const goal = batch.recipeSnapshot.workQdTotal * WORK_UNITS_PER_QD;
    batch.workUnitsDone += budget.spend(goal - batch.workUnitsDone);
    batch.workQdDone = batch.workUnitsDone / WORK_UNITS_PER_QD;
    if (batch.workUnitsDone < goal) continue;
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
  for (const batch of selected) {
    const result = refundInputs(draft, batch, currentQd, deps);
    for (const { resourceId, qty, roomId } of result.refunds) refunds.push({ resourceId, qty, roomId });
    for (const row of result.spoiledRefunds) discardedQty += row.qty;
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
