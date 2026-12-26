import { addResourceBatches, reservedResourceBatchQuantities, resourceBatchInventory, splitResourceBatchParts } from "../../core/resource-batches.js";
import { isStorageMoneyResource, normalizeResourceRow, resourceUnitLoad, storageResourceId, storageResourceStackKey } from "../../core/resources.js";
import { toNumber } from "../../data/utils.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { buildStorageRooms, normalizeStorageRoomId, storageUnitLoad as customUnitLoad } from "../storage/capacity.js";
import { addStorageWithOverflow } from "../storage/placement.js";
import { storageEffectiveRowLoad, storageProfileEffectFactor, storageProfileLoadMultiplier } from "../storage/specialization.js";
import { buildingProductionStatus, hasOperationalBuildingFunction } from "./building-queries.js";

function storageUnitLoad(row) {
  if (row?.resourceId !== undefined && row?.resourceId !== null && String(row.resourceId).trim()) {
    const id = storageResourceId(row);
    return id === "custom" ? customUnitLoad(row) : resourceUnitLoad(id);
  }
  return customUnitLoad(row);
}

function storageRowLoad(row) {
  return Math.max(0, Math.floor(toNumber(row.qty ?? row.quantity ?? row.count, 0))) * storageUnitLoad(row);
}

export function productionStorageRooms(holding, options) {
  return buildStorageRooms({ holding, ...options, dependencies: {
    safeNumber: toNumber, formatLoad: String, formatNumber: String, isStorageMoneyResource, storageEffectiveRowLoad,
    storageProfileEffectFactor, storageRowLoad, buildingFunctions: (building) => building.functions ?? {},
    buildingStatus: (building) => ({ value: buildingProductionStatus(holding, building).operational ? "built" : "disabled" }),
    storageFunctionAvailable: (owner, building) => hasOperationalBuildingFunction(owner, building, "storage")
  } });
}

export function minimumStorageCapacityV74(holding, buildingId) {
  const room = productionStorageRooms(holding).find((row) => row.id === buildingId);
  if (!room) return 0;
  return room.used + (holding.storage.resources ?? []).reduce((extra, row) => {
    if (normalizeStorageRoomId(row.roomId ?? row.storageRoomId) !== room.id || isStorageMoneyResource(row)) return extra;
    const reserved = reservedResourceBatchQuantities(holding, row);
    if (!reserved.size) return extra;
    const onHand = new Map(resourceBatchInventory(row, { compact: false }).map(({ id, qty }) => [id, qty]));
    const uncovered = [...reserved].reduce((sum, [id, qty]) => sum + Math.max(0, qty - (onHand.get(id) ?? 0)), 0);
    return extra + storageEffectiveRowLoad(room, row, storageRowLoad({ ...row, qty: uncovered }));
  }, 0);
}

export function storeProductionOutput(holding, resource, qty) {
  return addStorageWithOverflow({ holding, resource, qty, dependencies: {
    safeNumber: toNumber, storageResourceId, isStorageMoneyResource, normalizeStorageRoomId,
    storageUnitLoad,
    storageProfileLoadMultiplier, splitTransferBatches: splitResourceBatchParts,
    storageRooms: productionStorageRooms,
    storageAdd(draft, input, amount) {
      if (isStorageMoneyResource(input)) {
        draft.storage.moneyCopper += amount;
        return;
      }
      const { batches, ageQd, periodAgeTailQd, internalDemandAvailableFromQd, ...fields } = input;
      const row = normalizeResourceRow({ ...fields, qty: 0, batches: [] });
      const key = storageResourceStackKey(row);
      let stack = draft.storage.resources.find((candidate) => storageResourceStackKey(candidate) === key);
      if (!stack) {
        row.id = `v74-${stableDataHash(key)}`;
        stack = row;
        draft.storage.resources.push(stack);
      }
      addResourceBatches(stack, batches === undefined ? { qty: amount, ageQd, periodAgeTailQd, internalDemandAvailableFromQd } : { batches }, { holding: draft });
    }
  } });
}
