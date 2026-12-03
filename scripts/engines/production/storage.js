import { addResourceBatches, splitResourceBatchParts } from "../../core/resource-batches.js";
import { isStorageMoneyResource, normalizeResourceRow, storageResourceId, storageResourceStackKey } from "../../core/resources.js";
import { toNumber } from "../../data/utils.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { buildStorageRooms, normalizeStorageRoomId, storageRowLoad, storageUnitLoad } from "../storage/capacity.js";
import { addStorageWithOverflow } from "../storage/placement.js";
import { storageEffectiveRowLoad, storageProfileEffectFactor, storageProfileLoadMultiplier } from "../storage/specialization.js";
import { buildingProductionStatus, hasOperationalBuildingFunction } from "./building-queries.js";

export function storeProductionOutput(holding, resource, qty) {
  return addStorageWithOverflow({ holding, resource, qty, dependencies: {
    safeNumber: toNumber, storageResourceId, isStorageMoneyResource, normalizeStorageRoomId,
    storageUnitLoad,
    storageProfileLoadMultiplier, splitTransferBatches: splitResourceBatchParts,
    storageRooms: (draft, options) => buildStorageRooms({ holding: draft, ...options, dependencies: {
      safeNumber: toNumber, formatLoad: String, formatNumber: String, isStorageMoneyResource, storageEffectiveRowLoad,
      storageProfileEffectFactor, storageRowLoad, buildingFunctions: (building) => building.functions ?? {},
      buildingStatus: (building) => ({ value: buildingProductionStatus(draft, building).operational ? "built" : "disabled" }),
      storageFunctionAvailable: (owner, building) => hasOperationalBuildingFunction(owner, building, "storage")
    } }),
    storageAdd(draft, input, amount) {
      if (isStorageMoneyResource(input)) {
        draft.storage.moneyCopper += amount;
        return;
      }
      const { batches, ageQd, internalDemandAvailableFromQd, ...fields } = input;
      const row = normalizeResourceRow({ ...fields, qty: 0, batches: [] });
      const key = storageResourceStackKey(row);
      let stack = draft.storage.resources.find((candidate) => storageResourceStackKey(candidate) === key);
      if (!stack) {
        row.id = `v74-${stableDataHash(key)}`;
        stack = row;
        draft.storage.resources.push(stack);
      }
      addResourceBatches(stack, batches === undefined ? { qty: amount, ageQd, internalDemandAvailableFromQd } : { batches }, { holding: draft });
    }
  } });
}
