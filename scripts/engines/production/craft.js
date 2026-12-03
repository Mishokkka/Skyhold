import { availableResourceBatchInventory, resourceBatchAgeQd, resourceBatchInventory, resourceBatchTotal } from "../../core/resource-batches.js";
import { fifoSort } from "../../core/resource-batch-data.js";
import { storageResourceId, storageShelfLifeForRow } from "../../core/resources.js";
import { storageExpiresInQd } from "../economy/perishable-storage.js";
import { normalizeStorageRoomId } from "../storage/capacity.js";
import { buildingProductionStatus, canReadWorkTarget } from "./building-queries.js";

const GENERAL_ROOM = "outdoors";
const say = (field) => new TypeError(`Invalid craft ${field}.`);

function whole(value, field, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw say(field);
  return value;
}

function text(value, field) {
  if (typeof value !== "string" || !value.trim()) throw say(field);
  return value.trim();
}

function rows(value, field) {
  if (!Array.isArray(value)) throw say(field);
  return value;
}

function flag(value, field) {
  if (typeof value !== "boolean") throw say(field);
  return value;
}

const customResourceName = (value) => String(value ?? "").trim().toLowerCase();

function ingredient(row, field) {
  const resourceId = text(row?.resourceId, `${field}.resourceId`);
  const qty = whole(row?.qty, `${field}.qty`, 1);
  const name = resourceId === "custom" ? text(row?.name, `${field}.name`)
    : (row.name ? text(row.name, `${field}.name`) : "");
  return { resourceId, qty, ...(name ? { name } : {}) };
}

function recipeSnapshot(recipe) {
  const outputs = rows(recipe?.outputs, "outputs").map((row) => Object.freeze(ingredient(row, "output")));
  if (!outputs.length) throw say("outputs");
  return Object.freeze({ outputs: Object.freeze(outputs), workQdTotal: whole(recipe.workQdTotal, "workQdTotal", 1),
    agingQd: whole(recipe.agingQd ?? 0, "agingQd"), shelfLifeQd: whole(recipe.shelfLifeQd ?? 0, "shelfLifeQd") || null });
}

function inputReceipt(receipt) {
  const lots = (field) => Object.freeze(rows(receipt?.[field], field).map((row) => Object.freeze({
    ...ingredient(row, field), lotId: text(row?.lotId, "lotId"), sourceRoomId: text(row?.sourceRoomId, "sourceRoomId"),
    originalAgeQd: whole(row?.originalAgeQd, "originalAgeQd"), shelfLifeQd: whole(row?.shelfLifeQd ?? 0, "shelfLifeQd") || null
  })));
  return Object.freeze({ refundableInputs: lots("refundableInputs"), fuelConsumedOnStart: lots("fuelConsumedOnStart") });
}

function normalizeBatch(batch) {
  const snapshot = recipeSnapshot(batch?.recipeSnapshot);
  const startedAtQd = whole(batch?.startedAtQd, "startedAtQd");
  const workQdDone = whole(batch?.workQdDone ?? 0, "workQdDone");
  const finishedAtQd = batch?.finishedAtQd == null ? null : whole(batch.finishedAtQd, "finishedAtQd", startedAtQd);
  if (workQdDone > snapshot.workQdTotal || (workQdDone === snapshot.workQdTotal) !== (finishedAtQd !== null)) throw say("batch progress");
  return { batchId: text(batch?.batchId, "batchId"), startedAtQd, recipeSnapshot: snapshot,
    inputReceipt: inputReceipt(batch?.inputReceipt), workQdDone, finishedAtQd };
}

export function normalizeCraftOperation(raw) {
  if (raw?.kind !== "craft") throw say("kind");
  const visibility = raw.visibility ?? "public";
  if (visibility !== "public" && visibility !== "gm") throw say("visibility");
  const recipe = {
    ...recipeSnapshot(raw.recipe),
    inputs: rows(raw.recipe.inputs ?? [], "inputs").map((row) => ingredient(row, "input")),
    fuel: rows(raw.recipe.fuel ?? [], "fuel").map((row) => ingredient(row, "fuel"))
  };
  const activeBatches = rows(raw.activeBatches ?? [], "activeBatches").map(normalizeBatch);
  if (new Set(activeBatches.map((batch) => batch.batchId)).size !== activeBatches.length) throw say("duplicate batchId");
  return { ...structuredClone(raw), id: text(raw.id, "id"), kind: "craft", enabled: flag(raw.enabled ?? true, "enabled"),
    visibility, recipe, runLimit: raw.runLimit == null ? null : whole(raw.runLimit, "runLimit"),
    drainOnly: flag(raw.drainOnly ?? false, "drainOnly"), activeBatches, preferredRoomId: normalizeStorageRoomId(raw.preferredRoomId) };
}

export function reserveProductionInputs(holding, recipe, excludedLotIds = new Set(), expiresIn = storageExpiresInQd) {
  excludedLotIds = excludedLotIds instanceof Set ? excludedLotIds : new Set(excludedLotIds);
  const required = new Set([...recipe.inputs, ...recipe.fuel].map((row) => row.resourceId));
  const candidates = (holding.storage?.resources ?? []).flatMap((row) => {
    const resourceId = storageResourceId(row);
    if (!required.has(resourceId)) return [];
    return availableResourceBatchInventory(row, holding, { compact: false })
      .filter((lot) => !excludedLotIds.has(lot.id))
      .map((lot) => ({ ...lot, ageQd: resourceBatchAgeQd(holding, lot) }))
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
        receipt.push({ resourceId, name: row.name || demand.name, qty, lotId: lot.id, sourceRoomId,
          originalAgeQd: lot.ageQd, shelfLifeQd: storageShelfLifeForRow(row) });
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
  if (!room || room.functions?.storage !== true || !buildingProductionStatus(holding, room).operational
    || (user !== undefined && !canReadWorkTarget(holding, { sourceId: requested }, user)) || canUseRoom?.(holding, room) === false) return GENERAL_ROOM;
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

export function stepCraftOperation(draft, building, raw, { currentQd, workQd = 0, excludedLotIds = [], funded = true }, deps = {}) {
  whole(currentQd, "currentQd");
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
      const roomId = productionOutputRoom(draft, operation.preferredRoomId, deps);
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
      batch = { batchId, startedAtQd: currentQd, recipeSnapshot: recipeSnapshot(operation.recipe),
        inputReceipt: reservation.receipt, workQdDone: 0, finishedAtQd: null };
      debitProductionInputs(reservation.debits);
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
      const ageQd = whole(lot.originalAgeQd + elapsed, "refund ageQd");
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
