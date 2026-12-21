import { availableResourceBatchInventory, isResourceBatchPeriodActive,
  resourceBatchInventory, takeResourceBatchById } from "../../core/resource-batches.js";
import { syncResourceRowBatches } from "../../core/resource-batch-data.js";
import { liveLivestockSpeciesId, resourceDef, resourceLabel, storageResourceId, withResourceCatalog } from "../../core/resources.js";
import { canReadWorkTarget } from "../../data/access-guard.js";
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
import { appendEconomyLedger } from "../economy/ledger.js";
import { livestockProfileForSpecies } from "../../data/livestock.js";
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

function reportCraftLosses(report) {
  const entries = [];
  for (const loss of report.production.losses) {
    const { sourceId, functionId, visibility, label, percent, totalLost, totalBase, probabilistic, outcomes } = loss;
    const note = `Политика (${percent}%): потеряно ${totalLost} из ${totalBase} ед. выпуска`;
    entries.push({ domain: "production", kind: "notice", status: "loss", sourceId, functionId, visibility,
      name: label, note, meta: { percent, totalLost, totalBase, probabilistic, outcomes } });
    if (visibility !== "gm") report.work.push(`${label}: ${note}.`);
    for (const row of loss.refunds) {
      const name = row.name || resourceLabel(row.resourceId);
      entries.push({ ...row, name, domain: "production", kind: "resource", note: "Возврат сырья неудавшегося выпуска" });
      if (row.visibility !== "gm") report.work.push(`${label}: возврат сырья — ${name} +${row.qty}.`);
    }
    for (const row of loss.spoiledRefunds) {
      const name = row.name || resourceLabel(row.resourceId);
      const message = `При возврате испорчено сырьё: ${name} ×${row.qty}`;
      entries.push({ ...row, name, qty: 0, domain: "production", kind: "notice", status: "expired", note: message,
        meta: { spoiledQty: row.qty, ageQd: row.ageQd } });
      if (row.visibility !== "gm") report.skipped.push(`${label}: ${message}.`);
    }
  }
  if (entries.length) appendEconomyLedger(report, entries);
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

const formatTendayNumber = (value = 0) => {
  const numeric = toNumber(value);
  if (!Number.isFinite(numeric)) return "0";
  return Number.isInteger(numeric) ? String(numeric) : String(Number(numeric.toFixed(2)));
};

const foodDependencies = { safeNumber: toNumber, storageResourceId, resourceDef, resourceLabel, formatNumber: formatTendayNumber,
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
  const world = bindSharedMarkets(structuredClone(data));
  const holding = world.holdings.find((row) => row.id === holdingId);
  const result = await runTendayCycleV74(world, holding, { operationId, preparedAt, rationUnitsPerResident }, deps);
  if (!result.ok) return result;
  const { clock, report, period } = result;
  holding.storage.log = [...(holding.storage.log ?? []), ...report.ledger
    .filter((row) => row.domain !== "treasury" && ["resource", "item", "money"].includes(row.kind) && Math.abs(row.qty) > 0)
    .map((row, index) => ({ ...row, id: `${operationId}:${index + 1}`, period: period.periodKey, operationId, ts: preparedAt }))].slice(-250);
  const events = await deps.prepareEvents?.(holding, { ...period, clock, report }) ?? { events: [], entries: [], warnings: [] };
  return { ok: true, qd, operationId, preparedAt, holdingId, clock, report, events,
    preparedHolding: holding, preparedSharedTransport: world.meta?.transportV2, preparedSharedMarkets: world.meta?.sharedMarkets,
    sourceHash, dependencyHash };
}

export async function runTendayCycleV74(world, holding, { operationId, preparedAt = "", rationUnitsPerResident }, deps = {}) {
  operationId = String(operationId ?? "").trim();
  if (!operationId) throw new TypeError("v74: для десятника требуется operationId");
  if (hasProductionPeriodReceipt(holding, operationId)) {
    return { ok: false, blocked: true, conflict: true, message: "Операция десятника уже проведена." };
  }
  const qd = 40;
  const catalogResources = world.catalog?.resources;
  const withCatalog = (fn) => (Array.isArray(catalogResources) ? withResourceCatalog(catalogResources, fn) : fn());
  const startQd = holding.gm?.calendaria?.lastQd ?? 0;
  const endQd = startQd + 40;
  const periodIndex = Math.floor(startQd / 40) + 1, periodKey = `tenday:${periodIndex}`;
  const period = { periodIndex, periodKey, operationId, createdAt: preparedAt };
  holding.storage ??= { moneyCopper: 0, resources: [] };
  holding.storage.resources ??= [];
  holding.storage.moneyCopper ??= 0;
  holding.buildings ??= { list: [] };
  holding.gm ??= {};
  holding.gm.food ??= {};
  if (rationUnitsPerResident != null) holding.gm.food.rationUnitsPerResident = normalizeFoodRationUnits(rationUnitsPerResident);
  for (const building of holding.buildings.list) building.production = normalizeBuildingProduction(building);
  const report = { periodQd: qd, periodLabel: deps.periodLabel ?? "40 QD", ledger: [], notices: [], work: [],
    produced: [], consumed: [], income: [], formulas: [], skipped: [], food: { lines: [] },
    construction: { lines: [], attempts: 0, completed: 0 }, treasury: { spent: 0, deficit: 0, lines: [] } };
  const projectTransport = await deps.projectTransport?.(world, holding, endQd);
  if (projectTransport) return { ok: false, blocked: true, message: "Требуется решить происшествия перевозок.", transportProjection: projectTransport };

  beginPerishableStoragePeriod(holding, world.meta?.transportV2);
  try {
    const residentPresenceDaysById = await deps.beforeBoundary?.(holding, world, { startQd, endQd, qd, report });
    const beforeLots = lotIds(holding);
    const beforeItems = new Set((holding.storage.items ?? []).map((row) => row.id));
    const boundary = { deferInternalDemand: true, log: false };
    const storeWithCatalog = (draft, resource, amount) => withCatalog(() => (deps.storeOutput ?? storeProductionOutput)(draft, resource, amount));
    const transport = deps.advanceTransport ?? ((draft, owner, target, options) => advanceTransportShipments(draft, owner, target,
      { _storageAddWithOverflow: storeWithCatalog, ...deps.transportWorkflow }, options));
    report.transport = await withCatalog(() => transport(world, holding, endQd, boundary));
    if (report.transport?.ok === false || report.transport?.blocked === true
      || (holding.special?.transportV2?.orders ?? []).some((order) => order.status === "needsResolution")) {
      return { ok: false, blocked: true, message: report.transport.message ?? "Перевозка остановила десятник.", transportProjection: report.transport };
    }
    report.ships = advanceShipVoyages(holding, endQd);
    if (deps.blockOnShipFailure !== false && report.ships.blocked.length) {
      return { ok: false, blocked: true, message: report.ships.blocked[0].message, shipsProjection: report.ships };
    }
    const excludedLotIds = new Set([...lotIds(holding)].filter((id) => !beforeLots.has(id)));
    const excludedItemIds = new Set((holding.storage.items ?? []).map((row) => row.id).filter((id) => !beforeItems.has(id)));
    if (excludedLotIds.size || excludedItemIds.size) report.notices.push(D1_NOTICE);

    const clock = withCatalog(() => {
      deps.reportBoundary?.(report);
      const labor = planProductionLabor(holding, { periodKey, periodIndex });
      report.finance = financeProductionPeriod(holding, labor, period);
      const obligationsById = new Map((report.finance.finance?.obligations ?? []).map((row) => [row.id, row]));
      const residentsById = new Map((holding.people?.list ?? []).map((row) => [String(row.id), row]));
      for (const payment of report.finance.allocation?.payments ?? []) {
        const paid = Math.trunc(Number(payment?.amountCopper) || 0);
        if (paid <= 0) continue;
        const obligation = obligationsById.get(payment.obligationId);
        const visibility = obligation?.kind === "wage"
          ? (obligation?.meta?.visibility === "gm"
            || residentsById.get(String(obligation.recipientId))?.visibility === "gm"
            || (obligation?.meta?.assignments ?? []).some((row) => !canReadWorkTarget(holding, row, { isGM: false })) ? "gm" : "public")
          : (obligation?.meta?.visibility === "gm"
            || !canReadWorkTarget(holding, { sourceId: obligation?.sourceId, functionId: obligation?.functionId }, { isGM: false }) ? "gm" : "public");
        appendEconomyLedger(report, { domain: "treasury", kind: "money", resourceId: "money", qty: -paid,
          sourceId: obligation?.sourceId, functionId: obligation?.functionId, visibility,
          source: obligation?.label || "Казна", roomId: "treasury", note: "Оплата денежного обязательства" });
      }
      report.treasury.spent = report.finance.paidCopper;
      report.treasury.deficit = report.finance.outstandingCopper ?? report.finance.allocation?.remainingDebtCopper ?? 0;
      report.treasury.periodDeficit = (report.finance.currentObligations ?? [])
        .reduce((sum, row) => sum + Math.max(0, Math.floor(Number(row?.outstandingCopper) || 0)), 0);
      const funded = (target) => !report.finance.skippedTargets.has(productionTargetKey(target))
        && !report.finance.skippedBuildings.has(String(target.sourceId))
        && !financeBuildingFunctionBlockState({ finance: holding.finance, buildingId: target.sourceId,
          functionId: target.functionId }).blocked;
      const workers = labor.workers
        .filter((worker) => !report.finance.skippedWorkers.has(worker.id) && !report.finance.blockers.workers[worker.id]?.blocked)
        .map((worker) => ({ ...worker, assignments: worker.assignments.filter(funded) }));
      const context = () => {
        const live = deps.politicsContext?.(holding, world) ?? {};
        return { ...politicsContext(holding, live), ...live };
      };
      const politics = preparePoliticsPeriod(holding, { context: context(), periodIndex });
      for (const charge of politics.charges) {
        report.treasury.spent += charge.copper;
        report.treasury.lines.push(`${charge.label}: содержание −${charge.copper} ММ.`);
        appendEconomyLedger(report, { domain: "politics", kind: "money", resourceId: "money",
          qty: -charge.copper, roomId: "treasury", source: charge.label, note: "Содержание политической директивы" });
      }
      for (const id of politics.unpaidDirectiveIds) report.skipped.push(`Политика: содержание директивы ${id} не оплачено.`);
      report.production = runProductionCycleV74(holding, { startQd, periodKey, targets: labor.targets, workers, excludedLotIds, funded },
        { seasonAtQd: (currentQd) => deps.seasonAtQd?.(currentQd, holding, startQd) ?? productionSeasonAtQd(currentQd),
          random: deps.random, storeOutput: deps.storeOutput ?? storeProductionOutput });
      appendEconomyLedger(report, [...report.production.inputs, ...report.production.outputs].map((entry) => ({ ...entry,
        name: entry.name || resourceLabel(entry.resourceId), domain: "production", kind: "resource" })));
      reportCraftLosses(report);
      deps.resolveInstitutions?.(holding, report, { ...period, preparedAt });
      for (const result of report.production.services) {
        if (result.revenueMode !== "fixed" || !result.fixedIncomeCopper) continue;
        holding.storage.moneyCopper += result.fixedIncomeCopper;
        appendEconomyLedger(report, { sourceId: result.sourceId, functionId: result.functionId, visibility: result.visibility,
          resourceId: "money", qty: result.fixedIncomeCopper, domain: "income", kind: "money", roomId: "treasury" });
      }

      Object.assign(report.food, runFoodConsumption({ holding, qd, report, residentPresenceDaysById,
        dependencies: { ...foodDependencies, appendLedger: appendEconomyLedger } }));
      const rationFullySupplied = report.food.needed > 0 && report.food.effectiveTier === report.food.selectedTier
        && report.food.eaten >= report.food.needed && !report.food.fallback;
      const afterFood = refreshPoliticsPeriodEffects(holding, politics, { rationFullySupplied });
      runConstruction({ holding, qd, report, dependencies: deps.constructionDependencies ?? constructionDependenciesV74(holding,
        { ...report.finance, rollDice: deps.rollConstructionDice }) });

      const ready = report.production.services.filter((row) => row.revenueMode === "internal-demand");
      const currentWages = (report.finance.currentObligations ?? []).filter((row) => row?.kind === "wage");
      const wageDue = currentWages.reduce((sum, row) => sum + Math.max(0, Math.floor(Number(row?.dueCopper) || 0)), 0);
      const wagePaid = currentWages.reduce((sum, row) => sum + Math.min(Math.max(0, Math.floor(Number(row?.dueCopper) || 0)), Math.max(0, Math.floor(Number(row?.paidCopper) || 0))), 0);
      const wagePaymentRatio = wageDue > 0 ? Math.min(1, Math.max(0, wagePaid / wageDue)) : 1;
      const satisfactionFactor = typeof deps.demandSatisfactionFactor === "function" ? deps.demandSatisfactionFactor(holding) : null;
      const trade = settleProductionDemand(holding, ready, { operationId, excludedLotIds, excludedItemIds, wagePaymentRatio, satisfactionFactor });
      const sold = new Map(ready.map((row) => [productionTargetKey(row), row]));
      report.trade = { buyers: trade.buyers ?? 0, demandSources: ready.length, sold: trade.soldUnits,
        revenue: trade.revenueCopper, sales: [], purchases: [] };
      for (const sale of trade.applied) {
        const { sourceId, functionId, visibility } = sold.get(sale.channelId);
        const origin = { sourceId, functionId, visibility };
        report.trade.sales.push({ ...sale, ...origin });
        const soldQty = Math.trunc(Number(sale.appliedQty ?? sale.qty) || 0);
        if ((sale.kind === "resource" || sale.kind === "item") && soldQty > 0) {
          appendEconomyLedger(report, { ...origin, domain: "trade", kind: sale.kind,
            ...(sale.kind === "resource" ? { resourceId: sale.resourceId } : { itemId: sale.itemId }),
            name: sale.name, roomId: sale.roomId, qty: -soldQty });
        }
        report.trade.purchases.push({ name: sale.name, qty: soldQty, revenueCopper: sale.revenueCopper });
        appendEconomyLedger(report, { ...origin, domain: "trade", kind: "money", resourceId: "money", qty: sale.revenueCopper });
      }
      const soldKeys = new Set(trade.applied.map((sale) => sale.channelId));
      for (const row of report.production.operations) {
        if (!soldKeys.has(productionTargetKey(row))) continue;
        row.workQd = row.ready.workQd;
        recordServiceWork(holding.buildings.list.find((building) => building.id === row.sourceId), row.ready, periodKey);
      }
      const cashback = creditPersonnelOfficeV74(holding, report.finance, report.production.operations);
      if (cashback.copper) {
        appendEconomyLedger(report, {
          domain: "treasury", kind: "money", resourceId: "money", qty: cashback.copper,
          roomId: "treasury", source: "Бюро кадров", note: "Возврат части фонда оплаты труда", visibility: "gm"
        });
      }
      withSettledTendayIndex(holding, periodIndex, () => {
        const finalContext = context();
        delete finalContext.networkPaid;
        const effects = refreshPoliticsPeriodEffects(holding, politics, { rationFullySupplied, context: finalContext });
        report.politics = { effects, afterFood, rationFullySupplied, charges: politics.charges,
          unpaidDirectiveIds: politics.unpaidDirectiveIds };
        deps.recordMorale?.(holding, report, { ...period, labor, preparedAt });
      });
      deps.finishWorldShips?.(holding, world, endQd, report);
      const result = finishPoliticsPeriod(holding, politics, { operationId });
      if (!result.ok) throw new Error(result.reason);
      report.politics.influenceGained = result.results.reduce((sum, row) => sum + row.gained, 0);
      report.politics.expiredDecreeIds = result.results.flatMap((row) => row.expiredDecreeIds);
      for (const warning of result.warnings ?? []) report.work.push(`Политика: ${warning}`);
      if (report.politics.influenceGained) report.work.push(`Политика: Влияние +${report.politics.influenceGained}.`);
      if (report.politics.expiredDecreeIds.length) report.work.push(`Политика: закончились указы ${report.politics.expiredDecreeIds.join(", ")}.`);

      finishPerishableStoragePeriod({ holding, elapsedQd: qd, report, appendLedger: appendEconomyLedger, formatNumber: deps.formatNumber });
      return advanceTendayClock(holding);
    });
    const seasonIds = new Set([
      (deps.seasonAtQd?.(startQd + 1, holding, startQd) ?? productionSeasonAtQd(startQd + 1)).seasonId,
      (deps.seasonAtQd?.(endQd, holding, startQd) ?? productionSeasonAtQd(endQd)).seasonId
    ]);
    const unattended = new Set();
    for (const row of holding.storage.resources) {
      const species = liveLivestockSpeciesId(row);
      const grazing = species ? livestockProfileForSpecies(species).grazingSeasons : [];
      if (species && (!row.roomId || row.roomId === "outdoors") && row.qty > 0
        && [...seasonIds].some((seasonId) => !grazing.includes(seasonId))) {
        unattended.add(resourceLabel(row));
      }
    }
    if (unattended.size) report.skipped.push(`Под открытым небом без ухода: ${[...unattended].join(", ")}. Заселите скот в загон: сейчас требуется корм.`);
    return { ok: true, clock, report, period };
  } finally {
    cancelPerishableStoragePeriod(holding);
    setPoliticsRuntimeEffects(holding, null);
  }
}

export async function prepareTendaysV74(input, deps = {}) {
  if (input.qd === undefined || input.qd === 40) return prepareSingleTendayV74(input, deps);
  if (!Number.isSafeInteger(input.qd) || input.qd < 80 || input.qd % 40) throw new RangeError("Некорректное число QD десятника");
  return prepareSequentialTendays({ ...input, operationId: input.operationId ?? "preview-v74",
    prepareSingle: (period) => prepareSingleTendayV74(period, deps) });
}
