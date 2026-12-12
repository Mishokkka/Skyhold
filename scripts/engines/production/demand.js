import { availableResourceBatchInventory, isResourceBatchPeriodActive, resourceBatchAvailableToInternalDemand,
  setResourceBatchPeriodStep, takeResourceBatchById } from "../../core/resource-batches.js";
import { parseCurrencyCopper } from "../../core/currency.js";
import { resourceBasePriceCopper, resourceCategoryTag, resourceDef, storageResourceId } from "../../core/resources.js";
import { isResidentInPopulation } from "../../data/resident-presence.js";
import { applyInternalDemandPlan, buildInternalDemandPools, planInternalDemand } from "../economy/internal-demand.js";
import { perishableStorageExpiresInQd, storageExpiresInQd } from "../economy/perishable-storage.js";
import { productionTargetKey } from "./labor.js";

function itemBasePriceCopper(row = {}) {
  for (const numeric of [row.basePriceCopper, row.priceCopper]) {
    if (Number.isFinite(Number(numeric)) && Number(numeric) > 0) return Math.floor(Number(numeric));
  }
  const rawCost = row.cost ?? row.itemData?.system?.cost ?? row.system?.cost ?? "";
  if (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost > 0) return Math.floor(rawCost);
  const parsed = parseCurrencyCopper(rawCost, 0);
  if (parsed > 0) return parsed;
  const plain = Number(String(rawCost).trim().replace(",", "."));
  return Number.isFinite(plain) && plain > 0 ? Math.floor(plain) : 0;
}

export function settleProductionDemand(holding, readyServices, { operationId, excludedLotIds, excludedItemIds, periodQd = 40 }) {
  const channels = [], candidates = [], innVisitorSources = [], marketFlowSources = [];
  for (const result of readyServices) {
    const { demandProfile: profile, sourceId, workQd } = result;
    const id = productionTargetKey(result);
    const workerShare = workQd / 18;
    const throughputUnits = profile.throughputUnits ?? Math.floor(workerShare * (profile.throughputUnitsPerWorker ?? 0));
    const sellerEfficiency = profile.sellerEfficiency ?? 2;
    channels.push({ ...profile, id, buildingId: sourceId, throughputUnits, sellerEfficiency });
    const source = { id, budgetCopper: Math.floor((profile.demandBudgetBaseCopper ?? 0)
      + workerShare * (profile.demandBudgetPerWorkerCopper ?? 0)), priority: profile.priority };
    if (profile.demandSource === "inn-visitors") innVisitorSources.push(source);
    if (profile.demandSource === "market-flow") marketFlowSources.push(source);
    const { service } = profile;
    if (service?.enabled) candidates.push({ ...service, id: `service:${id}`, channelId: id, kind: "service",
      qty: service.units ?? Math.floor(workerShare * (service.unitsPerWorker ?? 0)), name: service.label });
  }
  const hasPeriod = isResourceBatchPeriodActive(holding);
  if (hasPeriod) setResourceBatchPeriodStep(holding, periodQd);
  try {
    for (const [index, row] of holding.storage.resources.entries()) {
      if (!row.forSale) continue;
      const resourceId = storageResourceId(row);
      const definition = resourceId === "custom" ? row : resourceDef(resourceId);
      for (const lot of availableResourceBatchInventory(row, holding, { compact: false })) {
        if (excludedLotIds.has(lot.id) || !resourceBatchAvailableToInternalDemand(lot, holding)) continue;
        if (storageExpiresInQd(holding, row, lot.ageQd) <= 0) continue;
        candidates.push({ id: `resource:${index}:${lot.id}`, resourceId, kind: "resource", name: row.name, qty: lot.qty,
          ageQd: lot.ageQd, roomId: row.roomId, basePriceCopper: row.basePriceCopper ?? resourceBasePriceCopper(resourceId),
          categoryTag: definition?.categoryTag ?? resourceCategoryTag(resourceId), marketTags: definition?.marketTags,
          expiresInQd: perishableStorageExpiresInQd(holding, row, lot.ageQd), row, lotId: lot.id });
      }
    }
  } finally {
    if (hasPeriod) setResourceBatchPeriodStep(holding, null);
  }
  for (const row of holding.storage.items ?? []) {
    const clock = holding.gm?.calendaria?.lastQd ?? 0;
    if (!row.forSale || excludedItemIds.has(row.id) || Number(row.internalDemandAvailableFromQd ?? 0) > clock) continue;
    candidates.push({ id: `item:${row.id}`, kind: "item", itemId: row.id, name: row.name,
      qty: row.qty, roomId: row.roomId, basePriceCopper: itemBasePriceCopper(row), categoryTag: row.categoryTag, row });
  }
  const pools = buildInternalDemandPools({ populationCount: (holding.people?.list ?? []).filter((person) => isResidentInPopulation(person, holding)).length,
    populationBudgetPerResidentCopper: holding.gm?.internalDemand?.populationBudgetPerResidentCopper ?? 10, innVisitorSources, marketFlowSources });
  const plan = planInternalDemand({ pools, channels, candidates, operationId });
  const applied = applyInternalDemandPlan({ plan, candidates, dependencies: {
    candidateQuantity: (candidate) => candidate.qty,
    takeCandidate(candidate, qty) {
      if (candidate.kind === "resource") return takeResourceBatchById(candidate.row, candidate.lotId, qty, { holding })?.qty ?? 0;
      if (candidate.kind === "item") candidate.row.qty -= qty;
      return qty;
    },
    addMoney: (qty) => { holding.storage.moneyCopper += qty; }
  } });
  if (!applied.ok) throw new Error(applied.message);
  return applied;
}
