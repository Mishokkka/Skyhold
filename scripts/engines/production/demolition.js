import { liveLivestockResourceId, resourceLabel } from "../../core/resources.js";
import { applyBuildingDemolition, canReadBuildingLaborWithdrawal, planBuildingDemolition } from "../../data/building-demolition.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { canReadResident, productionOperationFunctionId } from "../../data/access-guard.js";
import { appendStorageLogEntries } from "../../data/storage-log.js";
import { transportCargoReservations } from "../../data/transport/state.js";
import { livestockHeadcount } from "../economy/livestock.js";
import { serviceFuelBlockReason } from "../economy/building-service.js";
import { buildingProductionOperations, canReadWorkTarget } from "./building-queries.js";
import { cancelAllCraftBatches } from "./craft.js";
import { storeProductionOutput } from "./storage.js";

function roomReadable(holding, roomId, user) {
  if (!roomId || roomId === "outdoors") return true;
  return canReadWorkTarget(holding, { sourceId: roomId }, user);
}

function hasHiddenOperationImpact(holding, building, op) {
  if (op.enabled !== false) return true;
  if (op.activeBatches?.length) return true;
  if (op.kind === "agriculture" && op.phase !== "empty") return true;
  if (op.kind === "livestock" && livestockHeadcount(op.herd) > 0) return true;
  const functionId = productionOperationFunctionId(op);
  if (op.kind === "service" && Boolean(serviceFuelBlockReason(building.serviceState, functionId))) return true;
  return (holding?.finance?.obligations ?? []).some((row) => String(row?.sourceId ?? "") === String(building.id)
    && String(row?.functionId ?? "") === functionId);
}

function refundCraft(holding, op, buildingId, currentQd) {
  return cancelAllCraftBatches(holding, op, { currentQd }, { storeOutput: storeProductionOutput,
    canUseRoom: (_holding, room) => String(room.id) !== String(buildingId) });
}

export function planBuildingDemolitionV74(holding, buildingId, { transportState, user, currentQd = holding.gm?.calendaria?.lastQd ?? 0,
  craftDisposition = "return", herdDisposition } = {}) {
  const base = planBuildingDemolition(holding, buildingId, transportState);
  if (!base || base.building.production?.version !== 2) return null;
  const operations = buildingProductionOperations(base.building);
  const source = (op) => ({ sourceId: buildingId, functionId: productionOperationFunctionId(op) });
  if (!["return", "discard"].includes(craftDisposition)) throw new TypeError("Invalid craft disposition");
  const affectedRooms = new Set();
  const hiddenRooms = new Set();
  const references = (value) => Boolean(value && [base.building.id, base.building.name].includes(value));
  const residents = (holding.people?.list ?? []).filter((person) => person.homeBuildingId === buildingId
    || references(person.home) || references(person.workAssignment));
  const dependents = (holding.buildings?.list ?? []).filter((candidate) => candidate !== base.building).flatMap((candidate) => {
    const buildingRequirements = [...(candidate.requiredBuildingIds ?? []), ...(candidate.requiredAnyBuildingIds ?? [])];
    const shell = buildingRequirements.some((id) => references(id) || id === base.building.templateId) ? [{ sourceId: candidate.id }] : [];
    const dependentOperations = buildingProductionOperations(candidate).filter((op) => [...(op.prerequisites ?? []), ...(op.prerequisitesAny ?? [])]
      .some(({ buildingId: id }) => id === buildingId || id === base.building.templateId));
    return [...shell, ...dependentOperations.map((op) => ({ sourceId: candidate.id, functionId: productionOperationFunctionId(op) }))];
  });
  const roomLinks = (holding.buildings?.list ?? []).filter((candidate) => candidate !== base.building)
    .flatMap((candidate) => buildingProductionOperations(candidate).filter((op) => op.preferredRoomId === buildingId)
      .map((op) => ({ sourceId: candidate.id, functionId: productionOperationFunctionId(op) })));
  const resourcesById = new Set(base.resources.map((row) => row.id));
  const reservations = transportCargoReservations(holding).filter((lot) => resourcesById.has(lot.rowId ?? lot.storageRowId));
  for (const op of operations) {
    const targetRooms = user === undefined || canReadWorkTarget(holding, source(op), user) ? affectedRooms : hiddenRooms;
    if (op.preferredRoomId) targetRooms.add(op.preferredRoomId);
    for (const batch of op.activeBatches ?? []) {
      for (const lot of [...(batch.inputReceipt?.refundableInputs ?? []), ...(batch.inputReceipt?.fuelConsumedOnStart ?? [])]) {
        if (lot.sourceRoomId) targetRooms.add(lot.sourceRoomId);
      }
    }
  }
  const blockedForUser = () => user !== undefined && (!canReadWorkTarget(holding, { sourceId: buildingId }, user)
    || !canReadBuildingLaborWithdrawal(holding, base.labor, user)
    || operations.some((op) => !canReadWorkTarget(holding, source(op), user)
      && hasHiddenOperationImpact(holding, base.building, op))
    || residents.some((person) => !canReadResident(person, user))
    || [...dependents, ...roomLinks].some((target) => !canReadWorkTarget(holding, target, user))
    || reservations.some((row) => !canReadWorkTarget(holding, row, user))
    || [...base.resources, ...base.items].some((row) => !canReadWorkTarget(holding, row, user))
    || [...affectedRooms, ...hiddenRooms].some((roomId) => !roomReadable(holding, roomId, user)));
  if (blockedForUser()) return { ok: false, blocked: true };
  let draft = structuredClone(holding);
  const craft = operations.filter((op) => op.kind === "craft" && op.activeBatches?.length).map((op) => {
    const row = { ...source(op), activeBatches: op.activeBatches.map((batch) => batch.batchId), disposition: craftDisposition,
      consumedFuelQty: op.activeBatches.flatMap((batch) => batch.inputReceipt.fuelConsumedOnStart).reduce((sum, lot) => sum + lot.qty, 0) };
    if (craftDisposition === "discard") return { ...row, discardedQty: op.activeBatches
      .flatMap((batch) => batch.inputReceipt.refundableInputs).reduce((sum, lot) => sum + lot.qty, 0) };
    const cancellation = refundCraft(draft, op, buildingId, currentQd);
    draft = cancellation.holding;
    for (const refund of cancellation.refunds) if (refund.roomId) affectedRooms.add(refund.roomId);
    return { ...row, returned: cancellation.refunds, discardedQty: cancellation.discardedQty };
  });
  if (blockedForUser()) return { ok: false, blocked: true };
  const crops = operations.filter((op) => op.kind === "agriculture" && op.phase !== "empty").map((op) => {
    const activeCrop = (op.crops ?? []).find((crop) => crop.id === op.cropId) ?? op.crops?.[0];
    const expectedQty = op.harvestTotalQty || activeCrop?.outputQty || 0;
    const lostQty = Math.max(0, expectedQty - (op.harvestedQty ?? 0));
    return { ...source(op), cropId: op.cropId, phase: op.phase, expectedQty, lostQty };
  });
  const herds = operations.filter((op) => op.kind === "livestock" && livestockHeadcount(op.herd))
    .map((op) => ({ ...source(op), headcount: livestockHeadcount(op.herd), herd: structuredClone(op.herd), disposition: herdDisposition ?? null,
      ...(herdDisposition === "release" ? { resourceId: liveLivestockResourceId(op.speciesId), releasedAdults: op.herd.adults,
        lostYoung: op.herd.young.length, lostYoungHeads: livestockHeadcount(op.herd) - op.herd.adults } : {}) }));
  if (herds.some((row) => row.releasedAdults && !row.resourceId)) return { ok: false };
  const requiresHerdDecision = Boolean(herds.length && !herdDisposition);
  const affected = { rooms: [...affectedRooms], residents: residents.map((person) => person.id), dependents, roomLinks };
  const shipping = [...base.confirmed].map(([orderId, lots]) => [orderId, [...lots]]);
  const token = stableDataHash([base.token, currentQd, craft, crops, herds, shipping, reservations, affected]);
  const effect = { craft, crops, herds, requiresHerdDecision, affected, reservations, token, currentQd };
  if (user !== undefined && !user?.isGM) {
    return { ok: true, buildingId: base.building.id, buildingName: base.building.name, resources: base.resources, items: base.items,
      confirmed: base.confirmed, expired: base.expired, spoiledQty: base.spoiledQty, labor: base.labor, laborTrims: base.laborTrims,
      locks: base.locks, ...effect };
  }
  return { ...base, ok: true, ...effect };
}

export function applyBuildingDemolitionV74(holding, plan, operationId) {
  if (!plan.ok || plan.requiresHerdDecision) throw new TypeError("Demolition needs a complete plan");
  const refunds = [];
  for (const row of plan.craft) {
    if (row.disposition !== "return") continue;
    const op = buildingProductionOperations(plan.building).find((candidate) => productionOperationFunctionId(candidate) === row.functionId);
    const cancellation = refundCraft(holding, op, plan.building.id, plan.currentQd);
    // Keep base planner's resource and batch identities for transport/spoilage resolution.
    const sourceRows = new Set(plan.resources.map((resource) => resource.id));
    holding.storage.resources = cancellation.holding.storage.resources.map((resource) => sourceRows.has(resource.id)
      ? plan.resources.find((source) => source.id === resource.id) : resource);
    refunds.push(...cancellation.refunds.map((refund) => ({ ...refund, sourceId: row.sourceId, functionId: row.functionId,
      visibility: plan.building.visibility === "gm" || op.visibility === "gm" ? "gm" : "public",
      kind: "production", source: "Возврат из партии при сносе", operationId })));
  }
  const applied = applyBuildingDemolition(holding, plan, { confirmed: true, operationId });
  if (!applied.ok) return applied;
  for (const { releasedAdults, resourceId, sourceId, functionId } of plan.herds) {
    if (!releasedAdults) continue;
    storeProductionOutput(holding, { resourceId, roomId: "outdoors" }, releasedAdults);
    const op = buildingProductionOperations(plan.building).find((row) => productionOperationFunctionId(row) === functionId);
    refunds.push({ sourceId, functionId, operationId, resourceId, name: resourceLabel(resourceId), qty: releasedAdults,
      visibility: plan.building.visibility === "gm" || op.visibility === "gm" ? "gm" : "public",
      kind: "production", roomId: "outdoors", source: "Выпуск скота при сносе" });
  }
  for (const person of holding.people?.list ?? []) {
    if (person.homeBuildingId === plan.building.id) {
      person.homeBuildingId = "";
      person.home = "";
    }
  }
  for (const link of plan.affected.roomLinks) {
    const building = holding.buildings.list.find((candidate) => candidate.id === link.sourceId);
    const op = buildingProductionOperations(building).find((candidate) => productionOperationFunctionId(candidate) === link.functionId);
    op.preferredRoomId = "outdoors";
  }
  if (refunds.length) appendStorageLogEntries(holding, refunds);
  return applied;
}
