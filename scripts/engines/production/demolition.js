import { canReadBuildingLaborWithdrawal, planBuildingDemolition } from "../../data/building-demolition.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { productionOperationFunctionId } from "../../data/access-guard.js";
import { livestockHeadcount } from "../economy/livestock.js";
import { buildingProductionOperations, canReadWorkTarget } from "./building-queries.js";
import { cancelAllCraftBatches } from "./craft.js";
import { storeProductionOutput } from "./storage.js";

export function planBuildingDemolitionV74(holding, buildingId, { transportState, user, currentQd = holding.gm?.calendaria?.lastQd ?? 0,
  craftDisposition = "return", herdDisposition } = {}) {
  const base = planBuildingDemolition(holding, buildingId, transportState);
  if (!base || base.building.production?.version !== 2) return null;
  const operations = buildingProductionOperations(base.building);
  const source = (op) => ({ sourceId: buildingId, functionId: productionOperationFunctionId(op) });
  if (user !== undefined && (!canReadWorkTarget(holding, { sourceId: buildingId }, user)
    || !canReadBuildingLaborWithdrawal(holding, base.labor, user)
    || operations.some((op) => !canReadWorkTarget(holding, source(op), user)))) return { ok: false, blocked: true };
  if (!["return", "discard"].includes(craftDisposition)) throw new TypeError("Invalid craft disposition");
  const craft = operations.filter((op) => op.kind === "craft" && op.activeBatches?.length).map((op) => {
    const row = { ...source(op), activeBatches: op.activeBatches.map((batch) => batch.batchId), disposition: craftDisposition };
    if (craftDisposition === "discard") return row;
    const cancellation = cancelAllCraftBatches(holding, op, { currentQd }, { storeOutput: storeProductionOutput,
      canUseRoom: (_holding, room) => String(room.id) !== String(buildingId) });
    return { ...row, returned: cancellation.refunds, discardedQty: cancellation.discardedQty };
  });
  const crops = operations.filter((op) => op.kind === "agriculture" && op.phase !== "empty")
    .map((op) => ({ ...source(op), cropId: op.cropId, phase: op.phase, lostQty: op.harvestTotalQty - op.harvestedQty }));
  const herds = operations.filter((op) => op.kind === "livestock" && livestockHeadcount(op.herd))
    .map((op) => ({ ...source(op), headcount: livestockHeadcount(op.herd), herd: structuredClone(op.herd), disposition: herdDisposition ?? null }));
  const requiresHerdDecision = Boolean(herds.length && !herdDisposition);
  return { ...base, ok: true, craft, crops, herds, requiresHerdDecision,
    token: stableDataHash([base.token, currentQd, craft, crops, herds, [...base.confirmed]]) };
}
