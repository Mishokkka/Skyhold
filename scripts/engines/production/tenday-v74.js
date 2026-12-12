import { availableResourceBatchInventory, isResourceBatchPeriodActive,
  resourceBatchInventory, takeResourceBatchById } from "../../core/resource-batches.js";
import { syncResourceRowBatches } from "../../core/resource-batch-data.js";
import { resourceDef, resourceLabel, storageResourceId, withResourceCatalog } from "../../core/resources.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { toNumber } from "../../data/utils.js";
import { tendayDependencySnapshot } from "../../apps/domains/events/tenday-preview.js";
import { bindSharedMarkets } from "../../data/market/shared-context.js";
import { advanceShipVoyages } from "../ships/runtime.js";
import { advanceTransportShipments } from "../../workflows/transport/orders.js";
import { advanceTendayClock } from "../tenday/clock.js";
import { prepareSequentialTendays } from "../tenday/sequential.js";
import { beginPerishableStoragePeriod, cancelPerishableStoragePeriod, finishPerishableStoragePeriod,
  storageExpiresInQd } from "../economy/perishable-storage.js";
import { runFoodConsumption } from "../economy/food-consumption.js";
import { runConstruction } from "../economy/construction.js";
import { normalizeFoodRationUnits, resolveFoodRation, foodRationTierLabel } from "../economy/food-rations.js";
import { applySettlementHunger, hungerPenaltyFactor, normalizeHungerLevel } from "../economy/hunger.js";
import { withSettledTendayIndex } from "../economy/building-service.js";
import { finishPoliticsPeriod, preparePoliticsPeriod, refreshPoliticsPeriodEffects } from "../politics/period.js";
import { setPoliticsRuntimeEffects } from "../politics/runtime-effects.js";
import { financeBuildingFunctionBlockState } from "../economy/finance-obligations.js";
import { productionSeasonAtQd } from "./agriculture.js";
import { buildingProductionStatus, hasConfirmedWorkedFunction, hasOperationalBuildingFunction } from "./building-queries.js";
import { normalizeBuildingProduction } from "./operations.js";
import { planProductionLabor, productionTargetKey } from "./labor.js";
import { runProductionCycleV74 } from "./cycle.js";
import { constructionDependenciesV74 } from "./construction.js";
import { creditPersonnelOfficeV74, financeProductionPeriod, hasProductionPeriodReceipt } from "./finance.js";
import { storeProductionOutput } from "./storage.js";
import { settleProductionDemand } from "./demand.js";
import { recordServiceWork } from "./service.js";

const D1_NOTICE = "Грузы, прибывшие в этом десятнике, поступят в производство со следующего десятника (для еды и стройки доступны уже сейчас).";

function lotIds(holding) {
  return new Set(holding.storage.resources.flatMap((row) => resourceBatchInventory(row, { compact: false }).map((lot) => lot.id)));
}

function politicsContext(holding, context) {
  const buildings = holding.buildings.list;
  return {
    ...context,
    productionActive: buildings.some((building) => hasOperationalBuildingFunction(holding, building, "production")),
    marketActive: buildings.some((building) => building.templateId === "market" && hasConfirmedWorkedFunction(holding, building, "income")),
    townHallActive: buildings.some((building) => building.templateId === "town-hall" && buildingProductionStatus(holding, building).operational),
    culture: (context.culture ?? 0) + buildings.filter((building) => hasConfirmedWorkedFunction(holding, building, "culture"))
      .reduce((sum, building) => sum + toNumber(building.bonuses?.culture), 0)
  };
}

const edibleBatchInventory = (row, holding, options) => availableResourceBatchInventory(row, holding, options)
  .filter((lot) => storageExpiresInQd(holding, row, lot.ageQd) > 0);
const edibleRowQuantity = (row, holding) => edibleBatchInventory(row, holding).reduce((sum, lot) => sum + lot.qty, 0);

const foodDependencies = { safeNumber: toNumber, storageResourceId, resourceDef, resourceLabel, formatNumber: String,
  normalizeFoodRationUnits, resolveFoodRation, foodRationTierLabel, isResourceBatchPeriodActive, syncResourceRowBatches,
  availableResourceRowQuantity: edibleRowQuantity, availableResourceBatchInventory: edibleBatchInventory,
  takeResourceBatchById, applySettlementHunger, hungerPenaltyFactor, normalizeHungerLevel };

export async function prepareSingleTendayV74({ data, holdingId, operationId = "preview-v74", qd = 40, preparedAt = "",
  rationUnitsPerResident }, deps = {}) {
  if (qd !== 40) throw new RangeError("v74: один десятник должен длиться 40 QD");
  const source = data.holdings.find((row) => row.id === holdingId);
  if (!source) return { ok: false, blocked: true, message: "Владение не найдено." };
  operationId = String(operationId ?? "").trim();
  if (!operationId) throw new TypeError("v74: для десятника требуется operationId");
  if (hasProductionPeriodReceipt(source, operationId)) {
    return { ok: false, blocked: true, conflict: true, message: "Операция десятника уже проведена." };
  }
  const sourceHash = stableDataHash(source);
  const dependencyHash = stableDataHash(tendayDependencySnapshot(data, holdingId));
  const catalogResources = Array.isArray(data.catalog?.resources) ? structuredClone(data.catalog.resources) : null;
  const withCatalog = (fn) => (catalogResources ? withResourceCatalog(catalogResources, fn) : fn());
  const world = bindSharedMarkets(structuredClone(data));
  const holding = world.holdings.find((row) => row.id === holdingId);
  const startQd = holding.gm?.calendaria?.lastQd ?? 0;
  const endQd = startQd + 40;
  const periodIndex = Math.floor(startQd / 40) + 1, periodKey = `tenday:${periodIndex}`;
  const period = { periodIndex, periodKey, operationId };
  holding.storage ??= { moneyCopper: 0, resources: [] };
  holding.storage.resources ??= [];
  holding.storage.moneyCopper ??= 0;
  holding.buildings ??= { list: [] };
  holding.gm ??= {};
  holding.gm.food ??= {};
  if (rationUnitsPerResident != null) holding.gm.food.rationUnitsPerResident = normalizeFoodRationUnits(rationUnitsPerResident);
  for (const building of holding.buildings.list) building.production = normalizeBuildingProduction(building);
  const report = { periodQd: 40, ledger: [], notices: [], work: [], skipped: [], food: { lines: [] }, construction: { lines: [], attempts: 0, completed: 0 } };
  const projectTransport = await deps.projectTransport?.(world, holding, endQd);
  if (projectTransport) return { ok: false, blocked: true, message: "Требуется решить происшествия перевозок.", transportProjection: projectTransport };

  beginPerishableStoragePeriod(holding, world.meta?.transportV2);
  try {
    const beforeLots = lotIds(holding);
    const beforeItems = new Set((holding.storage.items ?? []).map((row) => row.id));
    const boundary = { deferInternalDemand: true, log: false };
    const storeWithCatalog = (draft, resource, amount) => withCatalog(() => (deps.storeOutput ?? storeProductionOutput)(draft, resource, amount));
    const transport = deps.advanceTransport ?? ((draft, owner, target, options) => advanceTransportShipments(draft, owner, target,
      { _storageAddWithOverflow: storeWithCatalog, ...deps.transportWorkflow }, options));
    report.transport = await transport(world, holding, endQd, boundary);
    if (report.transport?.ok === false || report.transport?.blocked === true
      || (holding.special?.transportV2?.orders ?? []).some((order) => order.status === "needsResolution")) {
      return { ok: false, blocked: true, message: report.transport.message ?? "Перевозка остановила десятник.", transportProjection: report.transport };
    }
    report.ships = advanceShipVoyages(holding, endQd);
    if (report.ships.blocked.length) {
      return { ok: false, blocked: true, message: report.ships.blocked[0].message, shipsProjection: report.ships };
    }
    const excludedLotIds = new Set([...lotIds(holding)].filter((id) => !beforeLots.has(id)));
    const excludedItemIds = new Set((holding.storage.items ?? []).map((row) => row.id).filter((id) => !beforeItems.has(id)));
    if (excludedLotIds.size || excludedItemIds.size) report.notices.push(D1_NOTICE);

    const clock = withCatalog(() => {
      const labor = planProductionLabor(holding, { periodKey, periodIndex });
      report.finance = financeProductionPeriod(holding, labor, period);
      const obligationsById = new Map((report.finance.finance?.obligations ?? []).map((row) => [row.id, row]));
      const residentsById = new Map((holding.people?.list ?? []).map((row) => [String(row.id), row]));
      const buildingsById = new Map((holding.buildings?.list ?? []).map((row) => [String(row.id), row]));
      for (const payment of report.finance.allocation?.payments ?? []) {
        const paid = Math.trunc(Number(payment?.amountCopper) || 0);
        if (paid <= 0) continue;
        const obligation = obligationsById.get(payment.obligationId);
        const visibility = obligation?.kind === "wage"
          ? (residentsById.get(String(obligation.recipientId))?.visibility === "gm" ? "gm" : "public")
          : (obligation?.meta?.visibility === "gm" || buildingsById.get(String(obligation?.sourceId ?? ""))?.visibility === "gm" ? "gm" : "public");
        report.ledger.push({ domain: "treasury", kind: "money", resourceId: "money", qty: -paid,
          sourceId: obligation?.sourceId ?? "", functionId: obligation?.functionId ?? "", visibility });
      }
      const funded = (target) => !report.finance.skippedTargets.has(productionTargetKey(target))
        && !report.finance.skippedBuildings.has(String(target.sourceId))
        && !financeBuildingFunctionBlockState({ finance: holding.finance, buildingId: target.sourceId,
          functionId: target.functionId }).blocked;
      const workers = labor.workers
        .filter((worker) => !report.finance.skippedWorkers.has(worker.id) && !report.finance.blockers.workers[worker.id]?.blocked)
        .map((worker) => ({ ...worker, assignments: worker.assignments.filter(funded) }));
      const context = () => politicsContext(holding, deps.politicsContext?.(holding, world) ?? {});
      const politics = preparePoliticsPeriod(holding, { context: context(), periodIndex });
      report.production = runProductionCycleV74(holding, { startQd, periodKey, targets: labor.targets, workers, excludedLotIds, funded },
        { seasonAtQd: deps.seasonAtQd ?? productionSeasonAtQd, storeOutput: deps.storeOutput ?? storeProductionOutput });
      report.ledger.push(...report.production.outputs.map((entry) => ({ ...entry, domain: "production", kind: "resource" })));
      for (const result of report.production.services) {
        if (result.revenueMode !== "fixed" || !result.fixedIncomeCopper) continue;
        holding.storage.moneyCopper += result.fixedIncomeCopper;
        report.ledger.push({ sourceId: result.sourceId, functionId: result.functionId, visibility: result.visibility,
          resourceId: "money", qty: result.fixedIncomeCopper, domain: "income", kind: "money" });
      }

      Object.assign(report.food, runFoodConsumption({ holding, qd, report, dependencies: foodDependencies }));
      const rationFullySupplied = report.food.needed > 0 && report.food.eaten >= report.food.needed && !report.food.fallback;
      const afterFood = refreshPoliticsPeriodEffects(holding, politics, { rationFullySupplied });
      runConstruction({ holding, qd, report, dependencies: deps.constructionDependencies ?? constructionDependenciesV74(holding,
        { ...report.finance, rollDice: deps.rollConstructionDice }) });

      const ready = report.production.services.filter((row) => row.revenueMode === "internal-demand");
      const trade = settleProductionDemand(holding, ready, { operationId, excludedLotIds, excludedItemIds });
      const sold = new Map(ready.map((row) => [productionTargetKey(row), row]));
      report.trade = { sold: trade.soldUnits, revenue: trade.revenueCopper, sales: [] };
      for (const sale of trade.applied) {
        const { sourceId, functionId, visibility } = sold.get(sale.channelId);
        const origin = { sourceId, functionId, visibility };
        report.trade.sales.push({ ...sale, ...origin });
        const soldQty = Math.trunc(Number(sale.appliedQty ?? sale.qty) || 0);
        if ((sale.kind === "resource" || sale.kind === "item") && soldQty > 0) {
          report.ledger.push({ ...origin, domain: "trade", kind: sale.kind,
            ...(sale.kind === "resource" ? { resourceId: sale.resourceId } : { itemId: sale.itemId }),
            name: sale.name, roomId: sale.roomId, qty: -soldQty });
        }
        report.ledger.push({ ...origin, domain: "trade", kind: "money", resourceId: "money", qty: sale.revenueCopper });
      }
      const soldKeys = new Set(trade.applied.map((sale) => sale.channelId));
      for (const row of report.production.operations) {
        if (!soldKeys.has(productionTargetKey(row))) continue;
        row.workQd = row.ready.workQd;
        recordServiceWork(holding.buildings.list.find((building) => building.id === row.sourceId), row.ready, periodKey);
      }
      const cashback = creditPersonnelOfficeV74(holding, report.finance, report.production.operations);
      if (cashback.copper) report.ledger.push({ domain: "treasury", kind: "money", resourceId: "money", qty: cashback.copper, visibility: "gm" });
      withSettledTendayIndex(holding, periodIndex, () => {
        const effects = refreshPoliticsPeriodEffects(holding, politics, { rationFullySupplied, context: context() });
        const result = finishPoliticsPeriod(holding, politics, { operationId });
        if (!result.ok) throw new Error(result.reason);
        const influenceGained = (result.results ?? []).reduce((sum, entry) => sum + (Number(entry?.gained) || 0), 0);
        report.politics = { effects, afterFood, rationFullySupplied, influenceGained };
      });

      finishPerishableStoragePeriod({ holding, elapsedQd: 40, report });
      return advanceTendayClock(holding);
    });
    holding.storage.log = [...(holding.storage.log ?? []), ...report.ledger.filter((row) => row.domain !== "treasury")
      .map((row, index) => ({ ...row, id: `${operationId}:${index + 1}`, period: periodKey, operationId, ts: preparedAt }))].slice(-250);
    const events = await deps.prepareEvents?.(holding, { ...period, clock, report }) ?? { events: [], entries: [], warnings: [] };
    return { ok: true, qd, operationId, preparedAt, holdingId, clock, report, events,
      preparedHolding: holding, preparedSharedTransport: world.meta?.transportV2, preparedSharedMarkets: world.meta?.sharedMarkets,
      sourceHash, dependencyHash };
  } finally {
    cancelPerishableStoragePeriod(holding);
    setPoliticsRuntimeEffects(holding, null);
  }
}

export async function prepareTendaysV74(input, deps = {}) {
  if (input.qd === undefined || input.qd === 40) return prepareSingleTendayV74(input, deps);
  if (!Number.isSafeInteger(input.qd) || input.qd < 80 || input.qd % 40) throw new RangeError("Некорректное число QD десятника");
  const reports = [];
  const prepared = await prepareSequentialTendays({ ...input, operationId: input.operationId ?? "preview-v74",
    prepareSingle: async (period) => {
      const result = await prepareSingleTendayV74(period, deps);
      if (result.ok) reports.push(result.report.production);
      return result;
    } });
  if (prepared.ok) prepared.report.production = { operations: reports.flatMap((report) => report.operations),
    services: reports.flatMap((report) => report.services), outputs: reports.flatMap((report) => report.outputs), periods: reports };
  return prepared;
}
