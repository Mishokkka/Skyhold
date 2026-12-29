import { craftSpeedPercent, workBudget, WORK_UNITS_PER_QD } from "./effective-work.js";
import { availableResourceBatchInventory, resourceBatchAgeDelayQd, resourceBatchInventory, resourceBatchTotal } from "../../core/resource-batches.js";
import { fifoSort } from "../../core/resource-batch-data.js";
import { resourceBasePriceCopper, resourceDef, storageResourceId, storageShelfLifeForRow } from "../../core/resources.js";
import { resourceMatchesMaterialGroup } from "../../core/material-groups.js";
import { canReadStorageRow, hiddenStorageRoomIds } from "../../data/access-guard.js";
import { storageExpiresInQd } from "../economy/perishable-storage.js";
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

export function reserveProductionInputs(holding, recipe, excludedLotIds = new Set(), expiresIn = storageExpiresInQd, { canUseRow = null } = {}) {
  excludedLotIds = excludedLotIds instanceof Set ? excludedLotIds : new Set(excludedLotIds);
  const required = new Set([...recipe.inputs, ...recipe.fuel].map((row) => row.resourceId));
  const grouped = (demand) => demand.resourceId.startsWith("group:");
  const groups = [...required].filter((id) => id.startsWith("group:"));
  const candidates = (holding.storage?.resources ?? []).flatMap((row) => {
    if (canUseRow && !canUseRow(row)) return [];
    const resourceId = storageResourceId(row);
    const definition = resourceDef(resourceId);
    const matches = row.noAutoConsume !== true && definition?.noAutoConsume !== true
      ? groups.filter((id) => resourceMatchesMaterialGroup(row, id.slice(6), definition)) : [];
    if (!required.has(resourceId) && !matches.length) return [];
    const basePrice = resourceBasePriceCopper(resourceId);
    const sortPrice = basePrice > 0 ? basePrice : Number.MAX_SAFE_INTEGER;
    const eligibilityKey = `${resourceId}\0${[...matches].sort().join("|")}`;
    return availableResourceBatchInventory(row, holding, { compact: false })
      .filter((lot) => !excludedLotIds.has(lot.id))
      .filter((lot) => expiresIn(holding, row, lot.ageQd) > 0)
      .map((lot) => ({ row, lot, resourceId, sortPrice, matches, eligibilityKey, available: lot.qty }));
  }).sort((left, right) => fifoSort(left.lot, right.lot));
  const debits = new Map();
  const reserve = (demands, targetDebits = debits, pool = candidates, { onlyEligibilityKey = "" } = {}) => {
    const receipt = [];
    for (const demand of demands) {
      let remaining = demand.qty;
      const orderedPool = grouped(demand)
        ? [...pool].sort((left, right) => left.sortPrice - right.sortPrice || fifoSort(left.lot, right.lot))
        : pool;
      for (const candidate of orderedPool) {
        if (!candidate.available || (candidate.resourceId !== demand.resourceId && !candidate.matches.includes(demand.resourceId))) continue;
        if (onlyEligibilityKey && candidate.eligibilityKey !== onlyEligibilityKey) continue;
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
  const reserveGroupedTagged = (taggedDemands, targetDebits, pool) => {
    if (!taggedDemands.length) return { refundableInputs: [], fuelConsumedOnStart: [] };
    // Exact min-cost max-flow over eligibility buckets -> grouped demands:
    // quantity-independent, globally cheapest-first, FIFO tie-broken, never falsely blocks feasible stock.
    const bucketMap = new Map();
    for (const row of [...pool].sort((a, b) => a.sortPrice - b.sortPrice || fifoSort(a.lot, b.lot))) {
      if (row.available <= 0) continue;
      if (!taggedDemands.some(({ demand }) => row.matches.includes(demand.resourceId))) continue;
      const existing = bucketMap.get(row.eligibilityKey);
      if (existing) existing.cap += row.available;
      else bucketMap.set(row.eligibilityKey, {
        key: row.eligibilityKey,
        cap: row.available,
        priceCost: row.sortPrice < Number.MAX_SAFE_INTEGER ? Math.min(row.sortPrice, 1e9) : 1e9,
        matches: row.matches
      });
    }
    const buckets = [...bucketMap.values()];
    const B = buckets.length;
    const D = taggedDemands.length;
    const SRC = 0;
    const SNK = B + D + 1;
    const adj = Array.from({ length: SNK + 1 }, () => []);
    const addEdge = (from, to, cap, cost) => {
      const fwd = { to, rev: adj[to].length, cap, initCap: cap, cost };
      const rev = { to: from, rev: adj[from].length, cap: 0, initCap: 0, cost: -cost };
      adj[from].push(fwd);
      adj[to].push(rev);
      return fwd;
    };
    for (let b = 0; b < B; b++) addEdge(SRC, 1 + b, buckets[b].cap, buckets[b].priceCost * (B + 1) + b);
    const demandEdges = Array.from({ length: D }, () => []);
    let need = 0;
    for (let d = 0; d < D; d++) {
      const qty = taggedDemands[d].demand.qty;
      need += qty;
      addEdge(1 + B + d, SNK, qty, 0);
      for (let b = 0; b < B; b++) {
        if (!buckets[b].matches.includes(taggedDemands[d].demand.resourceId)) continue;
        demandEdges[d].push({ bucketIndex: b, edge: addEdge(1 + b, 1 + B + d, Math.min(buckets[b].cap, qty), 0) });
      }
    }
    let pushed = 0;
    while (pushed < need) {
      const dist = Array(SNK + 1).fill(Infinity);
      const prevNode = Array(SNK + 1).fill(-1);
      const prevEdge = Array(SNK + 1).fill(null);
      const inQueue = Array(SNK + 1).fill(false);
      dist[SRC] = 0;
      const queue = [SRC];
      inQueue[SRC] = true;
      for (let head = 0; head < queue.length; head++) {
        const u = queue[head];
        inQueue[u] = false;
        for (const edge of adj[u]) {
          if (edge.cap <= 0) continue;
          const nextDist = dist[u] + edge.cost;
          if (nextDist < dist[edge.to]) {
            dist[edge.to] = nextDist;
            prevNode[edge.to] = u;
            prevEdge[edge.to] = edge;
            if (!inQueue[edge.to]) {
              inQueue[edge.to] = true;
              queue.push(edge.to);
            }
          }
        }
      }
      if (!Number.isFinite(dist[SNK])) return null;
      let aug = need - pushed;
      for (let v = SNK; v !== SRC; v = prevNode[v]) aug = Math.min(aug, prevEdge[v].cap);
      for (let v = SNK; v !== SRC; v = prevNode[v]) {
        const edge = prevEdge[v];
        edge.cap -= aug;
        adj[v][edge.rev].cap += aug;
      }
      pushed += aug;
    }
    const refundableInputs = [];
    const fuelConsumedOnStart = [];
    for (let d = 0; d < D; d++) {
      const entry = taggedDemands[d];
      for (const { bucketIndex, edge } of demandEdges[d]) {
        const used = edge.initCap - edge.cap;
        if (!used) continue;
        const rows = reserve([{ ...entry.demand, qty: used }], targetDebits, pool, { onlyEligibilityKey: buckets[bucketIndex].key });
        if (!rows) return null;
        if (entry.bucket === "fuel") fuelConsumedOnStart.push(...rows);
        else refundableInputs.push(...rows);
      }
    }
    return { refundableInputs, fuelConsumedOnStart };
  };
  const reserveSet = (inputs, fuel, pool, targetDebits) => {
    const hasGroups = groups.length > 0;
    const refundableInputs = reserve(hasGroups ? inputs.filter(exact) : inputs, targetDebits, pool);
    if (!refundableInputs) return null;
    const fuelConsumedOnStart = reserve(hasGroups ? fuel.filter(exact) : fuel, targetDebits, pool);
    if (!fuelConsumedOnStart) return null;
    if (hasGroups) {
      const groupedDemands = [
        ...inputs.filter(grouped).map((demand) => ({ bucket: "input", demand })),
        ...fuel.filter(grouped).map((demand) => ({ bucket: "fuel", demand }))
      ];
      const groupedResult = reserveGroupedTagged(groupedDemands, targetDebits, pool);
      if (!groupedResult) return null;
      refundableInputs.push(...groupedResult.refundableInputs);
      fuelConsumedOnStart.push(...groupedResult.fuelConsumedOnStart);
    }
    return { refundableInputs, fuelConsumedOnStart };
  };
  const fuelRows = recipe.fuel ?? [];
  const fuelOr = recipe.fuelMode === "or" && fuelRows.length > 1;
  if (fuelOr) {
    for (const option of fuelRows) {
      const trialPool = candidates.map((candidate) => ({ ...candidate }));
      const trialDebits = new Map();
      const trial = reserveSet(recipe.inputs, [option], trialPool, trialDebits);
      if (!trial) continue;
      return { receipt: inputReceipt(trial), debits: trialDebits };
    }
    return null;
  }
  const reserved = reserveSet(recipe.inputs, fuelRows, candidates, debits);
  if (!reserved) return null;
  return { receipt: inputReceipt(reserved), debits };
}

function summarizeReceiptRows(rows = []) {
  const byKey = new Map();
  for (const row of rows) {
    const key = row.resourceId === "custom" ? `custom:${customResourceName(row.name)}` : row.resourceId;
    const existing = byKey.get(key);
    if (existing) existing.qty += row.qty;
    else byKey.set(key, { resourceId: row.resourceId, ...(row.name ? { name: row.name } : {}), qty: row.qty });
  }
  return [...byKey.values()];
}

/** Read-only consumption preview filtered by the viewer's storage-room visibility. */
export function previewNextCraftConsumption(holding, operation, { user = null, excludedLotIds = new Set(), expiresIn = storageExpiresInQd } = {}) {
  const recipe = operation?.recipe;
  if (!holding || !recipe) return { ok: false, inputs: [], fuel: [] };
  const hiddenRooms = user && !user.isGM ? hiddenStorageRoomIds(holding) : null;
  const canUseRow = user ? (row) => canReadStorageRow(holding, row, user, hiddenRooms) : null;
  const reservation = reserveProductionInputs(holding, {
    inputs: recipe.inputs ?? [],
    fuel: recipe.fuel ?? [],
    ...(recipe.fuelMode === "or" ? { fuelMode: "or" } : {})
  }, excludedLotIds, expiresIn, { canUseRow });
  if (!reservation) return { ok: false, inputs: [], fuel: [] };
  return {
    ok: true,
    inputs: summarizeReceiptRows(reservation.receipt.refundableInputs),
    fuel: summarizeReceiptRows(reservation.receipt.fuelConsumedOnStart)
  };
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

function refundInputs(draft, batch, currentQd, deps) {
  const elapsed = currentQd - batch.startedAtQd;
  if (elapsed < 0 || (batch.finishedAtQd ?? 0) > currentQd) throw say("batch clock");
  const expiresIn = deps.expiresIn ?? storageExpiresInQd;
  const refunds = [], spoiledRefunds = [];
  for (const lot of batch.inputReceipt.refundableInputs) {
    const qty = lot.qty;
    if (!qty) continue;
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
  const speedPercent = craftSpeedPercent(draft);
  const results = { holding: draft, operation, started: [], completed: [], spoiled: [], speedPercent };
  const budget = workBudget(operation, workSlots, workQd, results, { speedPercent });
  results.workUnitsAvailable = budget.remaining;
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
      for (const row of outputs) {
        if (row.qty > 0) store(draft, { ...row, shelfLifeQd }, ageQd, roomId, deps);
      }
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
