import { canReadStorageRow } from "../../../data/access-guard.js";
import { constructionStageCosts, sourceMaterialState } from "../../../engines/economy/construction-stages.js";
import { materialGroup } from "../../../core/material-groups.js";
import { resourceLabel, storageResourceId } from "../../../core/resources.js";
import { availableResourceBatchInventory } from "../../../core/resource-batches.js";
import { isAvailableProductionStorageRoom } from "../../../engines/production/building-queries.js";
import { constructionResourceMatchesGroup } from "../../../engines/production/construction.js";
import { readiness } from "./readiness-v74.js";

export function constructionView(snapshot, building, card) {
  const { holding, user } = snapshot;
  const requirements = readiness(snapshot, building);
  if (card.repair) return { requirements, repair: true };
  const rooms = new Set(["outdoors", ...holding.buildings.list.filter((room) => isAvailableProductionStorageRoom(holding, room, user)).map((row) => row.id)]);
  const inventory = (holding.storage?.resources ?? []).filter((row) => rooms.has(row.roomId || "outdoors") && canReadStorageRow(holding, row, user));
  const state = sourceMaterialState(holding, building);
  const prepaid = state.mode === "legacy-prepaid";
  const costs = state.totalCosts.map((cost) => {
    const group = cost.resourceGroup || cost.resourceId?.match(/^group:(.+)$/)?.[1];
    const stock = inventory.filter((row) => group ? constructionResourceMatchesGroup(row, group) : cost.resourceId
      ? storageResourceId(row) === cost.resourceId : row.name === cost.name)
      .flatMap((row) => availableResourceBatchInventory(row, holding)).reduce((sum, lot) => sum + lot.qty, 0);
    const next = !card.project || prepaid ? 0 : constructionStageCosts([cost], state.target, card.progress + 1)[0]?.qty ?? 0;
    return { label: materialGroup(group)?.label || resourceLabel(cost), total: cost.qty, next, stock, short: stock < next };
  });
  return { requirements, costs, prepaid };
}
