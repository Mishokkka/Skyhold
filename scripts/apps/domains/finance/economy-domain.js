// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { publicObligations } from "./treasury-domain.js";
import { buildingOperationalState } from "../../../core/building-state.js";
import { canReadConstructionCrew, canReadResident, canReadStorageRow, hiddenBuildingIds, readableHeaderHolding } from "../../../data/access-guard.js";
import { storageResourceId, resourceDef, resourceLabel } from "../../../core/resources.js";
import { availableResourceBatchInventory, availableResourceRowQuantity, isResourceBatchPeriodActive, syncResourceRowBatches, takeResourceBatchById } from "../../../core/resource-batches.js";
import { summarizeEconomyReport } from "../../../engines/economy/report.js";
import { isFoodResource } from "../../../engines/economy/food-consumption.js";
import { foodRationTarget, foodRationTierLabel, normalizeFoodRationUnits, resolveFoodRation } from "../../../engines/economy/food-rations.js";
import { isResidentInPopulation } from "../../../data/resident-presence.js";
import { applySettlementHunger, hungerPenaltyFactor, normalizeHungerLevel } from "../../../engines/economy/hunger.js";
import { appendEconomyLedger, economyLedgerTotals, normalizeEconomyLedger } from "../../../engines/economy/ledger.js";
import { addCalendariaQd, getCalendariaSeasonSnapshot, getCalendariaSnapshot } from "../../../integrations/calendaria-bridge.js";
import { clone } from "../../../data/utils.js";
import { politicsDecisionContext } from "../../politics-decision-context.js";
import { politicsRuntimeEffects } from "../../../engines/politics/runtime-effects.js";
import { appendHoldingOperation, findHoldingOperation } from "../../../data/operations.js";
import { HIRING_AGENCY_REPORT_PREFIX } from "../../../engines/tenday/operation-payload.js";
import { hasConfirmedWorkedFunction, hasOperationalBuildingFunction } from "../../../engines/production/building-queries.js";
import { buildingWorkerIds, buildPlannedWorkSlots } from "../../../data/work-allocations.js";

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
  const user = globalThis.game?.user;
  const hidden = hiddenBuildingIds(holding);
  const living = (holding?.people?.list ?? []).filter((person) => canReadResident(person, user) && isResidentInPopulation(person, holding));
  const foodStored = (holding?.storage?.resources ?? [])
    .filter((row) => canReadStorageRow(holding, row, user, hidden) && this._isFoodResource(row))
    .reduce((sum, row) => sum + availableResourceRowQuantity(row, holding), 0);
  const foodProjection = suppliedFoodProjection ?? await this._projectTendayFood(holding);
  const foodAvailable = foodProjection.available;
  const foodProduced = Math.max(0, foodAvailable - foodStored);
  const foodNeeded = foodProjection.needed ?? foodRationTarget({
    residents: living.length, days: 10, unitsPerTenday: holding.gm?.food?.rationUnitsPerResident,
    multiplier: politicsRuntimeEffects(holding)?.foodMultiplier ?? 1
  });
  const injured = living.filter((person) => this._safeNumber(person?.injuredDays, 0) > 0).length;
  const buildings = (holding?.buildings?.list ?? []).filter(building => !hidden.has(String(building.id)));
  const damaged = buildings.filter((building) => {
    const state = buildingOperationalState(building);
    return state.lifecycle === "active" && state.condition !== "intact";
  });
  const projectsWithoutCrew = buildings.filter((building) => {
    const state = buildingOperationalState(building);
    const project = state.lifecycle === "planned" || state.lifecycle === "building" || state.repairActive;
    const crewId = String(building?.constructionCrewId ?? "").trim();
    return project && !(crewId && holding.constructionCrews?.some((crew) => crew.id === crewId && canReadConstructionCrew(holding, crew, user)));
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

async _projectTendayFood(holding) {
  const user = globalThis.game?.user;
  const preview = clone(readableHeaderHolding(holding, user ?? { isGM: false }));
  if (user?.isGM !== true) {
    const hidden = hiddenBuildingIds(holding, false);
    const visible = (row) => canReadStorageRow(holding, row, user, hidden);
    if (preview.finance?.obligations) {
      const hiddenPeople = new Set((holding.people?.list ?? []).filter((person) => !canReadResident(person, user))
        .map((person) => String(person.id)));
      preview.finance.obligations = publicObligations(preview.finance.obligations, hiddenPeople, hidden, holding);
    }
    preview.storage ??= {};
    preview.storage.resources = (preview.storage.resources ?? []).filter(visible);
    preview.storage.items = (preview.storage.items ?? []).filter(visible);
    preview.constructionCrews = (preview.constructionCrews ?? []).filter((crew) => canReadConstructionCrew(holding, crew, user));
  }
  const { runTendayCycleV74 } = await import("../../../engines/production/tenday-v74.js");
  const result = await runTendayCycleV74({ holdings: [preview], meta: {}, catalog: {} }, preview,
    { operationId: "food-projection" }, { advanceTransport: () => Object.assign([], { entries: [] }), blockOnShipFailure: false });
  const available = Number(result?.report?.food?.availableBeforeConsumption) || 0;
  return { available, report: result?.report ?? {} };
},

_formatNumber(value = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return "0";
  if (Number.isInteger(numeric)) return String(numeric);
  return String(Number(numeric.toFixed(2)));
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
  }

  return {
    peopleById,
    activePeopleById,
    buildingsByAssignment,
    buildingWorkers,
    personBuildingEfficiency: new Map(),
    effectiveWorkers: new Map(),
    financeContext
  };
},

async _runTendayCycleV74(data, holding, options) {
  const { runTendayCycleV74 } = await import("../../../engines/production/tenday-v74.js");
  const { advanceTransportShipments } = await import("../../../workflows/transport/orders.js");
  const worldShips = (holding.special?.ships?.list ?? []).some((ship) => ship.navigationMode === "world")
    ? await import("../../../engines/ships/world-economy.js") : null;
  const arrivalsEngine = (holding.buildings?.list ?? []).some((building) => String(building.templateId || building.id) === "hiring-agency")
    ? await import("../../../engines/arrivals/engine.js") : null;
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
        report.work.push((row.waitingFunds || row.needsFunds) ? `${row.name}: для завершения требуется ${row.expenseCopper} ММ в бортовой казне.`
          : `${row.name}: корабль прибыл и ожидает подведения итогов рейса.`);
      }
      for (const row of report.ships.blocked) report.skipped.push(`${row.name}: ${row.message}`);
    },
    seasonAtQd: (currentQd, _owner, startQd) => {
      const start = calendar.lastDateTime;
      const date = start ? addCalendariaQd(start, Math.max(0, currentQd - startQd - 1)) ?? start : null;
      const snapshot = getCalendariaSeasonSnapshot(date, calendar.lastDateText ?? calendar.lastDateKey) ?? getCalendariaSnapshot();
      const seasonId = snapshot?.season?.key;
      const yearKey = snapshot?.dateTime?.year ?? Math.floor(Math.max(0, currentQd - 1) / 960);
      return seasonId ? { seasonId, seasonKey: `${yearKey}:${seasonId}`, yearKey } : null;
    },
    politicsContext: (owner, world) => {
      const context = politicsDecisionContext(owner, this, { data: world });
      const buildings = owner.buildings.list;
      return { ...context, productionActive: buildings.some((building) => hasOperationalBuildingFunction(owner, building, "production")),
        marketActive: buildings.some((building) => building.templateId === "market" && hasConfirmedWorkedFunction(owner, building, "income")) };
    },
    resolveInstitutions: (owner, report, period) => {
      if (period.periodIndex % 3 !== 0 || !arrivalsEngine) return;
      const monthIndex = period.periodIndex / 3;
      const endQd = Number.isFinite(Number(period.endQd)) ? Number(period.endQd) : (Number(owner?.gm?.calendaria?.lastQd) || 0) + 40;
      report.expiredArrivals = arrivalsEngine.expireStaleArrivals(owner, endQd, period.preparedAt ? { at: period.preparedAt } : {});
      for (const agency of owner.buildings.list) {
        if (String(agency.templateId || agency.id) !== "hiring-agency") continue;
        const worked = report.production.operations.some((row) => row.sourceId === agency.id && row.workQd > 0
          && row.fulfillsFunctions.includes("culture"));
        if (!worked) continue;
        const opId = `hiring-agency:${agency.id}:month-${monthIndex}`;
        if (findHoldingOperation(owner, opId)) continue;
        const generated = arrivalsEngine.generateHiringAgencyArrivals(owner, agency, {
          data,
          monthIndex,
          periodKey: period.periodKey,
          currentQd: endQd,
          createdAt: period.preparedAt
        });
        if (generated.skippedDuplicate) continue;
        const { added, droppedIds } = arrivalsEngine.appendArrivalGroups(owner, generated.groups);
        const agencyName = agency.name || "Агентство Найма";
        const queueNote = droppedIds.length ? ` (пропущено из-за лимита очереди: ${droppedIds.length})` : "";
        const summary = generated.emptyRegionPool
          ? `${agencyName} (${generated.profileLabel}): в регионе нет доступных категорий для общего найма; выберите конкретный профиль.`
          : `${agencyName} (${generated.profileLabel}): подготовлено заявок в черновик ГМа — ${added.length}${queueNote}.`;
        appendHoldingOperation(owner, {
          operationId: opId,
          type: "arrivals",
          createdAt: period.preparedAt,
          title: "Кандидаты Агентства Найма",
          summary,
          payload: {
            source: "hiring-agency",
            buildingId: agency.id,
            monthIndex,
            hiringProfile: generated.profile,
            groupIds: added.map((group) => group.id),
            droppedCount: droppedIds.length,
            ...(generated.emptyRegionPool ? { emptyRegionPool: true } : {})
          }
        });
        report.work.push(generated.emptyRegionPool
          ? `${HIRING_AGENCY_REPORT_PREFIX}${summary}`
          : `${HIRING_AGENCY_REPORT_PREFIX}${agencyName} (${generated.profileLabel}): добавлено в черновик ГМа заявок — ${added.length}${queueNote}.`);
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

_isFoodResource(row = {}) {
  return isFoodResource(row, this._foodConsumptionDependencies());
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

_summarizeEconomyReport(report) {
  return summarizeEconomyReport(report, this._economyReportDependencies());
}
};
