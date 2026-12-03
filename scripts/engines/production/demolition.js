import { canReadBuildingLaborWithdrawal, planBuildingDemolition } from "../../data/building-demolition.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { productionOperationFunctionId } from "../../data/access-guard.js";
import { livestockHeadcount } from "../economy/livestock.js";
import { buildingProductionOperations, canReadWorkTarget } from "./building-queries.js";
import { cancelAllCraftBatches } from "./craft.js";
import { storeProductionOutput } from "./storage.js";

function roomReadable(holding, roomId, user) {
  if (!roomId || roomId === "outdoors") return true;
  return canReadWorkTarget(holding, { sourceId: roomId }, user);
}

export function planBuildingDemolitionV74(holding, buildingId, { transportState, user, currentQd = holding.gm?.calendaria?.lastQd ?? 0,
  craftDisposition = "return", herdDisposition } = {}) {
  const base = planBuildingDemolition(holding, buildingId, transportState);
  if (!base || base.building.production?.version !== 2) return null;
  const operations = buildingProductionOperations(base.building);
  const source = (op) => ({ sourceId: buildingId, functionId: productionOperationFunctionId(op) });
  if (!["return", "discard"].includes(craftDisposition)) throw new TypeError("Invalid craft disposition");
  const affectedRooms = new Set();
  for (const op of operations) {
    if (op.preferredRoomId) affectedRooms.add(op.preferredRoomId);
    for (const batch of op.activeBatches ?? []) {
      for (const lot of [...(batch.inputReceipt?.refundableInputs ?? []), ...(batch.inputReceipt?.fuelConsumedOnStart ?? [])]) {
        if (lot.sourceRoomId) affectedRooms.add(lot.sourceRoomId);
      }
    }
  }
  const blockedForUser = () => user !== undefined && (!canReadWorkTarget(holding, { sourceId: buildingId }, user)
    || !canReadBuildingLaborWithdrawal(holding, base.labor, user)
    || operations.some((op) => !canReadWorkTarget(holding, source(op), user))
    || [...affectedRooms].some((roomId) => !roomReadable(holding, roomId, user)));
  if (blockedForUser()) return { ok: false, blocked: true };
  let draft = structuredClone(holding);
  const craft = operations.filter((op) => op.kind === "craft" && op.activeBatches?.length).map((op) => {
    const row = { ...source(op), activeBatches: op.activeBatches.map((batch) => batch.batchId), disposition: craftDisposition };
    if (craftDisposition === "discard") return row;
    const cancellation = cancelAllCraftBatches(draft, op, { currentQd }, { storeOutput: storeProductionOutput,
      canUseRoom: (_holding, room) => String(room.id) !== String(buildingId) });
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
    .map((op) => ({ ...source(op), headcount: livestockHeadcount(op.herd), herd: structuredClone(op.herd), disposition: herdDisposition ?? null }));
  const requiresHerdDecision = Boolean(herds.length && !herdDisposition);
  const token = stableDataHash([base.token, currentQd, craft, crops, herds, [...base.confirmed]]);
  if (user !== undefined && !user?.isGM) {
    return { ok: true, buildingId: base.building.id, buildingName: base.building.name, resources: base.resources, items: base.items,
      confirmed: base.confirmed, expired: base.expired, spoiledQty: base.spoiledQty, labor: base.labor, laborTrims: base.laborTrims,
      locks: base.locks, craft, crops, herds, requiresHerdDecision, token };
  }
  return { ...base, ok: true, craft, crops, herds, requiresHerdDecision, token };
}
