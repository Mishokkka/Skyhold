// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { DEFAULT_NORMAL_LABOR_QD, normalLaborQdPerTenday } from "../../../data/labor-budget.js";
import {
  buildingAcceptsWorkers,
  buildingMinOperationalQd,
  productionPreparationGoal
} from "../../../data/labor-model.js";
import { militaryDailyWage } from "../../../engines/economy/military-wages.js";
import { personnelOfficeCashback } from "../../../engines/economy/personnel-office.js";
import { sellerQualification } from "../../../engines/workers/seller-qualification.js";
import { rollD6Pool } from "../../../core/helpers.js";
import { scaleProductionCosts } from "../../../core/production-expenses.js";
import { advanceBuildingProject, buildingOperationalState } from "../../../core/building-state.js";
import { buildingProductionOperations, hiddenBuildingIds, productionOperationFunctionId } from "../../../data/access-guard.js";
import { isMedicalBuilding } from "../../../core/building-specials.js";
import { buildingActiveWorkerSummary, buildingServiceFunctionId, withSettledTendayIndex } from "../../../engines/economy/building-service.js";
import { evaluateArithmeticExpression, rollInlineDice } from "../../../core/formula.js";
import {
  normalizeResourceId,
  storageResourceId,
  resourceDef,
  resourceLabel
} from "../../../core/resources.js";
import {
  availableResourceBatchInventory,
  availableResourceRowQuantity,
  isResourceBatchPeriodActive,
  syncResourceRowBatches,
  setResourceBatchPeriodStep,
  takeResourceBatchById
} from "../../../core/resource-batches.js";
import {
  summarizeConstructionReport,
  summarizeEconomyReport,
  summarizeFoodReport,
  summarizeSignedLines,
  summarizeSkippedLines,
  summarizeTradeReport,
  summarizeTreasuryReport
} from "../../../engines/economy/report.js";
import { runConstruction } from "../../../engines/economy/construction.js";
import { constructionCenterSuccessBonus } from "../../../engines/economy/construction-center.js";
import {
  constructionAttemptGate,
  constructionPeriodForHolding,
  resolveConstructionAttempt
} from "../../../engines/economy/construction-stages.js";
import { isFoodResource, runFoodConsumption } from "../../../engines/economy/food-consumption.js";
import { foodRationTarget, foodRationTierLabel, normalizeFoodRationUnits, resolveFoodRation } from "../../../engines/economy/food-rations.js";
import { isResidentInPopulation } from "../../../data/resident-presence.js";
import {
  applySettlementHunger,
  hungerPenaltyFactor,
  normalizeHungerLevel,
  settlementHungerFactor
} from "../../../engines/economy/hunger.js";
import { advanceCollectionWork, finishProductionCollection, runProductionCycle } from "../../../engines/economy/production-cycle.js";
import { refundProductionInputs } from "../../../engines/economy/production-inputs.js";
import {
  CONSTRUCTION_LEADER_WAGE_DAILY_COPPER,
  CONSTRUCTION_WORKER_WAGE_DAILY_COPPER
} from "../../../engines/workers/construction-leadership.js";
import { buildingCompositionStatus } from "../../../engines/workers/building-qualification.js";
import { runTrade } from "../../../engines/economy/trade.js";
import { foundryRollClass } from "../../../integrations/foundry-runtime.js";
import { runTreasuryCosts } from "../../../engines/economy/treasury-costs.js";
import {
  calculatePlannedWorkerWage,
  financeObligationBlockers,
  financeObligationOutstandingCopper,
  reconcileFinanceObligationOrphans
} from "../../../engines/economy/finance-obligations.js";
import { financePeriodIdentity, plannedWorkerQd, prepareFinancePeriod } from "../../../engines/economy/finance-period.js";
import { appendEconomyLedger, economyLedgerTotals, normalizeEconomyLedger } from "../../../engines/economy/ledger.js";
import { addCalendariaQd, getCalendariaSeasonSnapshot, getCalendariaSnapshot } from "../../../integrations/calendaria-bridge.js";
import { clone } from "../../../data/utils.js";
import { expireProductionIngredients } from "../../../engines/economy/perishable-storage.js";
import { politicsPeriodIndex } from "../../../engines/politics/rules.js";
import { finishPoliticsPeriod, politicsTributeObligation, preparePoliticsPeriod, refreshPoliticsPeriodEffects } from "../../../engines/politics/period.js";
import { politicsDecisionContext } from "../../politics-decision-context.js";
import { politicsRuntimeEffects } from "../../../engines/politics/runtime-effects.js";
import { appendHoldingOperation } from "../../../data/operations.js";
import { hasConfirmedWorkedFunction, hasOperationalBuildingFunction } from "../../../engines/production/building-queries.js";
import {
  allocatedBuildingQd, functionDailyRate, remainingCollectionQd, targetAllowsOvertime,
  buildWorkAllocationTargets,
  buildingWorkerIds,
  buildPlannedWorkSlots,
  plannedAssignmentQd,
  validateHoldingWorkAllocations,
  workFunctionMatches,
  workFunctionScope
} from "../../../data/work-allocations.js";

async function advanceTendayBanking(holding, qd, report) {
  if (holding.special?.banking?.loans?.some((loan) => loan.status !== "paid")) {
    const { advanceBankLoans } = await import("../../../engines/economy/banking.js");
    for (const row of advanceBankLoans(holding, qd)) {
      const text = `${row.bankName}: начислено ${row.interestCopper} ММ процентов; долг ${row.balanceCopper} ММ${row.overdue ? "; просрочен" : ""}.`;
      report.treasury.lines.push(text);
      appendEconomyLedger(report, { domain: "bank", kind: "notice", name: "Состояние займа", note: text,
        status: row.overdue ? "pending" : "", meta: { loanId: row.loanId } });
    }
  }
  if (holding.special?.banking?.deposits?.some((row) => row.status === "active" && row.kind === "term")) {
    const { advanceBankDeposits } = await import("../../../engines/economy/bank-deposits.js");
    for (const row of advanceBankDeposits(holding, qd)) {
      const text = `${row.bankName}: начислено ${row.interestCopper} ММ по вкладу; сумма ${row.totalCopper} ММ${row.matured ? "; срок завершён, доступно снятие" : ""}.`;
      report.treasury.lines.push(text);
      appendEconomyLedger(report, { domain: "bank", kind: "notice", name: "Состояние вклада", note: text, meta: { depositId: row.depositId } });
    }
  }
}

export const FinanceEconomyDomain = {
async _tendayReadinessContext(holding, { foodProjection: suppliedFoodProjection = null } = {}) {
  if (!holding) return { ready: false, alerts: [], alertCount: 0 };
  const living = (holding?.people?.list ?? []).filter((person) => isResidentInPopulation(person, holding));
  const foodStored = (holding?.storage?.resources ?? [])
    .filter((row) => this._isFoodResource(row))
    .reduce((sum, row) => sum + availableResourceRowQuantity(row, holding), 0);
  const foodProjection = suppliedFoodProjection ?? await this._projectTendayFood(holding);
  const foodAvailable = foodProjection.available;
  const foodProduced = Math.max(0, foodAvailable - foodStored);
  const foodNeeded = foodProjection.needed ?? foodRationTarget({
    residents: living.length, days: 10, unitsPerTenday: holding.gm?.food?.rationUnitsPerResident,
    multiplier: politicsRuntimeEffects(holding)?.foodMultiplier ?? 1
  });
  const injured = living.filter((person) => this._safeNumber(person?.injuredDays, 0) > 0).length;
  const hidden = hiddenBuildingIds(holding);
  const buildings = (holding?.buildings?.list ?? []).filter(building => !hidden.has(String(building.id)));
  const damaged = buildings.filter((building) => {
    const state = buildingOperationalState(building);
    return state.lifecycle === "active" && state.condition !== "intact";
  });
  const projectsWithoutCrew = buildings.filter((building) => {
    const state = buildingOperationalState(building);
    const project = state.lifecycle === "planned" || state.lifecycle === "building" || state.repairActive;
    return project && !String(building?.constructionCrewId ?? "").trim();
  });
  const alerts = [];
  if (foodAvailable < foodNeeded) alerts.push({ key: "food", severity: "danger", icon: "fa-solid fa-bowl-food", title: "Не хватает пищи", text: `${foodAvailable}/${foodNeeded} с учётом прогнозируемого производства${foodProduced ? ` (+${foodProduced})` : ""}; дефицит ${foodNeeded - foodAvailable}.` });
  if (projectsWithoutCrew.length) alerts.push({ key: "projects", severity: "danger", icon: "fa-solid fa-person-digging", title: "Проекты без бригады", text: `${projectsWithoutCrew.length}: ${projectsWithoutCrew.slice(0, 3).map((row) => row.name || "Объект").join(", ")}.` });
  if (damaged.length) alerts.push({ key: "damage", severity: "warning", icon: "fa-solid fa-house-crack", title: "Повреждённые здания", text: `${damaged.length} зданий повреждено или разрушено.` });
  if (injured) alerts.push({ key: "injured", severity: "info", icon: "fa-solid fa-user-injured", title: "Раненые жители", text: `${injured} жителей продолжат восстановление в течение десятника.` });
  return {
    ready: !alerts.some((alert) => alert.severity === "danger"),
    alerts,
    alertCount: alerts.length,
    foodAvailable,
    foodStored,
    foodProduced,
    foodNeeded,
    statusLabel: alerts.length ? (alerts.some((alert) => alert.severity === "danger") ? "Требует внимания" : "Есть предупреждения") : "Готово к десятнику"
  };
},

_expectedFormulaTotal(formula = "", data = {}) {
  const substituted = String(formula ?? "").replace(/@([a-zA-Z0-9_]+)/g, (_match, key) => String(this._safeNumber(data?.[key], 0)));
  const averaged = substituted.replace(/(\d*)d(\d+)/gi, (_match, countText, sidesText) => {
    const count = Math.max(1, Number(countText) || 1);
    const sides = Math.max(1, Number(sidesText) || 1);
    return String(count * (sides + 1) / 2);
  });
  try { return Math.max(0, Number(evaluateArithmeticExpression(averaged || "0")) || 0); }
  catch (_error) { return 0; }
},

async _expectedLineOutputForCycle(line, context = {}) {
  const base = Math.max(0, this._safeNumber(line?.outputQty ?? line?.output ?? line?.quantity, 1));
  if (!String(line?.formula ?? "").trim()) return { qty: Math.floor(base), formula: "" };
  const total = this._expectedFormulaTotal(line.formula, { ...context, base });
  return { qty: Math.max(0, Math.floor(total)), formula: "" };
},

async _projectTendayFood(holding) {
  const preview = clone(holding);
  const { runTendayCycleV74 } = await import("../../../engines/production/tenday-v74.js");
  const result = await runTendayCycleV74({ holdings: [preview], meta: {}, catalog: {} }, preview,
    { operationId: "food-projection" }, { advanceTransport: () => Object.assign([], { entries: [] }), blockOnShipFailure: false });
  const available = Number(result?.report?.food?.availableBeforeConsumption) || 0;
  return { available, report: result?.report ?? {} };
},

_tradeDependencies({ random = () => Math.random(), financeContext = null } = {}) {
  return {
    safeNumber: (value, fallback = 0) => this._safeNumber(value, fallback),
    random,
    buildingStatus: (building) => this._buildingStatus(building),
    buildingFunctions: (building) => {
      const functions = this._buildingFunctions(building);
      return { ...functions, income: functions.income && this._financeFunctionAllowed(financeContext, building, "income") };
    },
    reputationTotal: (holding) => this._reputationSummary(holding).total,
    tradeCandidateFilters: (building) => this._tradeCandidateFilters(building),
    tradeCandidates: (holding, filters) => this._tradeCandidates(holding, filters),
    tradeCandidateQuantity: (candidate) => this._tradeCandidateQuantity(candidate),
    tradeUnitSalePrice: (basePrice, efficiency) => this._tradeUnitSalePrice(basePrice, efficiency),
    assignedBuildingPeople: (holding, building, workerContext) => this._activeAssignedBuildingPeople(holding, building, workerContext, "income"),
    personBuildingEfficiency: (holding, building, person, workerContext) => this._personBuildingEfficiency(holding, building, person, workerContext, { purpose: "service" }),
    rollFormulaTotal: (formula, context) => this._rollFormulaTotal(formula, context),
    reduceTradeCandidate: (candidate, amount) => this._reduceTradeCandidate(candidate, amount),
    addMoney: (holding, amount) => this._addMoney(holding, amount),
    itemQuantity: (row) => this._itemQuantity(row),
    appendLedger: (report, entries) => appendEconomyLedger(report, entries)
  };
},

async _runTradeForQd(holding, qd = 0, report = null, workerContext = null, { random = () => Math.random(), financeContext = null } = {}) {
  const context = workerContext ?? this._economyWorkerContext(holding);
  return runTrade({
    holding,
    qd,
    report,
    workerContext: context,
    dependencies: this._tradeDependencies({ random, financeContext })
  });
},

_pushProductionPlacement(report, holding, sourceName, resourceName, placements = [], extra = "", resourceId = "", { note = extra, sourceId } = {}) {
  const normalizedResourceId = normalizeResourceId(resourceId, resourceName);
  for (const item of placements) {
    const room = item.roomId ? this._storageRoomLabel(holding, item.roomId) : "Счетчик денег";
    const overflow = item.overflowFrom ? ` (переполнение: ${this._storageRoomLabel(holding, item.overflowFrom)})` : "";
    report.produced.push(`${sourceName}: ${resourceName} +${this._formatNumber(item.qty)}${extra} → ${room}${overflow}.`);
    appendEconomyLedger(report, {
      domain: "production",
      kind: normalizedResourceId === "money" ? "money" : "resource",
      resourceId: normalizedResourceId,
      name: resourceName,
      qty: item.qty,
      roomId: item.roomId,
      sourceId,
      source: sourceName,
      note: [note.trim(), item.overflowFrom ? `переполнение: ${this._storageRoomLabel(holding, item.overflowFrom)}` : ""].filter(Boolean).join("; ")
    });
  }
},

_recordMeaningfulResult(report, building, functionId) {
  const results = report.meaningfulResultsBySource ??= Object.create(null);
  (results[String(building.id)] ??= {})[functionId] = true;
},

async _rollFormulaTotal(formula = "", data = {}) {
  const raw = String(formula ?? "").trim();
  if (!raw) return { total: null, result: "" };
  const substituted = raw.replace(/@([a-zA-Z0-9_]+)/g, (_match, key) => {
    return String(this._safeNumber(data?.[key], 0));
  });
  try {
    const roll = new (foundryRollClass())(substituted);
    await roll.evaluate();
    return { total: Number(roll.total) || 0, result: roll.result ?? substituted };
  } catch (error) {
    console.warn("FBL Skyhold | Formula roll failed", raw, error);
  }
  const arithmetic = rollInlineDice(substituted);
  try {
    // Формула уже очищена от всего, кроме чисел и базовых операторов.
    const total = evaluateArithmeticExpression(arithmetic || "0");
    const result = arithmetic === substituted ? substituted : `${substituted} = ${arithmetic}`;
    return { total: Number(total) || 0, result };
  } catch (_error) {
    return { total: 0, result: `ошибка формулы: ${raw}` };
  }
},

_formatNumber(value = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return "0";
  if (Number.isInteger(numeric)) return String(numeric);
  return String(Number(numeric.toFixed(2)));
},

_workQdPerWorker(periodQd = 0) {
  const qd = Math.max(0, Math.floor(this._safeNumber(periodQd, 0)));
  const fullDays = Math.floor(qd / 4);
  const rest = qd % 4;
  return fullDays * 2 + Math.min(rest, 2);
},

_periodLabel(periodQd = 0) {
  const qd = Math.max(0, Math.floor(this._safeNumber(periodQd, 0)));
  if (qd === 1) return "1 QD";
  if (qd === 4) return "1 день";
  if (qd === 40) return "десятник";
  return `${qd} QD`;
},

_financeFunctionKey(buildingId = "", functionId = "") {
  return `${String(buildingId ?? "")}::${String(functionId ?? "")}`;
},

_financeLineFunctionId(line = {}, index = 0) {
  return `production:${String(line?.id ?? `line-${index + 1}`)}`;
},

_buildingBaseUpkeepMonthlyCopper(holding, building = {}) {
  const templateId = String(building?.templateId ?? building?.id ?? "").trim();
  if (templateId !== "laputa-excavated-crypt") {
    return Math.max(0, Math.floor(this._safeNumber(building?.baseUpkeepMonthlyCopper, 0)));
  }
  const roomId = String(building?.id ?? "").trim();
  const occupied = [...(holding?.storage?.resources ?? []), ...(holding?.storage?.items ?? [])].some((row) => (
    String(row?.roomId ?? row?.storageRoomId ?? "") === roomId
    && this._safeNumber(row?.qty ?? row?.quantity ?? row?.count, 0) > 0
  ));
  return occupied ? 18 : 0;
},

_financeFunctionAllowed(financeContext = null, building = {}, functionId = "") {
  if (!financeContext) return true;
  const buildingId = String(building?.id ?? "");
  if (financeContext.mothballedBuildingIds?.has(buildingId)) return false;
  if (financeContext.baseBlockedBuildingIds?.has(buildingId)) return false;
  return !financeContext.operatingBlockedFunctionKeys?.has(this._financeFunctionKey(buildingId, "operation"))
    && !financeContext.operatingBlockedFunctionKeys?.has(this._financeFunctionKey(buildingId, functionId));
},

_financePlanInputs(holding, periodQd, identity, { legacyBuildingsOnly = false } = {}) {
  const normalLaborBudget = normalLaborQdPerTenday(holding);
  const finance = holding?.finance ?? {};
  const oldBlockers = financeObligationBlockers({
    finance,
    currentPeriodKey: identity.periodKey,
    currentPeriodIndex: identity.periodIndex,
    includeCurrent: false
  });
  const people = (holding?.people?.list ?? []).filter((person) => (
    person && isResidentInPopulation(person, holding) && this._safeNumber(person?.injuredDays, 0) <= 0
    && (!this._canResidentWork || this._canResidentWork(person, holding))
  ));
  const peopleById = new Map(people.map((person) => [String(person.id ?? ""), person]));
  const buildingsById = new Map();
  const buildingsByAssignment = new Map();
  const buildingPlans = [];

  for (const building of holding?.buildings?.list ?? []) {
    const buildingId = String(building?.id ?? "");
    if (legacyBuildingsOnly && building?.production?.version === 2) continue;
    if (!buildingId || this._buildingStatus(building).value !== "built") continue;
    buildingsById.set(buildingId, building);
    buildingsByAssignment.set(buildingId, building);
    if (building?.name) buildingsByAssignment.set(String(building.name), building);
    const rawFunctions = this._buildingFunctions(building);
    const functions = [];
    const acceptsWorkers = buildingAcceptsWorkers(building);
    if (rawFunctions.production) {
      const lines = this._isAgricultureBuilding(building)
        ? []
        : (Array.isArray(building?.productionLines) ? building.productionLines : []);
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const pendingCollection = line?.requiresCollection === true && this._safeNumber(line?.pendingQty, 0) > 0;
        if (line?.active === false && !pendingCollection) continue;
        functions.push({
          id: this._financeLineFunctionId(line, index),
          name: String(line?.mode ?? line?.resource ?? `Линия ${index + 1}`),
          active: true,
          source: String(line?.source ?? "workers"),
          workerCollection: line?.requiresCollection === true && this._safeNumber(line?.collectQd, 0) > 0,
          overtime: Boolean(line?.overtime),
          wageDailyCopper: Math.max(0, Math.floor(this._safeNumber(line?.wageDailyCopper, 0))),
          operatingUpkeepMonthlyCopper: Math.max(0, Math.floor(this._safeNumber(
            line?.operatingUpkeepMonthlyCopper,
            0
          )))
        });
      }
      const livestockFunction = this._livestockFinanceFunction(building);
      if (livestockFunction) functions.push(livestockFunction);
      const agricultureFunction = this._agricultureFinanceFunction(building, holding, periodQd);
      if (agricultureFunction) functions.push(agricultureFunction);
    }
    if (rawFunctions.income && acceptsWorkers) {
      functions.push({
        id: "income",
        name: "Доход и внутренняя торговля",
        active: true,
        source: "workers",
        overtime: false,
        wageDailyCopper: Math.max(0, Math.floor(this._safeNumber(building?.income?.wageDailyCopper, 0))),
        operatingUpkeepMonthlyCopper: Math.max(0, Math.floor(this._safeNumber(
          building?.income?.operatingUpkeepMonthlyCopper,
          0
        )))
      });
    }
    const staffedFunctions = [
      [rawFunctions.defense, "defense", "Оборона"],
      [rawFunctions.culture, "culture", "Услуги учреждения"],
      [rawFunctions.storage, "storage", "Охрана и работа склада"],
      [rawFunctions.housing, "housing", "Уход за жильём"],
      [isMedicalBuilding(building), "medical", "Медицинская помощь"]
    ];
    if (acceptsWorkers) {
      for (const [enabled, id, name] of staffedFunctions) {
        if (!enabled || functions.some((fn) => fn.id === id)) continue;
        functions.push({
          id,
          name,
          active: true,
          source: "workers",
          overtime: targetAllowsOvertime(building, id),
          wageDailyCopper: Math.max(0, Math.floor(this._safeNumber(building?.wageDailyCopper, 0))),
          operatingUpkeepMonthlyCopper: 0
        });
      }
    }
    functions.push({ id: "operation", name: "Общая эксплуатация здания", active: false, source: "shared",
      operatingUpkeepMonthlyCopper: Math.max(0, Math.floor(this._safeNumber(building?.operatingUpkeepMonthlyCopper, 0))) });
    buildingPlans.push({
      id: buildingId,
      name: String(building?.name ?? "Здание"),
      built: true,
      baseUpkeepMonthlyCopper: this._buildingBaseUpkeepMonthlyCopper(holding, building),
      gmPriority: building?.financePriority,
      functions
    });
  }

  const crews = new Map((holding?.constructionCrews ?? []).map((crew) => [String(crew?.id ?? ""), crew]));
  const activeCrewIds = new Set((holding?.buildings?.list ?? [])
    .filter((building) => {
      const state = buildingOperationalState(building);
      return state.repairActive || ["planned", "building"].includes(state.lifecycle);
    })
    .map((building) => String(building?.constructionCrewId ?? ""))
    .filter(Boolean));
  const workAllocationCheck = validateHoldingWorkAllocations(holding, { includeIdleCollection: true });
  const buildingPlanById = new Map(buildingPlans.map((building) => [String(building.id), building]));
  const workers = [];
  for (const person of people) {
    const workerId = String(person?.id ?? "");
    if (!workerId || oldBlockers.workers[workerId]?.blocked) continue;
    const childWorker = this._isChildResident?.(person) === true;
    const post = String(person?.workAssignment ?? "").trim();
    const protectedAssignment = post.startsWith("construction") || ["soldier", "defenseCommander", "other", "sheriff"].includes(post) || post.startsWith("ship:");
    const normalQdPerTenday = protectedAssignment ? DEFAULT_NORMAL_LABOR_QD : normalLaborBudget;
    const normalQdPerDay = childWorker ? 1 : 2;
    const overtimeQdPerDay = childWorker ? 0 : 1;
    const periodCapacity = plannedWorkerQd(periodQd, {
      overtime: overtimeQdPerDay > 0,
      normalQdPerDay,
      overtimeQdPerDay,
      normalQdPerTenday
    });
    const workerBase = {
      id: workerId,
      name: String(person?.name ?? "Житель"),
      recipientKind: "resident",
      wageOverrideCopper: person?.wageDailyOverrideCopper,
      volunteer: person?.volunteerLabor === true,
      volunteerReason: String(person?.volunteerReason ?? ""),
      gmPriority: person?.financePriority,
      maximumNormalQd: periodCapacity.normalQd,
      maximumOvertimeQd: periodCapacity.overtimeQd,
      normalQdPerDay,
      overtimeQdPerDay,
      workingDays: normalQdPerTenday / 2
    };
    if (!protectedAssignment) {
      const validation = workAllocationCheck.plans.get(workerId) ?? { rows: [], issues: [] };
      const planIssues = workAllocationCheck.issues.filter((issue) => {
        const personId = String(issue?.personId ?? issue?.workerId ?? "");
        return personId ? personId === workerId
          : issue?.buildingId && validation.rows.some((row) => String(row?.sourceId ?? "") === String(issue.buildingId));
      });
      const assignments = [];
      for (const allocation of validation.rows) {
        const normalQd = Math.max(0, Math.floor(this._safeNumber(allocation?.normalQd, 0)));
        const overtimeQd = Math.max(0, Math.floor(this._safeNumber(allocation?.overtimeQd, 0)));
        if (!normalQd && !overtimeQd) continue;
        const sourceId = String(allocation?.sourceId ?? "");
        const functionId = String(allocation?.functionId ?? "");
        const buildingPlan = buildingPlanById.get(sourceId);
        const building = buildingsById.get(sourceId);
        const fn = buildingPlan?.functions?.find((row) => String(row?.id ?? "") === functionId && (row?.source === "workers" || row.workerCollection));
        if (!buildingPlan || !building || !fn) continue;
        const blocker = oldBlockers.buildings[sourceId] ?? {};
        if (blocker.mothballed || blocker.baseDebtCopper > 0 || blocker.operatingByFunction?.operation?.debtCopper > 0 || blocker.operatingByFunction?.[functionId]?.debtCopper > 0) continue;
        assignments.push({
          sourceId,
          functionId,
          normalQd,
          overtimeQd,
          dailyRateCopper: functionDailyRate(building, functionId),
          ...(allocation?.volunteer === true ? { volunteer: true, volunteerReason: String(allocation?.volunteerReason ?? "") } : {})
        });
      }
      if (assignments.length || planIssues.length) workers.push({ ...workerBase, assignments, planIssues });
      continue;
    }

    let sourceId = post;
    let functionId = post;
    let dailyRateCopper = 0;
    if (["soldier", "defenseCommander"].includes(post)) {
      dailyRateCopper = militaryDailyWage(holding, person);
    } else if (post === "other" || post === "sheriff") {
      dailyRateCopper = Math.max(0, Math.floor(this._safeNumber(person?.wageDailyOverrideCopper, 0)));
    } else if (post.startsWith("construction-leader:")) {
      const crewId = post.slice("construction-leader:".length);
      if (!activeCrewIds.has(crewId)) continue;
      sourceId = crewId;
      functionId = "construction-leader";
      dailyRateCopper = CONSTRUCTION_LEADER_WAGE_DAILY_COPPER;
    } else if (post.startsWith("construction:")) {
      const crewId = post.slice("construction:".length);
      if (!activeCrewIds.has(crewId)) continue;
      const crew = crews.get(crewId);
      sourceId = crewId;
      functionId = "construction";
      dailyRateCopper = Math.max(0, Math.floor(this._safeNumber(crew?.wageDailyCopper, 0))) || CONSTRUCTION_WORKER_WAGE_DAILY_COPPER;
    } else if (post === "construction") {
      const crew = [...crews.values()][0];
      if (!crew || !activeCrewIds.has(String(crew.id))) continue;
      sourceId = String(crew.id);
      functionId = "construction";
      dailyRateCopper = Math.max(0, Math.floor(this._safeNumber(crew?.wageDailyCopper, 0))) || CONSTRUCTION_WORKER_WAGE_DAILY_COPPER;
    } else {
      continue;
    }
    const plannedQd = plannedWorkerQd(periodQd, {
      overtime: false,
      normalQdPerDay,
      overtimeQdPerDay,
      normalQdPerTenday
    });
    if (!plannedQd.totalQd) continue;
    workers.push({
      ...workerBase,
      assignments: [{
        sourceId,
        functionId,
        normalQd: plannedQd.normalQd,
        overtimeQd: plannedQd.overtimeQd,
        dailyRateCopper
      }]
    });
  }
  const plannedFunctionKeys = new Set(workers.flatMap((worker) => {
    const priced = calculatePlannedWorkerWage(worker);
    if (!priced.ok) return [];
    return (priced.assignments ?? []).map((assignment) => this._financeFunctionKey(assignment.sourceId, assignment.functionId));
  }));
  for (const building of buildingPlans) {
    for (const fn of building.functions) {
      if (fn.source !== "workers") continue;
      fn.active = plannedFunctionKeys.has(this._financeFunctionKey(building.id, fn.id));
    }
    const shared = building.functions.find((fn) => fn.id === "operation");
    if (shared) shared.active = building.functions.some((fn) => fn.id !== "operation" && fn.active !== false);
  }
  return { workers, buildings: buildingPlans, oldBlockers, peopleById };
},

_financeExecutionContext(result = {}, { oldBlockers = null, plannedWorkers = [], periodQd = 40 } = {}) {
  const blockers = result.blockers ?? { workers: {}, buildings: {} };
  const blockedWorkerIds = new Set([
    ...Object.entries(blockers.workers ?? {}).filter(([, row]) => row?.blocked).map(([id]) => id),
    ...Object.entries(oldBlockers?.workers ?? {}).filter(([, row]) => row?.blocked).map(([id]) => id),
    ...(result.invalidWorkerIds ?? [])
  ]);
  const mothballedBuildingIds = new Set();
  const baseBlockedBuildingIds = new Set();
  const operatingBlockedFunctionKeys = new Set();
  const mergeBuildingBlockers = (source = {}) => {
    for (const [buildingId, row] of Object.entries(source)) {
      if (row?.mothballed) mothballedBuildingIds.add(buildingId);
      if (this._safeNumber(row?.baseDebtCopper, 0) > 0) baseBlockedBuildingIds.add(buildingId);
      for (const [functionId, debt] of Object.entries(row?.operatingByFunction ?? {})) {
        if (this._safeNumber(debt?.debtCopper, 0) > 0) operatingBlockedFunctionKeys.add(this._financeFunctionKey(buildingId, functionId));
      }
    }
  };
  mergeBuildingBlockers(oldBlockers?.buildings);
  mergeBuildingBlockers(blockers.buildings);
  const plannedAssignmentsByWorkerId = new Map();
  const plannedWorkSlotsByWorkerId = new Map();
  for (const worker of plannedWorkers ?? []) {
    const workerId = String(worker?.id ?? "");
    if (!workerId || blockedWorkerIds.has(workerId)) continue;
    const assignments = (worker?.assignments ?? []).map((assignment) => ({
      sourceId: String(assignment?.sourceId ?? ""),
      functionId: String(assignment?.functionId ?? ""),
      normalQd: Math.max(0, Math.floor(this._safeNumber(assignment?.normalQd, 0))),
      overtimeQd: Math.max(0, Math.floor(this._safeNumber(assignment?.overtimeQd, 0)))
    })).filter((assignment) => assignment.sourceId && assignment.functionId && (assignment.normalQd > 0 || assignment.overtimeQd > 0));
    if (assignments.length) {
      plannedAssignmentsByWorkerId.set(workerId, assignments);
      const slots = buildPlannedWorkSlots(assignments, periodQd, {
        normalQdPerDay: worker?.normalQdPerDay,
        workingDays: worker?.workingDays,
        overtimeQdPerDay: worker?.overtimeQdPerDay
      });
      plannedWorkSlotsByWorkerId.set(workerId, slots);
    }
  }
  return {
    blockedWorkerIds,
    mothballedBuildingIds,
    baseBlockedBuildingIds,
    operatingBlockedFunctionKeys,
    plannedAssignmentsByWorkerId,
    spentWorkerQd: new Map(),
    plannedWorkSlotsByWorkerId,
    periodQd: Math.max(0, Math.floor(this._safeNumber(periodQd, 40))),
    result
  };
},

_personnelOfficeCashback(holding, result = {}, inputs = {}, financeContext = null) {
  const offices = (holding?.buildings?.list ?? []).filter((building) => (
    String(building?.templateId ?? building?.id ?? "") === "personnel-office"
    && buildingOperationalState(building).operational
  ));
  if (!offices.length) return { copper: 0, baseCopper: 0, officeIds: [] };
  const coverage = Math.max(0, ...offices.map((building) => {
    if (!this._financeFunctionAllowed(financeContext, building, "income")) return 0;
    const workers = (inputs?.workers ?? []).filter((worker) => (
      !financeContext?.blockedWorkerIds?.has(String(worker?.id ?? ""))
      && (worker?.assignments ?? []).some((assignment) => (
        String(assignment?.sourceId ?? "") === String(building?.id ?? "")
        && String(assignment?.functionId ?? "") === "income"
        && this._safeNumber(assignment?.normalQd, 0) + this._safeNumber(assignment?.overtimeQd, 0) > 0
      ))
    ));
    const qd = workers.reduce((sum, worker) => sum + plannedAssignmentQd(worker?.assignments ?? [], String(building.id), "income"), 0);
    const required = Math.max(1, buildingMinOperationalQd(building));
    return qd >= required ? 1 : 0;
  }));

  return personnelOfficeCashback(result, offices.map(({ id }) => id), coverage > 0);
},

_prepareFinanceForQd(holding, periodQd, report, { operationId = "", createdAt = "" } = {}) {
  const identity = financePeriodIdentity(holding, periodQd);
  const financeOperationId = operationId || `finance:${identity.periodKey}`;
  const reconciled = reconcileFinanceObligationOrphans({
    finance: holding?.finance,
    recipientIdsByKind: {
      resident: (holding?.people?.list ?? []).map((person) => String(person?.id ?? "")).filter(Boolean),
      building: (holding?.buildings?.list ?? []).map((building) => String(building?.id ?? "")).filter(Boolean)
    },
    reconciledAt: createdAt,
    operationId: `${financeOperationId}:orphans`
  });
  holding.finance = reconciled.finance;
  const inputs = this._financePlanInputs(holding, periodQd, identity);
  const tribute = identity.periods === 1
    ? politicsTributeObligation(holding, { ...identity, operationId: financeOperationId, createdAt })
    : null;
  const result = prepareFinancePeriod({
    finance: holding?.finance,
    treasuryCopper: this._moneyCopper(holding),
    workers: inputs.workers,
    buildings: inputs.buildings,
    additionalObligations: tribute ? [tribute] : [],
    periods: identity.periods,
    periodKey: identity.periodKey,
    periodIndex: identity.periodIndex,
    operationId: financeOperationId,
    createdAt
  });
  holding.finance = result.finance;
  const executionContext = this._financeExecutionContext(result, { oldBlockers: inputs.oldBlockers, plannedWorkers: inputs.workers, periodQd });
  executionContext.periodIdentity = identity;
  const cashback = this._personnelOfficeCashback(holding, result, inputs, executionContext);
  executionContext.personnelOfficeCashbackCopper = cashback.copper;
  executionContext.financeOperationId = financeOperationId;
  this._setMoneyCopper(holding, result.treasuryCopper + cashback.copper);
  const currentOutstanding = result.currentObligations.reduce((sum, row) => sum + financeObligationOutstandingCopper(row), 0);
  const financeDetailIds = new Set([
    ...result.currentObligations.map((row) => String(row?.id ?? "")),
    ...result.allocation.payments.map((row) => String(row?.obligationId ?? "")),
    ...result.allocation.skipped.map((row) => String(row?.obligationId ?? "")),
    ...reconciled.orphanedIds.map((id) => String(id ?? ""))
  ].filter(Boolean));
  const financeDetails = result.finance.obligations
    .filter((row) => financeDetailIds.has(String(row?.id ?? "")))
    .map((row) => clone(row));
  report.treasury.spent += result.paidCopper;
  report.treasury.deficit = result.outstandingCopper;
  report.treasury.lines.push(`Обязательства: оплачено ${this._formatCopperCurrency(result.paidCopper)}, текущая недоплата ${this._formatCopperCurrency(currentOutstanding)}, общий остаток долга ${this._formatCopperCurrency(result.outstandingCopper)}.`);
  report.finance = {
    periodKey: identity.periodKey,
    periodIndex: identity.periodIndex,
    planned: result.currentObligations.length,
    paidCopper: result.paidCopper,
    currentOutstandingCopper: currentOutstanding,
    oldOutstandingCopper: Math.max(0, result.outstandingCopper - currentOutstanding),
    outstandingCopper: result.outstandingCopper,
    invalidWorkerIds: [...result.invalidWorkerIds],
    orphanedObligationIds: [...reconciled.orphanedIds],
    obligations: financeDetails,
    payments: clone(result.allocation.payments),
    skipped: clone(result.allocation.skipped),
    planningSkipped: clone(result.planned.skipped),
    upkeepSkipped: clone(result.upkeep.skipped),
    issues: clone(result.planned.issues)
  };
  report.finance.personnelOfficeCashbackCopper = cashback.copper;
  report.finance.personnelOfficeCashbackBaseCopper = cashback.baseCopper;
  report.finance.personnelOfficeCostCopper = cashback.officePaidCopper ?? 0;
  report.finance.personnelOfficeNetSavingCopper = cashback.copper - (cashback.officePaidCopper ?? 0);
  if (cashback.officeIds.length) report.work.push(`Управление кадров: административное возмещение ${cashback.copper} ММ; оплаченные расходы самого учреждения ${cashback.officePaidCopper ?? 0} ММ; чистая денежная экономия ${report.finance.personnelOfficeNetSavingCopper} ММ.`);
  if (cashback.copper > 0) {
    report.income.push(`Управление кадров: административное возмещение 10% от фактически оплаченных внешних зарплат и операционных расходов +${cashback.copper}.`);
    appendEconomyLedger(report, {
      domain: "income",
      kind: "money",
      resourceId: "money",
      name: "Административное возмещение Управления кадров",
      qty: cashback.copper,
      roomId: "treasury",
      source: "Управление кадров",
      operationId: `${financeOperationId}:personnel-cashback`,
      note: `10% от ${cashback.baseCopper} ММ; чистая стоимость этой базы после возмещения ${cashback.baseCopper - cashback.copper} ММ; собственные расходы и базовое содержание исключены`
    });
  }
  if (result.paidCopper > 0) appendEconomyLedger(report, {
    domain: "treasury",
    kind: "money",
    resourceId: "money",
    name: "Оплата обязательств",
    qty: -result.paidCopper,
    roomId: "treasury",
    source: "Казна",
    operationId: `${financeOperationId}:settlement`,
    note: `Зарплаты и содержание; период ${identity.periodKey}`
  });
  for (const workerId of result.invalidWorkerIds) {
    const person = inputs.peopleById.get(workerId);
    const reasons = (result.planned?.issues ?? []).filter((issue) => String(issue.workerId) === workerId)
      .map((issue) => String(issue.message ?? "").trim()).filter(Boolean);
    report.skipped.push(`${person?.name || "Работник"}: работа остановлена — ${reasons.join("; ") || "проверьте назначения и согласованную оплату"}.`);
  }
  return executionContext;
},

_runInstitutionConsumables(holding, qd, report, workerContext, financeContext) {
  const cycles = Math.floor(Math.max(0, this._safeNumber(qd, 0)) / 40);
  if (!cycles) return;
  for (const building of holding?.buildings?.list ?? []) {
    if (this._buildingStatus(building).value !== "built") continue;
    const v74ServiceOps = building?.production?.version === 2
      ? buildingProductionOperations(building).filter((op) => op.kind === "service" && op.enabled !== false && (op.consumables ?? []).length > 0)
      : [];
    if (v74ServiceOps.length) {
      for (const op of v74ServiceOps) {
        const functionId = productionOperationFunctionId(op);
        const key = this._financeFunctionKey(building?.id, functionId);
        const block = (reason) => {
          financeContext?.operatingBlockedFunctionKeys?.add(key);
          building.serviceState = {
            fuelBlocked: true,
            functionId,
            active: false,
            periodKey: String(financeContext?.periodIdentity?.periodKey ?? ""),
            reason
          };
          report.skipped.push(`${building.name || "Здание"}: ${reason}`);
        };
        if (!this._financeFunctionAllowed(financeContext, building, functionId)) {
          delete building.serviceState;
          continue;
        }
        const workers = this._activeAssignedBuildingPeople(holding, building, workerContext, functionId);
        const actualQd = workers.reduce((sum, person) => sum + this._plannedWorkerFunctionQd(person, workerContext, building.id, functionId), 0);
        const requiredQd = Math.max(1, op.minQd ?? buildingMinOperationalQd(building));
        if (actualQd < requiredQd) {
          block("активная услуга не работает — не выделено достаточно QD.");
          continue;
        }
        const cost = op.consumables.map((row) => ({
          resourceId: row.resourceId,
          name: row.name,
          qty: Math.max(1, Math.ceil(this._safeNumber(row.qty, 1))) * cycles
        }));
        const payment = this._storageCanPay(holding, cost);
        if (!payment.ok) {
          block("не хватает расходников активной услуги.");
          continue;
        }
        this._storagePay(holding, payment.costs);
        delete building.serviceState;
        report.consumed.push(`${building.name || "Здание"}: ${cost.map((row) => `${row.name || row.resourceId} × ${row.qty}`).join(", ")}`);
        appendEconomyLedger(report, payment.costs.map((row) => ({
          domain: "services",
          kind: "resource",
          resourceId: row.resourceId,
          name: row.name || resourceLabel(row.resourceId),
          qty: -Math.max(0, Math.ceil(this._safeNumber(row.qty, 0))),
          roomId: row.roomId ?? "",
          sourceId: building.id,
          functionId,
          visibility: building.visibility === "gm" || op.visibility === "gm" ? "gm" : "public",
          source: building.name || "Здание",
          note: "Расход активной услуги"
        })));
      }
      continue;
    }
    const alternatives = Array.isArray(building?.fuelAlternatives) ? building.fuelAlternatives : [];
    if (!alternatives.length) continue;
    const functionId = "culture";
    const key = this._financeFunctionKey(building?.id, functionId);
    const block = (reason) => {
      financeContext?.operatingBlockedFunctionKeys?.add(key);
      building.serviceState = {
        fuelBlocked: true,
        functionId,
        active: false,
        periodKey: String(financeContext?.periodIdentity?.periodKey ?? ""),
        reason
      };
      report.skipped.push(`${building.name || "Здание"}: ${reason}`);
    };
    if (!this._financeFunctionAllowed(financeContext, building, functionId)) {
      delete building.serviceState;
      continue;
    }
    const workers = this._activeAssignedBuildingPeople(holding, building, workerContext, functionId);
    const actualQd = workers.reduce((sum, person) => sum + this._plannedWorkerFunctionQd(person, workerContext, building.id, functionId), 0);
    const requiredQd = Math.max(1, buildingMinOperationalQd(building));
    if (actualQd < requiredQd) {
      block("активная услуга не работает — не выделено достаточно QD.");
      continue;
    }
    const selected = alternatives.find((row) => String(row?.resourceId ?? "") === String(building?.fuelChoice ?? "")) ?? alternatives[0];
    const cost = [{ resourceId: selected.resourceId, qty: Math.max(1, Math.ceil(this._safeNumber(selected.qty, 1))) * cycles }];
    const payment = this._storageCanPay(holding, cost);
    if (!payment.ok) {
      block(`не хватает выбранного топлива (${selected.label || `${cost[0].qty} ${selected.resourceId}`}); автоматически другой вариант не подставляется.`);
      continue;
    }
    this._storagePay(holding, payment.costs);
    delete building.serviceState;
    report.consumed.push(`${building.name || "Здание"}: ${selected.label || selected.resourceId} × ${cycles}`);
    appendEconomyLedger(report, payment.costs.map((row) => ({
      domain: "services",
      kind: "resource",
      resourceId: row.resourceId,
      name: row.name || resourceLabel(row.resourceId),
      qty: -Math.max(0, Math.ceil(this._safeNumber(row.qty, 0))),
      roomId: row.roomId ?? "",
      sourceId: building.id,
      source: building.name || "Здание",
      note: "Выбранный расход активной услуги"
    })));
  }
},

_runInstitutionResolutions(holding, report, workerContext, financeContext, { operationId = "", createdAt = "" } = {}) {
  const identity = financeContext?.periodIdentity;
  if (!identity) return;
  const monthIndexes = [];
  for (let index = identity.periodIndex; index <= identity.lastPeriodIndex; index += 1) if (index % 3 === 0) monthIndexes.push(index / 3);
  if (!monthIndexes.length) return;
  for (const agency of holding?.buildings?.list ?? []) {
    if (String(agency?.templateId ?? agency?.id ?? "") !== "hiring-agency" || this._buildingStatus(agency).value !== "built") continue;
    if (!this._financeFunctionAllowed(financeContext, agency, "culture")) continue;
    const workers = this._activeAssignedBuildingPeople(holding, agency, workerContext, "culture");
    const actual = workers.reduce((sum, person) => sum + this._plannedWorkerFunctionQd(person, workerContext, agency.id, "culture"), 0);
    if (actual < Math.max(1, buildingMinOperationalQd(agency))) continue;
    for (const monthIndex of monthIndexes) {
      this._recordHiringAgencyResolution(holding, agency, report, monthIndex, { operationId, createdAt });
    }
  }
},

_recordHiringAgencyResolution(holding, agency, report, monthIndex, { operationId, createdAt }) {
  appendHoldingOperation(holding, {
    operationId: `${operationId || "economy"}:hiring-agency:${agency.id}:month-${monthIndex}`,
    type: "system",
    createdAt,
    title: "Решение ГМа: кандидаты Агентства Найма",
    summary: `${agency.name || "Агентство Найма"} отработало месяц. ГМ определяет доступных кандидатов ролевым решением; жители автоматически не создаются.`,
    payload: { needsResolution: true, resolutionKind: "hiring-agency", buildingId: agency.id, monthIndex }
  });
  report.work.push(`${agency.name || "Агентство Найма"}: за месяц создана подсказка для решения ГМа о кандидатах.`);
},

_economyWorkerContext(holding, { financeContext = null } = {}) {
  const peopleById = new Map();
  const activePeopleById = new Map();
  for (const person of holding?.people?.list ?? []) {
    const id = String(person?.id ?? "");
    if (!id) continue;
    peopleById.set(id, person);
    if (isResidentInPopulation(person, holding)
      && this._safeNumber(person?.injuredDays, 0) <= 0
      && (!this._canResidentWork || this._canResidentWork(person, holding))) activePeopleById.set(id, person);
  }

  const buildingsByAssignment = new Map();
  const buildingWorkers = new Map();
  const overtimeByBuilding = new Map();
  for (const building of holding?.buildings?.list ?? []) {
    const id = String(building?.id ?? "").trim();
    const name = String(building?.name ?? "").trim();
    if (id) buildingsByAssignment.set(id, building);
    if (name) buildingsByAssignment.set(name, building);

    const plannedAssignedIds = financeContext
      ? [...(financeContext?.plannedAssignmentsByWorkerId?.entries?.() ?? [])]
        .filter(([, assignments]) => assignments.some((assignment) => String(assignment?.sourceId ?? "") === id))
        .map(([workerId]) => String(workerId))
      : buildingWorkerIds(holding, id);
    const assignedIds = [...new Set(plannedAssignedIds)];
    const economyAssignedPeople = assignedIds
      .map((workerId) => activePeopleById.get(workerId))
      .filter((person) => person && !financeContext?.blockedWorkerIds?.has(String(person.id)));
    buildingWorkers.set(building, {
      assignedIds,
      assignedPeople: assignedIds.map((workerId) => peopleById.get(workerId)).filter(Boolean),
      activeAssignedPeople: assignedIds.map((workerId) => activePeopleById.get(workerId)).filter(Boolean),
      economyAssignedPeople
    });
    overtimeByBuilding.set(building, Boolean(this._buildingHasOvertimeProduction?.(building)));
  }

  return {
    peopleById,
    activePeopleById,
    buildingsByAssignment,
    buildingWorkers,
    overtimeByBuilding,
    personBuildingEfficiency: new Map(),
    effectiveWorkers: new Map(),
    financeContext
  };
},

_scaledCosts(costs = [], cycles = 1) {
  const multiplier = Math.max(0, this._safeNumber(cycles, 0));
  return scaleProductionCosts(costs, multiplier);
},

_lineContentQuantity(building, line) {
  const id = String(line?.contentId ?? "");
  if (!id) return 0;
  const item = (building?.contents ?? []).find((row, index) => String(row?.id ?? `content-${index}`) === id);
  return Math.max(0, Math.floor(this._safeNumber(item?.qty ?? item?.quantity ?? item?.count, 0)));
},

_collectProductionLine(holding, building, line, { ignoreWorkTime = false } = {}) {
  if (!(Number(line?.pendingQty) > 0)) return { ok: false, message: "Нечего собирать." };
  const collectQd = Math.max(0, Math.ceil(this._safeNumber(line?.collectQd, 0)));
  if (collectQd > 0 && !(ignoreWorkTime && globalThis.game?.user?.isGM === true)) {
    return { ok: false, message: `Для сбора нужно ${collectQd} QD. Назначьте сбор в плане работ и проведите десятник.` };
  }
  const { resourceId, name: resourceName, roomId } = this._productionCollectionResource(line);
  const { qty, placements } = finishProductionCollection(line, (amount) => (
    this._storageAddWithOverflow(holding, { resourceId, name: resourceName, roomId }, amount)
  ));
  return { ok: true, message: `${resourceName}: собрано ${qty}; ${this._storagePlacementText(holding, placements)}.`, resourceId, resourceName, qty, roomId, placements, source: building?.name || "Здание" };
},

_personBuildingEfficiency(holding, building, person, workerContext = null, options = { purpose: "production" }) {
  const number = (value, fallback = 0) => this._safeNumber?.(value, fallback) ?? (Number.isFinite(Number(value)) ? Number(value) : fallback);
  if (!person || person.dead || number(person?.injuredDays, 0) > 0) return 0;
  if (options?.purpose === "trade") {
    const bonus = this._buildingEfficiencyModifier?.(holding, building)?.value ?? 0;
    return Math.max(0, sellerQualification(person).efficiency * settlementHungerFactor(holding) * Math.max(0, 1 + bonus));
  }
  if (options?.purpose !== "production") return 1;
  const personId = String(person?.id ?? "");
  const cacheRoot = workerContext?.personBuildingEfficiency;
  let buildingCache = null;
  if (cacheRoot && personId) {
    buildingCache = cacheRoot.get(building);
    if (!buildingCache) {
      buildingCache = new Map();
      cacheRoot.set(building, buildingCache);
    }
    if (buildingCache.has(personId)) return buildingCache.get(personId);
  }
  const qualification = this._workerEfficiencyForPerson?.(holding, building, person) ?? { workUnits: 10_000 };
  let workUnits = Math.max(0, Math.floor(number(qualification.workUnits, 0)));
  const applyBasisFactor = (factor) => {
    const basisPoints = Math.max(0, Math.round(number(factor, 0) * 10_000));
    workUnits = Math.floor((workUnits * basisPoints) / 10_000);
  };
  applyBasisFactor(settlementHungerFactor(holding));
  const globalEffect = this._buildingEfficiencyModifier?.(holding, building);
  if (globalEffect?.value) applyBasisFactor(Math.max(0, 1 + globalEffect.value));
  const result = workUnits / 10_000;
  if (buildingCache && personId) buildingCache.set(personId, result);
  return result;
},

_assignedBuildingPeople(holding, building, workerContext = null, functionId = "") {
  const selectedFunctionId = String(functionId ?? "");
  const buildingId = String(building?.id ?? "");
  if (workerContext?.financeContext) {
    const people = workerContext?.buildingWorkers?.get(building)?.economyAssignedPeople ?? [];
    if (!selectedFunctionId) return people;
    return people.filter((person) => {
      const id = String(person?.id ?? "");
      return (workerContext.financeContext.plannedAssignmentsByWorkerId?.get(id) ?? [])
        .some((assignment) => assignment.sourceId === buildingId && workFunctionMatches(assignment.functionId, selectedFunctionId));
    });
  }
  const cached = workerContext?.buildingWorkers?.get(building)?.assignedPeople;
  if (cached) {
    return cached.filter((person) => isResidentInPopulation(person, holding)
      && (!selectedFunctionId || allocatedBuildingQd(person?.workAllocations, buildingId, selectedFunctionId) > 0));
  }
  const ids = new Set(buildingWorkerIds(holding, buildingId, selectedFunctionId));
  return (holding?.people?.list ?? []).filter((person) => ids.has(String(person?.id ?? "")) && isResidentInPopulation(person, holding));
},

_activeAssignedBuildingPeople(holding, building, workerContext = null, functionId = "") {
  if (workerContext?.financeContext) return this._assignedBuildingPeople(holding, building, workerContext, functionId);
  const selectedFunctionId = String(functionId ?? "");
  const buildingId = String(building?.id ?? "");
  const cached = workerContext?.buildingWorkers?.get(building)?.activeAssignedPeople;
  if (cached) {
    return selectedFunctionId
      ? cached.filter((person) => allocatedBuildingQd(person?.workAllocations, buildingId, selectedFunctionId) > 0)
      : cached;
  }
  return this._assignedBuildingPeople(holding, building, workerContext, selectedFunctionId)
    .filter((person) => isResidentInPopulation(person, holding) && this._safeNumber(person?.injuredDays, 0) <= 0);
},

_plannedWorkerFunctionQd(person, workerContext = null, sourceId = "", functionId = "") {
  if (!workerContext?.financeContext) return 0;
  return plannedAssignmentQd(
    workerContext.financeContext.plannedAssignmentsByWorkerId?.get(String(person?.id ?? "")) ?? [],
    sourceId,
    functionId
  );
},

_workerBudgetKey(personId = "", sourceId = "", functionId = "") {
  return `${String(personId ?? "")}::${String(sourceId ?? "")}::${String(functionId ?? "")}`;
},

_workerBudgetEntry(holding, person, budgets, workerContext = null, building = null, functionId = "") {
  const id = String(person?.id ?? "");
  const sourceId = String(building?.id ?? "");
  const selectedFunctionId = String(functionId ?? "");
  const key = workerContext?.financeContext && sourceId && selectedFunctionId
    ? this._workerBudgetKey(id, sourceId, selectedFunctionId)
    : id;
  const raw = budgets.get(key);
  if (raw && typeof raw === "object") return raw;
  const limit = this._personDailyWorkQdLimit(holding, person, workerContext);
  const entry = {
    available: this._safeNumber(raw, 0),
    spent: 0,
    limit,
    workerId: id,
    sourceId,
    functionId: selectedFunctionId
  };
  budgets.set(key, entry);
  return entry;
},

_workerBudgetEntriesForBuilding(person, budgets, building, workerContext = null, functionId = "") {
  if (!workerContext?.financeContext) return [this._workerBudgetEntry(null, person, budgets, workerContext)];
  const workerId = String(person?.id ?? "");
  const sourceId = String(building?.id ?? "");
  const selectedFunctionId = String(functionId ?? "");
  const assignments = workerContext.financeContext.plannedAssignmentsByWorkerId?.get(workerId) ?? [];
  const functionIds = [...new Set(assignments
    .filter((assignment) => assignment.sourceId === sourceId && (!selectedFunctionId || assignment.functionId === selectedFunctionId))
    .map((assignment) => assignment.functionId))];
  return functionIds.map((fn) => budgets.get(this._workerBudgetKey(workerId, sourceId, fn))).filter(Boolean);
},

_personDailyWorkQdLimit(holding, person, workerContext = null) {
  if (!isResidentInPopulation(person, holding) || this._canResidentWork?.(person, holding) === false) return 0;
  if (this._isChildResident?.(person) === true) return 1;
  const assigned = String(person?.workAssignment ?? "");
  const building = workerContext?.buildingsByAssignment?.get(assigned)
    ?? (holding?.buildings?.list ?? []).find((item) => String(item.id) === assigned || String(item.name) === assigned);
  const overtime = workerContext?.overtimeByBuilding?.has(building)
    ? workerContext.overtimeByBuilding.get(building)
    : this._buildingHasOvertimeProduction?.(building);
  if (building && overtime) return 3;
  return 2;
},

_resetWorkerBudgets(holding, budgets, workerContext = null) {
  const spent = workerContext?.financeContext?.spentWorkerQd;
  if (spent) for (const [key, entry] of budgets) {
    if (entry.spent) spent.set(key, (spent.get(key) ?? 0) + entry.spent);
  }
  budgets.clear();
  if (workerContext?.financeContext) return;
  const people = workerContext?.peopleById?.values?.() ?? holding?.people?.list ?? [];
  for (const person of people) {
    budgets.set(String(person.id), { available: 0, spent: 0, limit: this._personDailyWorkQdLimit(holding, person, workerContext) });
  }
},

_accrueWorkerBudgets(holding, budgets, workerContext = null, step = 0) {
  if (workerContext?.financeContext) {
    for (const [workerId, slots] of workerContext.financeContext.plannedWorkSlotsByWorkerId ?? []) {
      const slot = slots.get(Math.max(0, Math.floor(this._safeNumber(step, 0))));
      if (!slot) continue;
      const key = this._workerBudgetKey(workerId, slot.sourceId, slot.functionId);
      const entry = budgets.get(key) ?? { available: 0, spent: 0, limit: slot.overtime ? 3 : 2, workerId, sourceId: slot.sourceId, functionId: slot.functionId };
      entry.available += 1;
      budgets.set(key, entry);
    }
    return;
  }
  // Внутри дня житель получает по 1 рабочему QD за прошедший QD,
  // но суммарно не больше дневного лимита: 2 QD обычно, 3 QD при переработке.
  const people = workerContext?.peopleById?.values?.() ?? holding?.people?.list ?? [];
  for (const person of people) {
    const entry = this._workerBudgetEntry(holding, person, budgets, workerContext);
    entry.limit = this._personDailyWorkQdLimit(holding, person, workerContext);
    const room = Math.max(0, entry.limit - entry.spent - entry.available);
    if (room > 0) entry.available += Math.min(1, room);
  }
},

_spendBuildingWorkerQd(holding, building, budgets, needed = 0, workerContext = null, functionId = "") {
  // Реальное рабочее время. Используется для сбора: 1 QD сбора всегда стоит 1 QD времени,
  // независимо от производственной эффективности работника.
  let rest = Math.max(0, this._safeNumber(needed, 0));
  let spent = 0;
  if (!rest) return { ok: true, spent: 0 };
  // Collection has no stored partial progress. Do not consume a partial shift
  // when the complete collection cannot be funded by the allowed assignments.
  const entries = [...new Set(this._assignedBuildingPeople(holding, building, workerContext, functionId)
    .flatMap((person) => this._workerBudgetEntriesForBuilding(person, budgets, building, workerContext, functionId)))];
  const available = entries.reduce((sum, entry) => sum + Math.max(0, this._safeNumber(entry.available, 0)), 0);
  if (available + 0.0001 < rest) return { ok: false, spent: 0 };
  for (const entry of entries) {
    if (rest <= 0) break;
    const budget = this._safeNumber(entry.available, 0);
    if (budget <= 0) continue;
    const take = Math.min(budget, rest);
    entry.available = budget - take;
    entry.spent += take;
    rest -= take;
    spent += take;
  }
  return { ok: rest <= 0.0001, spent };
},

_periodDueOnStep(period = "day", stepIndex = 0, cyclesPerTrigger = 1) {
  const p = String(period ?? "day");
  const unit = p === "qd" ? 1 : p === "tenday" ? 40 : 4;
  const cycle = Math.max(1, Math.floor(this._safeNumber(cyclesPerTrigger, 1)));
  const span = unit * cycle;
  // stepIndex is zero-based and represents an elapsed QD.
  // A daily line must not fire on the first QD of the day; it fires when a full day has elapsed.
  return (stepIndex + 1) % span === 0;
},

_costsForUnits(costs = [], units = 0) {
  const count = Math.max(0, Math.floor(this._safeNumber(units, 0)));
  return scaleProductionCosts(costs, count);
},

async _lineOutputForCycle(line, context = {}) {
  const base = Math.max(0, this._safeNumber(line?.outputQty ?? line?.output ?? line?.quantity, 1));
  if (String(line?.formula ?? "").trim()) {
    const rolled = await this._rollFormulaTotal(line.formula, { ...context, base });
    return { qty: Math.max(0, Math.floor(rolled.total)), formula: `${line.formula} → ${rolled.result} = ${rolled.total}` };
  }
  return { qty: Math.max(0, Math.floor(base)), formula: "" };
},

async _collectLineToStorage(holding, building, line, budgets, report, { by = "building", neededResource = "", workerContext = null } = {}) {
  const resource = this._productionCollectionResource(line);
  if (!(line?.pendingQty > 0) || (neededResource && normalizeResourceId(neededResource) !== resource.resourceId)) return 0;
  const requiredQd = remainingCollectionQd(line);
  const functionId = this._financeLineFunctionId(line, (building.productionLines ?? []).indexOf(line));
  const spent = this._spendBuildingWorkerQd(holding, building, budgets, requiredQd, workerContext, functionId);
  if (!spent.ok) {
    report.skipped.push(`${building.name || "Здание"}: не хватает рабочих QD для сбора (${spent.spent}/${requiredQd}).`);
    return 0;
  }
  const { qty, placements } = finishProductionCollection(line, (amount) => this._storageAddWithOverflow(holding, resource, amount));
  if (qty > 0) this._recordMeaningfulResult(report, building, functionId);
  this._pushProductionPlacement(report, holding, building.name || "Здание", resource.name, placements,
    by === "worker" ? " собрано работником-потребителем" : " собрано", resource.resourceId, { sourceId: building.id });
  return qty;
},

async _autoCollectBuilding(holding, building, budgets, report, workerContext = null, financeContext = null) {
  for (const line of building?.productionLines ?? []) {
    if (!line?.requiresCollection || !(line.pendingQty > 0)) continue;
    const functionId = this._financeLineFunctionId(line, (building.productionLines ?? []).indexOf(line));
    if (!this._buildingMinimumQdStatus(holding, building, workerContext, functionId).met) continue;
    const entries = this._assignedBuildingPeople(holding, building, workerContext, functionId)
      .flatMap((person) => this._workerBudgetEntriesForBuilding(person, budgets, building, workerContext, functionId));
    const available = entries.reduce((sum, entry) => sum + Math.max(0, this._safeNumber(entry.available, 0)), 0);
    if (String(line.autoCollect ?? "none") !== "building" && available <= 0) continue;
    if (!this._financeFunctionAllowed(financeContext, building, functionId)) continue;
    const collectionKey = `${building.id}::${functionId}`;
    const collection = advanceCollectionWork(line, entries);
    if (!collection.complete) {
      if (financeContext) {
        financeContext.deferredCollections ??= new Map();
        financeContext.deferredCollections.set(collectionKey, { building, line, collectQd: collection.requiredQd, progressQd: collection.progressQd });
      }
      continue;
    }
    const resource = this._productionCollectionResource(line);
    const { qty, placements } = finishProductionCollection(line, (qty) => this._storageAddWithOverflow(holding, resource, qty));
    if (qty > 0) this._recordMeaningfulResult(report, building, functionId);
    this._pushProductionPlacement(report, holding, building.name || "Здание", resource.name, placements, " собрано", resource.resourceId, { sourceId: building.id });
    financeContext?.deferredCollections?.delete(collectionKey);
  }
},

_productionCollectionResource(line) {
  const resourceId = normalizeResourceId(line.resourceId, line.resource);
  return { resourceId, name: resourceId === "custom" ? String(line.resource || "Ресурс") : resourceLabel(resourceId),
    roomId: this._normalizeStorageRoomId(line.storageRoomId ?? line.roomId) };
},

_productionInputMatches(resource, cost) {
  return cost.resourceGroup ? this._storageResourceMatchesGroup(resource, cost.resourceGroup)
    : this._storageResourceMatches(resource, cost);
},

async _tryCollectResourceForConsumer(holding, consumerBuilding, resource, budgets, report, workerContext = null, financeContext = null, consumerFunctionId = "") {
  const cost = resource && typeof resource === "object" ? resource : { resourceId: normalizeResourceId(resource) };
  let collected = 0;
  for (const sourceBuilding of holding?.buildings?.list ?? []) {
    if (this._buildingStatus(sourceBuilding).value !== "built") continue;
    const lines = Array.isArray(sourceBuilding?.productionLines) ? sourceBuilding.productionLines : [];
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      if (!line?.requiresCollection || String(line.autoCollect ?? "none") !== "worker") continue;
      const functionId = this._financeLineFunctionId(line, lineIndex);
      if (!this._financeFunctionAllowed(financeContext, sourceBuilding, functionId)) continue;
      const output = this._productionCollectionResource(line);
      if (!this._productionInputMatches(output, cost)) continue;
      // В этом режиме рабочий здания-потребителя тратит время, чтобы забрать готовый ресурс из другого здания.
      if (!(line.pendingQty > 0)) continue;
      const entries = this._assignedBuildingPeople(holding, consumerBuilding, workerContext, consumerFunctionId)
        .flatMap((person) => this._workerBudgetEntriesForBuilding(person, budgets, consumerBuilding, workerContext, consumerFunctionId));
      if (!advanceCollectionWork(line, entries).complete) continue;
      const { qty, placements } = finishProductionCollection(line, (amount) => this._storageAddWithOverflow(holding, output, amount));
      collected += qty;
      if (qty > 0) this._recordMeaningfulResult(report, sourceBuilding, functionId);
      this._pushProductionPlacement(report, holding, consumerBuilding.name || "Здание", output.name, placements,
        ` собрано у ${sourceBuilding.name || "здания"}`, output.resourceId,
        { note: "Собрано работником-потребителем", sourceId: sourceBuilding.id });
    }
  }
  return collected;
},

_productionCycleDependencies({ holding: sourceHolding = null, lineOutputForCycle = null, financeContext = null } = {}) {
  return {
    beforeStep: (holding, step, report) => {
      setResourceBatchPeriodStep(holding, step);
      expireProductionIngredients(holding, step, report, appendEconomyLedger);
    },
    afterPeriod: (holding) => setResourceBatchPeriodStep(holding),
    safeNumber: (value, fallback = 0) => this._safeNumber(value, fallback),
    resetWorkerBudgets: (holding, budgets, workerContext, step) => this._resetWorkerBudgets(holding, budgets, workerContext, step),
    accrueWorkerBudgets: (holding, budgets, workerContext, step) => this._accrueWorkerBudgets(holding, budgets, workerContext, step),
    getSeasonSnapshot: (holding, step = 0) => {
      const calendar = holding?.gm?.calendaria ?? {};
      const lastDateTime = calendar.lastDateTime;
      if (!lastDateTime || typeof lastDateTime !== "object") {
        return getCalendariaSeasonSnapshot(null, calendar.lastDateText ?? calendar.lastDateKey)
          ?? getCalendariaSnapshot?.()
          ?? null;
      }
      // lastDateTime is already settled; step zero is the first elapsed QD,
      // consistently with agriculture and livestock at season boundaries.
      const dateTime = addCalendariaQd(lastDateTime, step + 1) ?? lastDateTime;
      return getCalendariaSeasonSnapshot(dateTime, calendar.lastDateText ?? calendar.lastDateKey);
    },
    buildingStatus: (building) => this._buildingStatus(building),
    buildingFunctions: (building) => {
      const functions = this._buildingFunctions(building);
      return {
        ...functions,
        production: functions.production
          && !financeContext?.mothballedBuildingIds?.has(String(building?.id ?? ""))
          && !financeContext?.baseBlockedBuildingIds?.has(String(building?.id ?? ""))
      };
    },
    lineFinanceAllowed: (building, line) => this._financeFunctionAllowed(
      financeContext,
      building,
      this._financeLineFunctionId(line, (building?.productionLines ?? []).indexOf(line))
    ),
    lineSeasonAllowed: (line, snapshot) => this._lineSeasonAllowed ? this._lineSeasonAllowed(line, snapshot) : true,
    periodDueOnStep: (period, step, cycles) => this._periodDueOnStep(period, step, cycles),
    normalizeResourceId,
    resourceLabel,
    lineContentQuantity: (building, line) => this._lineContentQuantity(building, line),
    buildingEffectiveWorkers: (holding, building, workerContext) => this._buildingEffectiveWorkers(holding, building, workerContext, "production"),
    lineOutputForCycle: lineOutputForCycle ?? ((line, context) => this._lineOutputForCycle(line, context)),
    parseResourceCosts: (text) => this._parseResourceCosts(text),
    costsForUnits: (costs, units) => this._costsForUnits(costs, units),
    scaledCosts: (costs, cycles) => this._scaledCosts(costs, cycles),
    storageCanPay: (holding, costs) => this._storageCanPay(holding, costs),
    storagePay: (holding, costs) => this._storagePay(holding, costs, { captureReceipt: true }),
    refundProductionInputs: (holding, receipt, lost, qty) => refundProductionInputs(holding, receipt, lost, qty, {
      addMoney: (draft, amount) => this._addMoney(draft, amount),
      addResource: (draft, resource, amount) => this._restoreProductionResource(draft, resource, amount)
    }),
    normalizeStorageRoomId: (roomId) => this._normalizeStorageRoomId(roomId),
    storageAddWithOverflow: (holding, resource, qty) => this._storageAddWithOverflow(holding, resource, qty),
    pushProductionPlacement: (...args) => this._pushProductionPlacement(...args),
    recordMeaningfulResult: (report, building, line) => this._recordMeaningfulResult(report, building,
      this._financeLineFunctionId(line, (building.productionLines ?? []).indexOf(line))),
    appendLedger: (report, entries) => appendEconomyLedger(report, entries),
    autoCollectBuilding: (holding, building, budgets, report, workerContext) => this._autoCollectBuilding(holding, building, budgets, report, workerContext, financeContext),
    lineCollectionTakesPriority: (building, line) => Boolean(line?.requiresCollection && this._safeNumber(line?.collectQd, 0) > 0),
    assignedBuildingPeople: (holding, building, workerContext, line) => {
      const functionId = this._financeLineFunctionId(line, (building?.productionLines ?? []).indexOf(line));
      return this._activeAssignedBuildingPeople(holding, building, workerContext, functionId);
    },
    allBuildingPeople: (holding, building, workerContext) => {
      const people = this._activeAssignedBuildingPeople(holding, building, workerContext);
      const finance = financeContext ?? workerContext?.financeContext;
      if (!finance) return people;
      const buildingId = String(building?.id ?? "");
      return people.filter((person) => (finance.plannedAssignmentsByWorkerId?.get(String(person.id)) ?? [])
        .some((assignment) => assignment.sourceId === buildingId
          && this._financeFunctionAllowed(finance, building, assignment.functionId)));
    },
    workerBudgetEntry: (holding, person, budgets, workerContext, building, line) => this._workerBudgetEntry(
      holding,
      person,
      budgets,
      workerContext,
      building,
      this._financeLineFunctionId(line, (building?.productionLines ?? []).indexOf(line))
    ),
    personBuildingEfficiency: (holding, building, person, workerContext) => this._personBuildingEfficiency(holding, building, person, workerContext, { purpose: "production" }),
    linePreparationGoal: (building, line) => productionPreparationGoal(
      sourceHolding ?? {}, String(building?.id ?? ""),
      this._financeLineFunctionId(line, (building?.productionLines ?? []).indexOf(line))
    ),
    buildingCompositionStatus: (building, people, options) => buildingCompositionStatus(building, people, options),
    buildingMinimumQdStatus: (holding, building, workerContext, line) => {
      const source = String(line?.source ?? "workers");
      if (source === "time" || source === "content") {
        const scopeFn = building?.activation?.anyWorkingFunction === true ? "" : "production";
        const hasAssignable = buildWorkAllocationTargets({ buildings: { list: [building] } })
          .some((target) => target.available && workFunctionMatches(target.functionId, scopeFn));
        if (!hasAssignable) return { met: true, requiredQd: 0, actualQd: 0 };
      }
      return this._buildingMinimumQdStatus(holding, building, workerContext,
        this._financeLineFunctionId(line, (building.productionLines ?? []).indexOf(line)));
    },
    storageQuantity: (holding, resource) => this._storageQuantity(holding, resource),
    tryCollectResourceForConsumer: (holding, building, resourceId, budgets, report, workerContext, line, cost) => this._tryCollectResourceForConsumer(
      holding, building, cost ?? resourceId, budgets, report, workerContext, financeContext,
      this._financeLineFunctionId(line, (building.productionLines ?? []).indexOf(line))),
    formatNumber: (value) => this._formatNumber(value)
  };
},

_buildingMinimumQdStatus(holding, building, workerContext = null, targetFunction = "production", periodMultiplier = 1) {
  const requiredQd = buildingMinOperationalQd(building) * Math.max(1, Math.floor(this._safeNumber(periodMultiplier, 1)));
  if (requiredQd <= 0) return { met: true, requiredQd: 0, actualQd: 0 };
  const functionId = building?.activation?.anyWorkingFunction === true ? "" : workFunctionScope(targetFunction);
  const finance = workerContext?.financeContext;
  const buildingId = String(building?.id ?? "");
  const actualQd = finance
    ? this._activeAssignedBuildingPeople(holding, building, workerContext).reduce((sum, person) => {
      const rows = (finance.plannedAssignmentsByWorkerId?.get(String(person.id)) ?? [])
        .filter((row) => String(row?.sourceId ?? "") === buildingId
          && this._financeFunctionAllowed(finance, building, row.functionId));
      return sum + allocatedBuildingQd(rows, buildingId, functionId);
    }, 0)
    : buildingActiveWorkerSummary(holding, building, functionId).qd;
  return { met: actualQd >= requiredQd, requiredQd, actualQd };
},

async _runProductionCycleForQd(holding, qd, report, { buildings = holding?.buildings?.list ?? [], budgets = new Map(), workerContext = null, lineOutputForCycle = null, financeContext = null, afterStep = null } = {}) {
  return runProductionCycle({
    holding,
    qd,
    report,
    buildings,
    budgets,
    workerContext,
    afterStep,
    dependencies: this._productionCycleDependencies({ holding, lineOutputForCycle, financeContext })
  });
},

_recordBuildingServiceActivity(holding, report, financeContext, budgets) {
  const periodKey = financeContext.periodIdentity.periodKey;
  const spent = financeContext.spentWorkerQd;
  for (const entry of budgets.values()) {
    if (!entry.workerId || !entry.spent) continue;
    const key = this._workerBudgetKey(entry.workerId, entry.sourceId, entry.functionId);
    spent.set(key, (spent.get(key) ?? 0) + entry.spent);
  }
  const byBuilding = new Map((holding.buildings?.list ?? []).map((building) => [String(building.id), building]));
  const allocations = new Map();
  for (const [workerId, rows] of financeContext.plannedAssignmentsByWorkerId) {
    for (const row of rows) {
      const building = byBuilding.get(row.sourceId);
      if (!building || !this._financeFunctionAllowed(financeContext, building, row.functionId)) continue;
      if (!allocations.has(row.sourceId)) allocations.set(row.sourceId, []);
      allocations.get(row.sourceId).push({ ...row, workerId });
    }
  }
  const ledgersBySource = new Map();
  for (const row of report.ledger ?? []) {
    if (!(Number(row.qty) > 0) || !["agriculture", "livestock"].includes(row.domain)) continue;
    const sourceId = String(row.sourceId);
    if (!ledgersBySource.has(sourceId)) ledgersBySource.set(sourceId, {});
    ledgersBySource.get(sourceId)[row.domain] = true;
  }
  for (const [id, building] of byBuilding) {
    const previous = building.serviceState;
    const fuelBlocked = previous?.periodKey === periodKey && previous.fuelBlocked === true;
    if (!buildingAcceptsWorkers(building)) continue;
    const workedQdByFunction = {}, workedQdByWorkerAndFunction = {}, workersByFunction = {};
    let workedQd = 0;
    for (const { sourceId, functionId, workerId, normalQd, overtimeQd } of allocations.get(id) ?? []) {
      const laborUsed = functionId.startsWith("production:") || ["agriculture", "livestock"].includes(functionId)
        ? spent.get(this._workerBudgetKey(workerId, sourceId, functionId)) ?? 0
        : normalQd + overtimeQd;
      if (!laborUsed) continue;
      const worker = workedQdByWorkerAndFunction[workerId] ??= {};
      worker[functionId] = (worker[functionId] ?? 0) + laborUsed;
      workedQdByFunction[functionId] = (workedQdByFunction[functionId] ?? 0) + laborUsed;
      (workersByFunction[functionId] ??= new Set()).add(workerId);
      workedQd += laborUsed;
    }
    const functionId = buildingServiceFunctionId(building);
    const activeWorkerIds = Object.keys(workedQdByWorkerAndFunction);
    const activeWorkerIdsByFunction = Object.fromEntries(Object.entries(workersByFunction)
      .map(([fn, ids]) => [fn, [...ids]]));
    const meaningfulResultByFunction = { ...report.meaningfulResultsBySource?.[id], ...ledgersBySource.get(id) };
    const meaningfulResult = Object.values(meaningfulResultByFunction).some((value) => value === true);
    building.serviceState = {
      active: !fuelBlocked && workedQd > 0, functionId, periodKey, workedQd, workedQdByFunction, workedQdByWorkerAndFunction,
      activeWorkerIds, activeWorkerIdsByFunction, meaningfulResult, meaningfulResultByFunction, fuelBlocked,
      reason: fuelBlocked ? previous.reason : ""
    };
  }
},

async _runProductionAndLivestockForQd(holding, qd, report, { operationId = "", buildings = holding?.buildings?.list ?? [], budgets = new Map(), workerContext = null, financeContext = null, lineOutputForCycle = null } = {}) {
  const recordRecentDomainResults = (beforeCount) => {
    const total = Number(report?.ledgerCount ?? report?.ledger?.length ?? 0);
    const added = Math.max(0, total - beforeCount);
    if (!added || !Array.isArray(report?.ledger) || !report.ledger.length) return;
    for (const row of report.ledger.slice(-Math.min(added, report.ledger.length))) {
      if (!(Number(row?.qty) > 0) || !["agriculture", "livestock"].includes(row?.domain) || !row?.sourceId) continue;
      this._recordMeaningfulResult(report, { id: row.sourceId }, row.domain);
    }
  };
  await this._runProductionCycleForQd(holding, qd, report, {
    buildings: this._nonAgricultureProductionBuildings(buildings),
    budgets,
    workerContext,
    financeContext,
    lineOutputForCycle,
    // The day's feed can be milled before the herd is fed. Milk and eggs are
    // delivered at day end and available to the next day's processing shift.
    afterStep: (step) => {
      const beforeAgri = Number(report?.ledgerCount ?? report?.ledger?.length ?? 0);
      const agriculture = this._runScheduledAgricultureStep?.(holding, step, report, { operationId, workerContext, financeContext, budgets });
      if (agriculture && !agriculture.ok) {
        throw new Error(agriculture.message || "Не удалось рассчитать сельскохозяйственные работы по плану.");
      }
      recordRecentDomainResults(beforeAgri);
      if ((step + 1) % 4) return;
      const beforeLivestock = Number(report?.ledgerCount ?? report?.ledger?.length ?? 0);
      const livestockResult = this._runLivestockForQd(holding, 4, report, {
        operationId: operationId ? `${operationId}:livestock:day-${(step + 1) / 4}` : "",
        workerContext, financeContext, budgets, stepOffset: step - 3, cycleQd: 4
      });
      if (!livestockResult.ok) throw new Error(livestockResult.message || "Не удалось рассчитать животноводство.");
      recordRecentDomainResults(beforeLivestock);
    }
  });
  const beforeFlush = Number(report?.ledgerCount ?? report?.ledger?.length ?? 0);
  this._flushScheduledAgricultureReport?.(holding, report, financeContext);
  recordRecentDomainResults(beforeFlush);
  for (const [, { building, line, collectQd, progressQd = 0 }] of financeContext?.deferredCollections ?? []) {
    if (!(line.pendingQty > 0)) continue;
    report.skipped.push(`${building.name || "Здание"} · ${resourceLabel(normalizeResourceId(line.resourceId, line.resource))}: сбор не завершён (${progressQd}/${collectQd} QD); осталось ${line.pendingQty} ЕД.`);
  }
},

_buildingIncomeWorkforce(holding, building, workerContext = null, periods = 1) {
  const paid = Boolean(workerContext?.financeContext);
  const assigned = paid
    ? this._activeAssignedBuildingPeople(holding, building, workerContext, "income")
    : buildingActiveWorkerSummary(holding, building, "income").workers;
  const minimum = this._buildingMinimumQdStatus(holding, building, workerContext, "income", periods);
  const compositionMet = buildingCompositionStatus(building, assigned, { excludeGroups: ["ЧУДОТВОРЕЦ"] }).met;
  const normalCapacityQd = DEFAULT_NORMAL_LABOR_QD * periods;
  const equivalentWorkers = assigned.reduce((sum, person) => {
    const qd = paid
      ? this._plannedWorkerFunctionQd(person, workerContext, building.id, "income")
      : allocatedBuildingQd(person.workAllocations, building.id, "income");
    return sum + Math.min(1.5, Math.max(0, this._safeNumber(qd, 0)) / normalCapacityQd);
  }, 0);
  return { count: assigned.length, minimum, compositionMet, equivalentWorkers, normalCapacityQd };
},

/** Settle staffed non-trading building income before food consumption and construction. */
async _runBuildingIncomeForQd(holding, qd, report, { buildings = holding?.buildings?.list ?? [], workerContext = null, financeContext = null } = {}) {
  // Доходность пока остается старым блоком “за десятник”. Для меньших периодов она
  // не начисляется, чтобы трактиры и рейсы не дробились странными частями.
  for (const building of buildings) {
    if (this._buildingStatus(building).value !== "built") continue;
    const functions = this._buildingFunctions(building);
    if (!functions.income) continue;
    // Торговые здания получают деньги только из конечного бюджета внутреннего
    // спроса и фактически проданного stock/service capacity. Их старый
    // фиксированный доход нельзя начислять параллельно: это удваивало выручку и
    // позволяло печатать деньги без покупателя.
    if (building?.income?.trade?.enabled) continue;
    if (!this._financeFunctionAllowed(financeContext, building, "income")) {
      report.skipped.push(`${building.name || "Здание"}: доход остановлен из-за неоплаченных обязательств или консервации.`);
      continue;
    }
    const incomePeriods = Math.floor(qd / 40);
    if (incomePeriods <= 0) continue;
    const { count, minimum, compositionMet, equivalentWorkers: eff, normalCapacityQd } =
      this._buildingIncomeWorkforce(holding, building, workerContext, incomePeriods);
    if (!count) {
      report.skipped.push(`${building.name || "Здание"}: доход не получен — работник не назначен.`);
      continue;
    }
    if (!minimum.met) {
      report.skipped.push(`${building.name || "Здание"}: доход остановлен — выделено ${minimum.actualQd} из ${minimum.requiredQd} QD.`);
      continue;
    }
    if (!compositionMet) {
      report.skipped.push(`${building.name || "Здание"}: доход остановлен — не выполнено требование к составу работников.`);
      continue;
    }
    const income = building.income ?? {};
    const base = this._safeNumber(income.base, 0);
    const perWorker = this._safeNumber(income.perWorker, 0);
    let total = (base + perWorker * eff) * incomePeriods;
    let formulaResult = "";
    if (String(income.formula ?? "").trim()) {
      total = 0;
      for (let i = 0; i < incomePeriods; i += 1) {
        const rolled = await this._rollFormulaTotal(income.formula, { eff, workers: eff, base, cycles: incomePeriods, qd, workqd: eff * normalCapacityQd });
        total += Math.floor(rolled.total);
        formulaResult = rolled.result;
        report.formulas.push(`${building.name || "Здание"} / Доход ${i + 1}/${incomePeriods}: ${income.formula} → ${rolled.result} = ${rolled.total}`);
      }
    }
    total = Math.max(0, Math.floor(total));
    if (total) {
      this._addMoney(holding, total);
      this._recordMeaningfulResult(report, building, "income");
      report.income.push(`${building.name || "Здание"}: Деньги +${total}${formulaResult ? ` (${formulaResult})` : ""}`);
      appendEconomyLedger(report, {
        domain: "income",
        kind: "money",
        resourceId: "money",
        name: "Деньги",
        qty: total,
        roomId: "treasury",
        sourceId: building.id,
        source: building.name || "Здание",
        note: formulaResult ? `Формула: ${formulaResult}` : "Пассивный доход"
      });
    }
  }
},

async _runTendayCycleV74(data, holding, options) {
  const { runTendayCycleV74 } = await import("../../../engines/production/tenday-v74.js");
  const { advanceTransportShipments } = await import("../../../workflows/transport/orders.js");
  const worldShips = (holding.special?.ships?.list ?? []).some((ship) => ship.navigationMode === "world")
    ? await import("../../../engines/ships/world-economy.js") : null;
  const calendar = holding.gm?.calendaria ?? {};
  const result = await runTendayCycleV74(data, holding, options, {
    periodLabel: this._periodLabel(40),
    formatNumber: (value) => this._formatNumber(value),
    advanceTransport: (world, owner, target, boundary) => advanceTransportShipments(world, owner, target, this, boundary),
    blockOnShipFailure: false,
    beforeBoundary: async (owner, world, { startQd, endQd, qd, report }) => {
      await advanceTendayBanking(owner, qd, report);
      worldShips?.refreshWorldShipHomeEconomy(world, owner, { report });
      return worldShips?.worldShipPresenceDays(owner, startQd, endQd) ?? null;
    },
    reportBoundary: (report) => {
      for (const row of report.transport) {
        report.work.push(`Перевозка ${row.orderId}: получено ${row.receivedQty} ед.; расходы доставки ${row.spentCopper} ММ.`);
      }
      report.work.push(...report.transport.entries.filter((entry) => entry.kind === "note").map((entry) => `${entry.name}: ${entry.note}`));
      appendEconomyLedger(report, report.transport.entries.map((entry) => ({ ...entry, domain: "market",
        kind: entry.kind === "note" ? "notice" : entry.resourceId === "money" ? "money" : "resource",
        meta: { internalTransfer: entry.kind === "transfer", storageKind: entry.kind } })));
      for (const row of report.ships.returned) {
        report.work.push(`${row.shipName}: рейс завершён, в казну возвращено ${row.returnedCopper} ММ, результат ${row.netCopper} ММ.`);
        appendEconomyLedger(report, { domain: "treasury", kind: "money", resourceId: "money", name: "Возврат бортовой казны",
          qty: row.returnedCopper, roomId: "treasury", source: row.shipName, operationId: `${row.id}:return`,
          note: "Перевод включает остаток бюджета; это не повторная торговая выручка.",
          meta: { internalTransfer: true, storageKind: "transfer", voyageNetCopper: row.netCopper } });
      }
      for (const row of report.ships.awaiting) {
        report.work.push(row.needsFunds ? `${row.name}: для завершения требуется ${row.expenseCopper} ММ в бортовой казне.`
          : `${row.name}: корабль прибыл и ожидает подведения итогов рейса.`);
      }
      for (const row of report.ships.blocked) report.skipped.push(`${row.name}: ${row.message}`);
    },
    seasonAtQd: (currentQd, _owner, startQd) => {
      const start = calendar.lastDateTime;
      const date = start ? addCalendariaQd(start, currentQd - startQd) ?? start : null;
      const snapshot = getCalendariaSeasonSnapshot(date, calendar.lastDateText ?? calendar.lastDateKey) ?? getCalendariaSnapshot();
      const seasonId = snapshot?.season?.key;
      const yearKey = snapshot?.dateTime?.year ?? Math.floor(startQd / 960);
      return seasonId ? { seasonId, seasonKey: `${yearKey}:${seasonId}`, yearKey } : null;
    },
    politicsContext: (owner, world) => {
      const context = politicsDecisionContext(owner, this, { data: world });
      const buildings = owner.buildings.list;
      return { ...context, productionActive: buildings.some((building) => hasOperationalBuildingFunction(owner, building, "production")),
        marketActive: buildings.some((building) => building.templateId === "market" && hasConfirmedWorkedFunction(owner, building, "income")) };
    },
    resolveInstitutions: (owner, report, period) => {
      if (period.periodIndex % 3 !== 0) return;
      for (const agency of owner.buildings.list) {
        if ((agency.templateId ?? agency.id) !== "hiring-agency") continue;
        const worked = report.production.operations.some((row) => row.sourceId === agency.id && row.workQd > 0
          && row.fulfillsFunctions.includes("culture"));
        if (worked) this._recordHiringAgencyResolution(owner, agency, report, period.periodIndex / 3,
          { operationId: period.operationId, createdAt: period.preparedAt });
      }
    },
    recordMorale: (owner, report, { labor, periodKey, operationId, preparedAt }) => {
      const plannedAssignmentsByWorkerId = new Map(
        [...labor.workers, ...(labor.constructionWorkers ?? []), ...(labor.roleWorkers ?? [])]
          .map((worker) => [worker.id, worker.assignments])
      );
      const snapshot = this._recordTendayMoraleSnapshot?.(owner, report, { periodIdentity: { periodKey }, plannedAssignmentsByWorkerId },
        { operationId, createdAt: preparedAt });
      if (!snapshot) return;
      snapshot.rawMorale = this._calculateMorale?.(owner) ?? 0;
      snapshot.control = this._controlSummary?.(owner, snapshot.rawMorale) ?? null;
      report.morale = clone(snapshot);
    },
    demandSatisfactionFactor: (owner) => this._internalDemandSatisfactionFactor?.(owner),
    finishWorldShips: (owner, world, endQd, report) => {
      worldShips?.advanceWorldShipEconomy(owner, endQd, report, appendEconomyLedger);
      worldShips?.refreshWorldShipHomeEconomy(world, owner, { report });
    }
  });
  if (result.ok) {
    const { report } = result;
    const finance = report.finance;
    const currentOutstanding = finance.currentOutstandingCopper ?? 0;
    report.treasury.lines.push(`Обязательства: оплачено ${this._formatCopperCurrency(finance.paidCopper)}, текущая недоплата ${this._formatCopperCurrency(currentOutstanding)}, общий остаток долга ${this._formatCopperCurrency(finance.outstandingCopper)}.`);
    report.finance = { periodKey: result.period.periodKey, periodIndex: result.period.periodIndex, planned: finance.planned,
      paidCopper: finance.paidCopper, currentOutstandingCopper: currentOutstanding, outstandingCopper: finance.outstandingCopper,
      obligations: finance.obligations, payments: finance.payments, issues: finance.planning.issues ?? [],
      planningSkipped: finance.planning.skipped ?? [], upkeepSkipped: finance.upkeep?.skipped ?? [],
      orphanedIds: finance.orphanedIds ?? [],
      personnelOfficeCashbackCopper: finance.personnelOfficeCashbackCopper,
      personnelOfficeCashbackBaseCopper: finance.personnelOfficeCashbackBaseCopper,
      personnelOfficeCostCopper: finance.personnelOfficeCostCopper, personnelOfficeNetSavingCopper: finance.personnelOfficeNetSavingCopper };
  }
  return result;
},

async _runEconomyForQd(holding, periodQd = 40, { operationId = "", createdAt = "", data = null } = {}) {
  const qd = Math.max(1, Math.floor(this._safeNumber(periodQd, 40)));
  const hasPlannedLabor = (holding?.people?.list ?? []).some((person) => (
    !person?.dead
    && (person?.workAllocations ?? []).some((row) => (
      (Number(row?.normalQd ?? row?.qd ?? 0) || 0) + (Number(row?.overtimeQd ?? 0) || 0) > 0
    ))
  ));
  if (qd !== 40 && hasPlannedLabor) {
    throw new Error("Система труда рассчитывается по одному десятнику (40 QD). Проведите каждый десятник отдельно.");
  }
  const label = this._periodLabel(qd);
  const report = { periodQd: qd, periodLabel: label, produced: [], consumed: [], skipped: [], income: [], formulas: [], work: [], ledger: [], food: { needed: 0, eaten: 0, hungryResidentDays: 0, availableBeforeConsumption: 0, lines: [] }, construction: { attempts: 0, completed: 0, lines: [] }, trade: { buyers: 0, sold: 0, revenue: 0, purchases: [] }, treasury: { spent: 0, deficit: 0, lines: [] } };
  await advanceTendayBanking(holding, qd, report);
  const buildings = holding?.buildings?.list ?? [];
  const budgets = new Map();

  const worldShips = (holding.special?.ships?.list ?? []).some((ship) => ship.navigationMode === "world")
    ? await import("../../../engines/ships/world-economy.js") : null;
  const periodStartQd = holding.gm?.calendaria?.lastQd ?? 0;
  if (worldShips && data) worldShips.refreshWorldShipHomeEconomy(data, holding, { report });
  const residentPresenceDaysById = worldShips?.worldShipPresenceDays(holding, periodStartQd, periodStartQd + qd) ?? null;

  if (data) {
    const { advanceTransportShipments } = await import("../../../workflows/transport/orders.js");
    const transport = advanceTransportShipments(data, holding, periodStartQd + qd, this, { log: false, deferInternalDemand: true });
    for (const row of transport) {
      report.work.push(`Перевозка ${row.orderId}: получено ${row.receivedQty} ед.; расходы доставки ${row.spentCopper} ММ.`);
    }
    report.work.push(...transport.entries.filter((entry) => entry.kind === "note")
      .map((entry) => `${entry.name}: ${entry.note}`));
    appendEconomyLedger(report, transport.entries.map((entry) => ({ ...entry, domain: "market",
      kind: entry.kind === "note" ? "notice" : entry.resourceId === "money" ? "money" : "resource",
      meta: { internalTransfer: entry.kind === "transfer", storageKind: entry.kind } })));
  }

  // Logistics is resolved at the boundary of the elapsed period. Cargo that
  // reaches the settlement during that period is therefore available to the
  // production, food, construction, and trade phases resolved below.
  // Transport owns its assigned ships. Other world voyages keep their usual
  // end-of-period economy phase below.
  if ((holding.special?.ships?.list ?? []).some((ship) => ship?.activeVoyage)) {
    const { advanceShipVoyages } = await import("../../../engines/ships/runtime.js");
    const ships = advanceShipVoyages(holding, (holding.gm?.calendaria?.lastQd ?? 0) + qd);
    for (const row of ships.returned) {
      report.work.push(`${row.shipName}: рейс завершён, в казну возвращено ${row.returnedCopper} ММ, результат ${row.netCopper} ММ.`);
      appendEconomyLedger(report, {
        domain: "treasury", kind: "money", resourceId: "money", name: "Возврат бортовой казны",
        qty: row.returnedCopper, roomId: "treasury", source: row.shipName, operationId: `${row.id}:return`,
        note: "Перевод включает остаток бюджета; это не повторная торговая выручка.",
        meta: { internalTransfer: true, storageKind: "transfer", voyageNetCopper: row.netCopper }
      });
    }
    for (const row of ships.awaiting) {
      report.work.push(row.waitingFunds
        ? `${row.name}: исход рейса сохранён; для завершения требуется ${row.expenseCopper} ММ в бортовой казне.`
        : `${row.name}: корабль прибыл и ожидает подведения итогов рейса.`);
    }
    for (const row of ships.blocked) report.skipped.push(`${row.name}: ${row.message}`);
  }
  const financeContext = this._prepareFinanceForQd(holding, qd, report, { operationId, createdAt });
  const workerContext = this._economyWorkerContext(holding, { financeContext });
  this._runInstitutionConsumables(holding, qd, report, workerContext, financeContext);
  this._runInstitutionResolutions(holding, report, workerContext, financeContext, { operationId, createdAt });
  const politicsContext = politicsDecisionContext(holding, this, { data });
  const politicsPeriod = preparePoliticsPeriod(holding, {
    context: politicsContext, periodIndex: politicsPeriodIndex(periodStartQd), periods: Math.floor(qd / 40)
  });
  report.politics = { effects: politicsPeriod.effects, charges: politicsPeriod.charges,
    unpaidDirectiveIds: politicsPeriod.unpaidDirectiveIds, influenceGained: 0, expiredDecreeIds: [] };
  for (const charge of politicsPeriod.charges) {
    report.treasury.spent += charge.copper;
    report.treasury.lines.push(`${charge.label}: содержание −${charge.copper} ММ.`);
    appendEconomyLedger(report, { domain: "politics", kind: "money", resourceId: "money", name: "Деньги",
      qty: -charge.copper, roomId: "treasury", source: charge.label,
      note: "Содержание политической директивы" });
  }
  for (const id of politicsPeriod.unpaidDirectiveIds) report.skipped.push(`Политика: содержание директивы ${id} не оплачено.`);
  const agricultureResult = this._runAgricultureForQd(holding, qd, report, {
    operationId: operationId ? `${operationId}:agriculture` : "",
    workerContext,
    financeContext
  });
  if (!agricultureResult.ok) throw new Error(agricultureResult.message || "Не удалось рассчитать сельское хозяйство.");
  await this._runProductionAndLivestockForQd(holding, qd, report, { operationId, buildings, budgets, workerContext, financeContext });

  await this._runBuildingIncomeForQd(holding, qd, report, { buildings, workerContext, financeContext });

  this._runFoodConsumptionForQd(holding, qd, report, { residentPresenceDaysById });
  const fullyFed = report.food.needed > 0 && report.food.effectiveTier === report.food.selectedTier && !report.food.fallback
    && report.food.eaten >= report.food.needed;
  report.politics.effects = refreshPoliticsPeriodEffects(holding, politicsPeriod, { rationFullySupplied: fullyFed });
  this._runConstructionCrewsForQd(holding, qd, report, { blockedWorkerIds: financeContext.blockedWorkerIds });
  this._runInternalDemandForQd(holding, qd, report, financeContext, {
    operationId: operationId ? `${operationId}:internal-demand` : "",
    workerContext
  });
  this._recordBuildingServiceActivity(holding, report, financeContext, budgets);
  // Final political rewards and morale observe the services that actually worked this period
  // without shifting gm.calendaria.lastQd before advanceTendayClock runs.
  withSettledTendayIndex(holding, financeContext.periodIdentity.lastPeriodIndex, () => {
    const finalPoliticsContext = politicsDecisionContext(holding, this, { data });
    delete finalPoliticsContext.networkPaid;
    report.politics.effects = refreshPoliticsPeriodEffects(holding, politicsPeriod, {
      context: finalPoliticsContext, rationFullySupplied: fullyFed
    });
    const moraleSnapshot = this._recordTendayMoraleSnapshot?.(holding, report, financeContext, { operationId, createdAt });
    if (moraleSnapshot) {
      moraleSnapshot.rawMorale = this._calculateMorale?.(holding) ?? 0;
      moraleSnapshot.control = this._controlSummary?.(holding, moraleSnapshot.rawMorale) ?? null;
      report.morale = clone(moraleSnapshot);
    }
  });

  if (worldShips) {
    worldShips.advanceWorldShipEconomy(holding, periodStartQd + qd, report, appendEconomyLedger);
    if (data) worldShips.refreshWorldShipHomeEconomy(data, holding, { report });
  }
  const politicsResult = finishPoliticsPeriod(holding, politicsPeriod, { periods: Math.floor(qd / 40), operationId });
  if (!politicsResult.ok) throw new Error(politicsResult.reason || "Не удалось завершить политический период.");
  report.politics.influenceGained = politicsResult.results.reduce((sum, row) => sum + row.gained, 0);
  report.politics.expiredDecreeIds = politicsResult.results.flatMap((row) => row.expiredDecreeIds);
  for (const warning of politicsResult.warnings ?? []) report.work.push(`Политика: ${warning}`);
  if (report.politics.influenceGained) report.work.push(`Политика: Влияние +${report.politics.influenceGained}.`);
  if (report.politics.expiredDecreeIds.length) report.work.push(`Политика: закончились указы ${report.politics.expiredDecreeIds.join(", ")}.`);
  return report;
},

_foodConsumptionDependencies() {
  return {
    safeNumber: (value, fallback = 0) => this._safeNumber(value, fallback),
    storageResourceId,
    resourceDef,
    resourceLabel,
    normalizeFoodRationUnits,
    resolveFoodRation,
    foodRationTierLabel,
    isResourceBatchPeriodActive,
    syncResourceRowBatches,
    availableResourceRowQuantity,
    availableResourceBatchInventory,
    takeResourceBatchById,
    applySettlementHunger,
    hungerPenaltyFactor,
    normalizeHungerLevel,
    formatNumber: (value) => this._formatNumber(value),
    appendLedger: (report, entries) => appendEconomyLedger(report, entries)
  };
},

_runFoodConsumptionForQd(holding, qd = 0, report = null, { residentPresenceDaysById = null } = {}) {
  return runFoodConsumption({
    holding,
    qd,
    report,
    residentPresenceDaysById,
    dependencies: this._foodConsumptionDependencies()
  });
},

_isFoodResource(row = {}) {
  return isFoodResource(row, this._foodConsumptionDependencies());
},

_constructionDependencies({ rollDice = rollD6Pool, blockedWorkerIds = new Set() } = {}) {
  const blocked = blockedWorkerIds instanceof Set ? blockedWorkerIds : new Set(blockedWorkerIds ?? []);
  const eligibleHolding = (holding) => ({
    ...holding,
    people: {
      ...(holding?.people ?? {}),
      list: (holding?.people?.list ?? []).filter((person) => !blocked.has(String(person?.id ?? "")))
    }
  });
  return {
    safeNumber: (value, fallback = 0) => this._safeNumber(value, fallback),
    buildingStatus: (building) => this._buildingStatus(building),
    buildingOperationalState,
    advanceBuildingProject,
    constructionCrew: (holding, crewId) => this._constructionCrew(eligibleHolding(holding), crewId, { user: { isGM: true } }),
    constructionAttemptGate: (args = {}) => constructionAttemptGate({ ...args, holding: eligibleHolding(args.holding) }),
    constructionPeriodForHolding,
    resolveConstructionAttempt: (args = {}) => resolveConstructionAttempt({ ...args, holding: eligibleHolding(args.holding) }),
    planStorageCosts: (holding, costs) => this._storageCanPay(holding, costs),
    payStorageCosts: (holding, costs) => this._storagePay(holding, costs),
    constructionSuccessBonus: (holding, crewId) => constructionCenterSuccessBonus(holding, crewId),
    rollDice,
    appendLedger: (report, entries) => appendEconomyLedger(report, entries)
  };
},

_runConstructionCrewsForQd(holding, qd = 0, report = null, { rollDice = rollD6Pool, blockedWorkerIds = new Set() } = {}) {
  return runConstruction({
    holding,
    qd,
    report,
    dependencies: this._constructionDependencies({ rollDice, blockedWorkerIds })
  });
},

_economyReportDependencies() {
  return {
    safeNumber: (value, fallback = 0) => this._safeNumber(value, fallback),
    formatNumber: (value) => this._formatNumber(value),
    formatCopperCurrency: (value) => this._formatCopperCurrency(value),
    normalizeLedger: (rows) => normalizeEconomyLedger(rows),
    ledgerTotals: (rows) => economyLedgerTotals(rows)
  };
},

_summarizeFoodReport(food = {}) {
  return summarizeFoodReport(food, this._economyReportDependencies());
},

_summarizeConstructionReport(construction = {}) {
  return summarizeConstructionReport(construction);
},

_treasuryCostDependencies() {
  return {
    safeNumber: (value, fallback = 0) => this._safeNumber(value, fallback),
    readMoney: (holding) => this._moneyCopper(holding),
    writeMoney: (holding, value) => this._setMoneyCopper(holding, value),
    formatCopperCurrency: (value) => this._formatCopperCurrency(value),
    appendLedger: (report, entries) => appendEconomyLedger(report, entries)
  };
},

_runTreasuryCostsForQd(holding, qd = 0, report = null, workerContext = null) {
  const totals = this._prepareLegacyTreasuryTotals(holding, workerContext);
  return runTreasuryCosts({
    holding,
    qd,
    totals,
    report,
    dependencies: this._treasuryCostDependencies()
  });
},

_summarizeTradeReport(trade = {}) {
  return summarizeTradeReport(trade, this._economyReportDependencies());
},

_summarizeTreasuryReport(treasury = {}) {
  return summarizeTreasuryReport(treasury, this._economyReportDependencies());
},

_summarizeSignedLines(items = [], sign = "+") {
  return summarizeSignedLines(items, sign, this._economyReportDependencies());
},

_summarizeSkippedLines(items = []) {
  return summarizeSkippedLines(items);
},

_summarizeEconomyReport(report) {
  return summarizeEconomyReport(report, this._economyReportDependencies());
}
};
