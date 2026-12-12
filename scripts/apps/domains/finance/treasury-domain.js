// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import {
  storageResourceId,
  resourceBasePriceCopper
} from "../../../core/resources.js";
import { copperDenominations, formatCopperCurrency } from "../../../core/currency.js";
import { allocateFinanceObligations, calculatePlannedWorkerWage, financeObligationBlockers, financeObligationOutstandingCopper } from "../../../engines/economy/finance-obligations.js";
import { financePeriodIdentity, prepareFinancePeriod } from "../../../engines/economy/finance-period.js";
import { buildingProductionOperations, canReadWorkTarget, hiddenBuildingIds, productionOperationFunctionId } from "../../../data/access-guard.js";
import { allocationSourceId } from "../../../data/labor-primitives.js";
import { isResidentInPopulation } from "../../../data/resident-presence.js";
import { buildingProductionStatus } from "../../../engines/production/building-queries.js";
import { buildProductionFinanceInputs } from "../../../engines/production/finance.js";
import { planProductionLabor, productionTargetKey } from "../../../engines/production/labor.js";

function publicWageCopper(assignments) {
  return Math.ceil(assignments.reduce((sum, row) => sum
    + (row.normalQd + 2 * row.overtimeQd) * row.effectiveDailyRateCopper, 0) / 2);
}

function isVisibleAssignment(holding, hiddenBuildings, assignment) {
  if (!assignment || hiddenBuildings.has(allocationSourceId(assignment))) return false;
  if (assignment.visibility === "gm") return false;
  return !holding || canReadWorkTarget(holding, assignment, { isGM: false });
}

function publicObligations(obligations, hiddenPeople, hiddenBuildings, holding = null) {
  const rows = (obligations ?? []).flatMap((row) => {
    if (row.visibility === "gm" || row.meta?.visibility === "gm") return [];
    if (row.recipientKind === "resident" && hiddenPeople.has(row.recipientId)) return [];
    if (row.recipientKind === "building" && hiddenBuildings.has(row.recipientId)) return [];
    if (hiddenBuildings.has(row.sourceId)) return [];
    if (holding && row.functionId && !canReadWorkTarget(holding, { sourceId: row.sourceId || row.recipientId, functionId: row.functionId }, { isGM: false })) {
      return [];
    }
    if (row.kind !== "wage") return [row];
    const assignments = row.meta?.assignments;
    if (!Array.isArray(assignments) || !assignments.length) return [row];
    const visible = assignments.filter((assignment) => isVisibleAssignment(holding, hiddenBuildings, assignment));
    if (visible.length === assignments.length) return [row];
    const dueCopper = publicWageCopper(visible);
    if (!(dueCopper > 0)) return [];
    const paidCopper = Math.min(dueCopper, row.paidCopper ?? 0);
    const waivedCopper = Math.min(dueCopper - paidCopper, row.waivedCopper ?? 0);
    return [{ ...row, dueCopper, paidCopper, waivedCopper, outstandingCopper: dueCopper - paidCopper - waivedCopper }];
  });
  const removedIds = new Set((obligations ?? []).map((row) => row.id));
  for (const row of rows) removedIds.delete(row.id);
  return rows.map((row) => row.dependsOnObligationIds?.some((id) => removedIds.has(id))
    ? { ...row, dependsOnObligationIds: row.dependsOnObligationIds.filter((id) => !removedIds.has(id)) } : row);
}

function publicTreasuryHolding(holding) {
  if (!holding || typeof holding !== "object") return holding;
  const hiddenBuildings = hiddenBuildingIds(holding, false);
  const hiddenPeople = new Set((holding.people?.list ?? [])
    .filter((person) => person?.visibility === "gm")
    .map((person) => String(person?.id ?? ""))
    .filter(Boolean));
  const buildings = (holding.buildings?.list ?? [])
    .filter((building) => building?.visibility !== "gm")
    .map((building) => {
      if (building?.production?.version !== 2 || !Array.isArray(building.production.operations)) return building;
      const visibleOps = building.production.operations.filter((op) => op?.visibility !== "gm");
      return visibleOps.length === building.production.operations.length
        ? building
        : { ...building, production: { ...building.production, operations: visibleOps } };
    });
  const people = (holding.people?.list ?? [])
    .filter((person) => person?.visibility !== "gm")
    .map((person) => {
      if (!Array.isArray(person?.workAllocations) || !person.workAllocations.length) return person;
      const visibleAllocations = person.workAllocations.filter((row) => isVisibleAssignment(holding, hiddenBuildings, row));
      return visibleAllocations.length === person.workAllocations.length
        ? person
        : { ...person, workAllocations: visibleAllocations };
    });
  const obligations = publicObligations(holding.finance?.obligations, hiddenPeople, hiddenBuildings, holding);
  return {
    ...holding,
    buildings: holding.buildings ? { ...holding.buildings, list: buildings } : holding.buildings,
    people: holding.people ? { ...holding.people, list: people } : holding.people,
    finance: holding.finance ? { ...holding.finance, obligations } : holding.finance
  };
}

function v74FixedIncomeForBuilding(holding, building, plannedQdByTarget, blockers = {}) {
  if (!buildingProductionStatus(holding, building).operational) return 0;
  const buildingBlock = blockers.buildings?.[String(building.id)] ?? {};
  if (buildingBlock.mothballed || Number(buildingBlock.baseDebtCopper) > 0 || Number(buildingBlock.operatingByFunction?.operation?.debtCopper) > 0) {
    return 0;
  }
  let total = 0;
  for (const op of buildingProductionOperations(building)) {
    if (op.kind !== "service" || op.enabled === false || op.revenueMode !== "fixed") continue;
    const fixedCopper = Math.max(0, Math.floor(Number(op.fixedIncomeCopper) || 0));
    if (fixedCopper <= 0) continue;
    const fnId = productionOperationFunctionId(op);
    if (Number(buildingBlock.operatingByFunction?.[fnId]?.debtCopper) > 0) continue;
    const workedQd = plannedQdByTarget.get(productionTargetKey({ sourceId: building.id, functionId: fnId })) ?? 0;
    if (workedQd < Math.max(0, Math.floor(Number(op.minQd) || 0))) continue;
    total += fixedCopper;
  }
  return total;
}

export const FinanceTreasuryDomain = {
_prepareLegacyTreasuryTotals(holding, workerContext = null) {
  if (!holding) return { salary: 0, salaryTenDay: 0, salaryMonth: 0, upkeepMonth: 0, incomeTenDay: 0, projectedBalanceMonth: 0, population: 0, peopleRows: 0, buildingsRows: 0, specialRows: 0, storageRows: 0 };

  const people = (holding.people?.list ?? []).filter((person) => isResidentInPopulation(person, holding));
  const buildings = holding.buildings?.list ?? [];
  const salary = 0;
  const upkeepMonth = buildings.reduce((sum, building) => {
    if (this._buildingStatus(building).value !== "built") return sum;
    return sum + this._safeNumber(building.upkeep, 0);
  }, 0);
  const incomeTenDay = buildings.reduce((sum, building) => sum + this._buildingMoneyIncome(building, holding, workerContext), 0);

  return {
    salary,
    salaryTenDay: salary * 10,
    salaryMonth: salary * 30,
    upkeepMonth,
    incomeTenDay,
    projectedBalanceMonth: incomeTenDay * 3 - salary * 30 - upkeepMonth,
    population: people.length,
    peopleRows: people.length,
    buildingsRows: buildings.length,
    specialRows: holding.special?.list?.length ?? 0,
    storageRows: holding.storage?.resources?.length ?? 0
  };
},

_canonicalFinanceProjection(holding, { publicOnly = false } = {}) {
  if (!holding) return null;
  const identity = financePeriodIdentity(holding, 40);
  const buildings = holding.buildings?.list ?? [];
  const v74Buildings = buildings.filter((building) => building?.production?.version === 2);
  const hasLegacyBuilding = v74Buildings.length < buildings.length;
  let inputs;
  if (hasLegacyBuilding) {
    if (typeof this._financePlanInputs !== "function") return null;
    inputs = this._financePlanInputs(holding, 40, identity, { legacyBuildingsOnly: true });
  }
  if (!hasLegacyBuilding) {
    inputs = buildProductionFinanceInputs(holding, planProductionLabor(holding, identity), identity);
  } else if (v74Buildings.length) {
    const labor = planProductionLabor(holding, identity);
    const v74 = buildProductionFinanceInputs({ ...holding, buildings: { ...holding.buildings, list: v74Buildings } },
      { targets: labor.targets, workers: labor.workers }, identity);
    const workers = new Map(inputs.workers.map((worker) => [String(worker.id), worker]));
    for (const worker of v74.workers) {
      const id = String(worker.id);
      const legacy = workers.get(id);
      workers.set(id, legacy ? { ...legacy, assignments: [...legacy.assignments, ...worker.assignments] } : worker);
    }
    inputs = { ...inputs, buildings: [...inputs.buildings, ...v74.buildings], workers: [...workers.values()] };
  }
  const hiddenBuildings = hiddenBuildingIds(holding, !publicOnly);
  const hiddenPeople = new Set(publicOnly ? (holding.people?.list ?? []).filter((person) => person?.visibility === "gm")
    .map((person) => String(person.id)) : []);
  const visibleAssignments = (rows = []) => publicOnly
    ? rows.filter((row) => isVisibleAssignment(holding, hiddenBuildings, row))
    : rows;
  const scopedWorkers = publicOnly ? inputs.workers.flatMap((worker) => {
    if (hiddenPeople.has(String(worker.id))) return [];
    const assignments = visibleAssignments(worker.assignments);
    return assignments.length ? [{ ...worker, assignments }] : [];
  }) : inputs.workers;
  const scopedWorkerIds = new Set(scopedWorkers.map((worker) => String(worker.id)));
  const wageRows = inputs.workers.filter((worker) => !publicOnly || scopedWorkerIds.has(String(worker.id))).map((worker) => {
    const wage = calculatePlannedWorkerWage(worker);
    const assignments = visibleAssignments(wage.assignments);
    return { wage, dueCopper: !wage.ok ? 0 : publicOnly ? publicWageCopper(assignments) : wage.dueCopper,
      volunteer: wage.volunteer || (publicOnly && assignments.length > 0 && assignments.every((row) => row.volunteer)) };
  });
  const salaryTenDayCopper = wageRows.reduce((sum, row) => sum + row.dueCopper, 0);
  const paidWorkerIds = wageRows.filter((row) => row.dueCopper > 0).map((row) => row.wage.workerId);
  const volunteerWorkerIds = wageRows.filter((row) => row.wage.ok && row.volunteer).map((row) => row.wage.workerId);
  const invalidWorkerIds = wageRows.filter((row) => !row.wage.ok).map((row) => row.wage.workerId).filter(Boolean);
  let upkeepMonthCopper = 0;
  for (const building of inputs.buildings) {
    if (hiddenBuildings.has(String(building.id))) continue;
    const blocker = inputs.oldBlockers.buildings?.[building.id] ?? {};
    if (blocker.mothballed) continue;
    upkeepMonthCopper += Math.max(0, Math.floor(this._safeNumber(building.baseUpkeepMonthlyCopper, 0)));
    for (const fn of building.functions ?? []) {
      if (fn?.active === false || this._safeNumber(blocker.baseDebtCopper, 0) > 0) continue;
      if (publicOnly && (fn.visibility === "gm"
        || !canReadWorkTarget(holding, { sourceId: building.id, functionId: fn.id }, { isGM: false }))) continue;
      if (this._safeNumber(blocker.operatingByFunction?.[fn.id]?.debtCopper, 0) > 0) continue;
      upkeepMonthCopper += Math.max(0, Math.floor(this._safeNumber(fn.operatingUpkeepMonthlyCopper, 0)));
    }
  }

  const treasuryCopper = this._moneyCopper(holding);
  const prepared = prepareFinancePeriod({
    finance: holding?.finance,
    treasuryCopper,
    workers: inputs.workers,
    buildings: inputs.buildings,
    periods: identity.periods,
    periodKey: identity.periodKey,
    periodIndex: identity.periodIndex,
    operationId: `finance-projection:${String(holding?.id ?? "holding")}:${identity.periodKey}`,
    createdAt: ""
  });
  const viewHolding = publicOnly ? publicTreasuryHolding(holding) : holding;
  let projection = prepared;
  let oldBlockers = inputs.oldBlockers;
  if (publicOnly) {
    const scope = { currentPeriodKey: identity.periodKey, currentPeriodIndex: identity.periodIndex };
    const finance = { ...prepared.planned.finance, settlementRuns: [],
      obligations: publicObligations(prepared.planned.finance.obligations, hiddenPeople, hiddenBuildings, holding) };
    const allocation = allocateFinanceObligations({ ...scope, finance, treasuryCopper, operationId: "public-finance-projection" });
    const currentIds = new Set(prepared.currentObligations.map((row) => row.id));
    projection = { ...allocation, currentObligations: allocation.finance.obligations.filter((row) => currentIds.has(row.id)),
      invalidWorkerIds, blockers: financeObligationBlockers({ finance: allocation.finance }) };
    oldBlockers = financeObligationBlockers({ ...scope, finance: viewHolding.finance, includeCurrent: false });
  }
  const financeContext = typeof this._financeExecutionContext === "function"
    ? this._financeExecutionContext(projection, { oldBlockers, plannedWorkers: scopedWorkers, periodQd: 40 })
    : null;
  const workerContext = hasLegacyBuilding && typeof this._economyWorkerContext === "function"
    ? this._economyWorkerContext(viewHolding, { financeContext })
    : null;
  const blockedWorkers = new Set(financeContext?.blockedWorkerIds ?? []);
  const plannedQdByTarget = new Map();
  for (const worker of scopedWorkers) {
    if (blockedWorkers.has(String(worker.id))) continue;
    for (const assignment of worker.assignments ?? []) {
      const key = productionTargetKey(assignment);
      const qd = Math.max(0, Number(assignment.normalQd ?? 0) + Number(assignment.overtimeQd ?? 0));
      if (qd > 0) plannedQdByTarget.set(key, (plannedQdByTarget.get(key) ?? 0) + qd);
    }
  }
  const moneyBuildings = (viewHolding.buildings?.list ?? []).flatMap((building) => {
    if (building?.production?.version === 2) {
      const income = v74FixedIncomeForBuilding(viewHolding, building, plannedQdByTarget, projection.blockers ?? oldBlockers);
      return income ? [{ name: building.name || "Без названия", income }] : [];
    }
    if (financeContext && !this._financeFunctionAllowed(financeContext, building, "income")) return [];
    const income = this._buildingMoneyIncome(building, viewHolding, workerContext);
    return income ? [{ name: building.name || "Без названия", income }] : [];
  });
  const incomeTenDayCopper = moneyBuildings.reduce((sum, row) => sum + row.income, 0);
  const currentDueCopper = projection.currentObligations.reduce((sum, row) => sum + Math.max(0, this._safeNumber(row?.dueCopper, 0)), 0);
  const currentOutstandingCopper = projection.currentObligations.reduce((sum, row) => sum + financeObligationOutstandingCopper(row), 0);
  return {
    identity,
    salaryTenDayCopper,
    salaryMonthCopper: salaryTenDayCopper * 3,
    upkeepMonthCopper,
    incomeTenDayCopper,
    moneyBuildings,
    paidWorkerIds,
    volunteerWorkerIds,
    invalidWorkerIds,
    currentDueCopper,
    currentOutstandingCopper,
    projectedPaidCopper: projection.paidCopper,
    projectedTreasuryCopper: projection.treasuryCopper,
    blockedWorkerIds: [...(financeContext?.blockedWorkerIds ?? [])].filter((id) => !publicOnly || scopedWorkerIds.has(id))
  };
},

_prepareTotals(holding, _workerContext = null, options = {}) {
  if (!holding) return { salary: 0, salaryTenDay: 0, salaryMonth: 0, upkeepMonth: 0, incomeTenDay: 0, projectedBalanceMonth: 0, population: 0, peopleRows: 0, buildingsRows: 0, specialRows: 0, storageRows: 0 };
  const publicOnly = Boolean(options?.publicOnly ?? (typeof game !== "undefined" ? game?.user?.isGM !== true : false));
  const scopedHolding = publicOnly ? publicTreasuryHolding(holding) : holding;
  const people = (scopedHolding.people?.list ?? []).filter((person) => isResidentInPopulation(person, scopedHolding));
  const buildings = scopedHolding.buildings?.list ?? [];
  const projection = this._canonicalFinanceProjection(holding, { publicOnly }) ?? {
    salaryTenDayCopper: 0,
    salaryMonthCopper: 0,
    upkeepMonthCopper: 0,
    incomeTenDayCopper: 0,
    paidWorkerIds: [],
    volunteerWorkerIds: [],
    invalidWorkerIds: [],
    currentDueCopper: 0,
    currentOutstandingCopper: 0,
    projectedPaidCopper: 0,
    projectedTreasuryCopper: this._moneyCopper(scopedHolding),
    blockedWorkerIds: []
  };
  const salaryTenDay = Math.max(0, this._safeNumber(projection.salaryTenDayCopper, 0));
  const salaryMonth = Math.max(0, this._safeNumber(projection.salaryMonthCopper, salaryTenDay * 3));
  const upkeepMonth = Math.max(0, this._safeNumber(projection.upkeepMonthCopper, 0));
  const incomeTenDay = Math.max(0, this._safeNumber(projection.incomeTenDayCopper, 0));
  return {
    salary: salaryTenDay / 10,
    salaryTenDay,
    salaryMonth,
    upkeepMonth,
    incomeTenDay,
    projectedBalanceMonth: incomeTenDay * 3 - salaryMonth - upkeepMonth,
    population: people.length,
    peopleRows: people.length,
    buildingsRows: buildings.length,
    specialRows: scopedHolding.special?.list?.length ?? 0,
    storageRows: scopedHolding.storage?.resources?.length ?? 0,
    paidPeopleCount: projection.paidWorkerIds.length,
    unpaidPeopleCount: Math.max(0, people.length - projection.paidWorkerIds.length),
    financeProjection: projection
  };
},

_financeSummary(holding, totalsArg = null, workerContext = null, options = {}) {
  const publicOnly = Boolean(options?.publicOnly ?? (typeof game !== "undefined" ? game?.user?.isGM !== true : false));
  const scopedHolding = publicOnly ? publicTreasuryHolding(holding) : holding;
  const scopedContext = publicOnly ? null : workerContext;
  const totals = totalsArg ?? this._prepareTotals(holding, scopedContext, { publicOnly });
  const moneyBuildings = totals.financeProjection?.moneyBuildings ?? (scopedHolding?.buildings?.list ?? [])
    .map((building) => ({ name: building.name || "Без названия", income: this._buildingMoneyIncome(building, scopedHolding, scopedContext) }))
    .filter((item) => item.income);

  const treasury = this._moneyContext(holding);
  const resources = Array.isArray(holding?.storage?.resources) ? holding.storage.resources : [];
  const items = Array.isArray(holding?.storage?.items) ? holding.storage.items : [];
  let saleStockCopper = 0;
  let saleResourceLots = 0;
  let saleItemLots = 0;
  for (const row of resources) {
    if (!row?.forSale) continue;
    const qty = Math.max(0, this._safeNumber(row.qty, row.quantity ?? 0));
    const price = Math.max(0, this._resourcePriceCopper(row));
    if (qty > 0 && price > 0) {
      saleResourceLots += 1;
      saleStockCopper += qty * price;
    }
  }
  for (const row of items) {
    if (!row?.forSale) continue;
    const qty = Math.max(0, this._safeNumber(row.qty, row.quantity ?? 1));
    const price = Math.max(0, this._itemPriceCopper(row));
    if (qty > 0 && price > 0) {
      saleItemLots += 1;
      saleStockCopper += qty * price;
    }
  }

  const salaryMonthCopper = totals.salaryMonth;
  const upkeepMonthCopper = totals.upkeepMonth;
  const incomeMonthCopper = totals.incomeTenDay * 3;
  const monthlyNetCopper = incomeMonthCopper - salaryMonthCopper - upkeepMonthCopper;
  const dailyBurn = (salaryMonthCopper + upkeepMonthCopper - incomeMonthCopper) / 30;
  const runwayDays = dailyBurn > 0 ? Math.floor(treasury.totalCopper / dailyBurn) : Infinity;
  const people = (scopedHolding?.people?.list ?? []).filter((person) => isResidentInPopulation(person, scopedHolding));
  const paidPeopleCount = Math.max(0, Math.floor(this._safeNumber(totals.paidPeopleCount, 0)));
  const unpaidPeopleCount = Math.max(0, Math.floor(this._safeNumber(totals.unpaidPeopleCount, people.length - paidPeopleCount)));
  const ledgerRows = [
    { label: "Зарплата", amount: -salaryMonthCopper, class: "expense" },
    { label: "Содержание зданий", amount: -upkeepMonthCopper, class: "expense" },
    { label: "Пассивный доход", amount: incomeMonthCopper, class: "income" },
    { label: "Итоговый прогноз", amount: monthlyNetCopper, class: monthlyNetCopper >= 0 ? "income" : "expense" }
  ].filter((row) => row.amount !== 0).map((row) => ({ ...row, text: `${row.amount > 0 ? "+" : row.amount < 0 ? "−" : ""}${this._formatCopperCurrency(Math.abs(row.amount))}` }));

  return {
    ...totals,
    salaryText: this._formatCopperCurrency(totals.salary),
    salaryTenDayText: this._formatCopperCurrency(totals.salaryTenDay),
    salaryMonthText: this._formatCopperCurrency(salaryMonthCopper),
    upkeepMonthText: this._formatCopperCurrency(upkeepMonthCopper),
    incomeTenDayText: this._formatCopperCurrency(totals.incomeTenDay),
    incomeMonthText: this._formatCopperCurrency(incomeMonthCopper),
    monthlyNetCopper,
    monthlyNetText: `${monthlyNetCopper > 0 ? "+" : monthlyNetCopper < 0 ? "−" : ""}${this._formatCopperCurrency(Math.abs(monthlyNetCopper))}`,
    monthlyNetClass: monthlyNetCopper > 0 ? "positive" : (monthlyNetCopper < 0 ? "negative" : "neutral"),
    treasuryText: treasury.text,
    runwayDays: Number.isFinite(runwayDays) ? runwayDays : null,
    runwayText: Number.isFinite(runwayDays) ? `${runwayDays} дн.` : "∞",
    saleStockCopper,
    saleStockText: this._formatCopperCurrency(saleStockCopper),
    saleResourceLots,
    saleItemLots,
    paidPeopleCount,
    unpaidPeopleCount,
    tradeBuildingCount: moneyBuildings.length,
    ledgerRows,
    hasLedgerRows: ledgerRows.length > 0,
    moneyBuildings,
    controls: this._financeControlsContext?.(scopedHolding) ?? { canManage: false, rows: [], count: 0, hasRows: false },
    productionPreview: []
  };
},

_normalizeStorageRoomId(value = "outdoors") {
  const id = String(value ?? "").trim();
  return id || "outdoors";
},

_moneyCopper(holding) {
  if (!holding?.storage) return 0;
  return Math.max(0, Math.floor(this._safeNumber(holding.storage.moneyCopper ?? 0, 0)));
},

_setMoneyCopper(holding, value = 0) {
  if (!holding.storage) holding.storage = { notes: "", resources: [], moneyCopper: 0, log: [] };
  holding.storage.moneyCopper = Math.max(0, Math.floor(this._safeNumber(value, 0)));
  return holding.storage.moneyCopper;
},

_addMoney(holding, amount = 0) {
  const delta = Math.floor(this._safeNumber(amount, 0));
  if (!delta) return this._moneyCopper(holding);
  return this._setMoneyCopper(holding, this._moneyCopper(holding) + delta);
},

_moneyContext(holding) {
  const { totalCopper, gold, silver, copper } = copperDenominations(this._moneyCopper(holding));
  return {
    totalCopper,
    gold,
    silver,
    copper,
    text: `${gold} ЗМ · ${silver} СМ · ${copper} ММ`,
    compactText: `${gold}/${silver}/${copper}`
  };
},

_formatCopperCurrency(value = 0) {
  return formatCopperCurrency(this._safeNumber(value, 0));
},

_parseCurrencyCost(value = "") {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  const text = String(value ?? "").trim();
  if (!text) return 0;
  let total = 0;
  let matched = false;
  const rx = /([-+]?\d+(?:[.,]\d+)?)\s*([a-zA-Zа-яА-Я]+)?/g;
  for (const match of text.matchAll(rx)) {
    const amount = Number(String(match[1]).replace(",", "."));
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const unit = String(match[2] ?? "C").trim().toLowerCase();
    let multiplier = 1;
    if (["g", "gp", "gold", "з", "зм"].includes(unit)) multiplier = 100;
    else if (["s", "sp", "silver", "с", "см"].includes(unit)) multiplier = 10;
    else if (["c", "cp", "copper", "м", "мм"].includes(unit)) multiplier = 1;
    total += amount * multiplier;
    matched = true;
  }
  if (!matched) {
    const fallback = Number(text.replace(",", ".").replace(/[^0-9.+-]/g, ""));
    return Number.isFinite(fallback) ? Math.max(0, Math.floor(fallback)) : 0;
  }
  return Math.max(0, Math.floor(total));
},

_resourcePriceCopper(row = {}) {
  const id = storageResourceId(row);
  if (id !== "custom") return resourceBasePriceCopper(id);
  return this._parseCurrencyCost(row.basePriceCopper ?? row.cost ?? row.itemData?.system?.cost ?? "");
},

_itemPriceCopper(row = {}) {
  return this._parseCurrencyCost(row.cost ?? row.itemData?.system?.cost ?? row.system?.cost ?? "");
}
};
