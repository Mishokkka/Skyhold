import { bindSharedMarketHolding, advanceSharedMarketClock } from "../../data/market/shared-context.js";
import { clone } from "../../data/utils.js";
import { stableDataHash } from "../../data/storage-commit.js";
import { normalizeLastEventRoll } from "../../data/event-automation.js";
import { financePeriodIdentity } from "../../engines/economy/finance-period.js";
import { buildTendayChangeSet } from "../../engines/tenday/change-set.js";
import { advanceTendayClock, dueTendaySchedule, normalizeTendayQd, TENDAY_QD } from "../../engines/tenday/clock.js";
import { prepareSequentialTendays } from "../../engines/tenday/sequential.js";
import { recoverMarketStock } from "../../engines/market/stock.js";
import { appendEconomyLedger } from "../../engines/economy/ledger.js";
import { beginPerishableStoragePeriod, cancelPerishableStoragePeriod, finishPerishableStoragePeriod } from "../../engines/economy/perishable-storage.js";
import { normalizeFoodRationUnits } from "../../engines/economy/food-rations.js";

function checkTendayStart({ holdingId, data, pendingEventsCollected }, periodQd, deps) {
  const id = String(holdingId ?? "");
  const source = (data?.holdings ?? []).find((holding) => String(holding?.id ?? "") === id);
  if (!source) return { ok: false, missing: true, message: "Владение для расчёта не найдено." };
  const lastRoll = normalizeLastEventRoll(source.gm?.lastRoll);
  if (!pendingEventsCollected && lastRoll?.canApplyEffects && !lastRoll.scheduleId) {
    return { ok: false, blocked: true, message: "У предыдущих событий остались неприменённые эффекты. Примени их или перенеси в план событий на вкладке GM перед следующим десятником." };
  }
  const calendariaGate = deps.checkCalendar(source, periodQd);
  if (!calendariaGate.ok) return { ok: false, blocked: true, message: calendariaGate.message, calendariaGate };
  return { ok: true, id, source, calendariaGate };
}

export async function prepareSingleTenday(input, deps) {
  const { qd = TENDAY_QD, data, rationUnitsPerResident, dependencyHash: suppliedDependencyHash,
    operationId, preparedAt, includeTransportProjection } = input;
  if (qd !== TENDAY_QD) throw new RangeError("Expected one 40-QD period.");
  const periodQd = TENDAY_QD;
  const start = checkTendayStart(input, periodQd, deps);
  if (!start.ok) return start;
  const { id, source, calendariaGate } = start;
  const sourceHash = stableDataHash(source);
  const dependencyHash = String(suppliedDependencyHash || deps.dependencyHash(data, id));
  const sourceSnapshot = clone(source);
  const previewHolding = clone(source);
  const sharedMarketDraft = data?.meta?.sharedMarkets?.enabled ? clone(data.meta.sharedMarkets) : null;
  const sharedTransportDraft = clone(data?.meta?.transportV2 ?? { version: 2, clockQd: Number(source.gm?.calendaria?.lastQd ?? 0), runs: [] });
  const executionData = sharedTransportDraft ? { ...data, meta: { ...data.meta, transportV2: sharedTransportDraft },
    holdings: data.holdings.map((row) => row.id === previewHolding.id ? previewHolding : row) } : data;
  bindSharedMarketHolding(previewHolding, sharedMarketDraft);
  if (!previewHolding.gm || typeof previewHolding.gm !== "object") previewHolding.gm = {};
  if (!previewHolding.gm.food || typeof previewHolding.gm.food !== "object") previewHolding.gm.food = {};
  const selectedRationUnits = normalizeFoodRationUnits(
    rationUnitsPerResident ?? previewHolding.gm.food.rationUnitsPerResident,
    10
  );
  previewHolding.gm.food.rationUnitsPerResident = selectedRationUnits;
  if (calendariaGate.startDateTime) {
    deps.advanceCalendar(previewHolding, { snapshot: calendariaGate.snapshot,
      targetDateTime: calendariaGate.startDateTime, targetTimestamp: deps.calendarTimestamp(calendariaGate.startDateTime) });
  }

  if ((source.special?.transportV2?.orders ?? []).some(order => !["delivered", "lost", "cancelled"].includes(order.status))) {
    const projection = await deps.projectTransport(executionData, previewHolding, Number(source.gm?.calendaria?.lastQd ?? 0) + periodQd);
    if (projection) return { ok: false, blocked: true, transportReview: projection.rows, operationId,
      ...(includeTransportProjection ? { transportProjection: projection } : {}),
      holdingId: id, holdingName: String(source.name || "Владение"), qd: periodQd, sourceHash, dependencyHash,
      rationUnitsPerResident: selectedRationUnits,
      dataRevision: Math.max(0, Number(data.meta?.revision) || 0), calendariaGate,
      calendarAdvance: { dateTime: calendariaGate.targetDateTime, timestamp: calendariaGate.targetTimestamp },
      periodLabel: deps.periodLabel(periodQd),
      message: "Перед расчётом хозяйства обработайте зависимые рейсы и разберите происшествия этого десятника. Решения сохраняются; груз и деньги будут проведены вместе с десятником." };
  }

  let rawReport, clock;
  if (typeof deps.runCycle === "function") {
    const simulated = await deps.runCycle(executionData, previewHolding, { operationId, preparedAt });
    if (!simulated.ok) return simulated;
    ({ report: rawReport, clock } = simulated);
  } else {
    beginPerishableStoragePeriod(previewHolding, sharedTransportDraft);
    try {
      rawReport = await deps.runEconomy(previewHolding, periodQd, { operationId, createdAt: preparedAt, data: executionData });
      finishPerishableStoragePeriod({
        holding: previewHolding,
        elapsedQd: periodQd,
        report: rawReport,
        appendLedger: appendEconomyLedger,
        formatNumber: (value) => deps.formatNumber(value)
      });
    } catch (error) {
      cancelPerishableStoragePeriod(previewHolding);
      throw error;
    }
  }
  const foodAvailable = Number(rawReport?.food?.availableBeforeConsumption);
  const readiness = await deps.readiness(sourceSnapshot, {
    foodProjection: Number.isFinite(foodAvailable) ? { available: foodAvailable, needed: rawReport?.food?.needed } : null
  });
  const schoolPeriodKey = financePeriodIdentity(sourceSnapshot, periodQd).periodKey;
  const periodSchool = deps.schoolContext(previewHolding, schoolPeriodKey);
  const recovery = deps.advanceRecovery(previewHolding, Math.floor(periodQd / 4));
  if (recovery.recovered) rawReport.work.push(`Выздоровело жителей: ${recovery.recovered}.`);
  // A game year is 240 days; count boundaries even when time advances by one day.
  const beforeAgeQd = Math.max(0, Number(sourceSnapshot?.gm?.calendaria?.lastQd) || 0);
  const elapsedYears = Math.floor((beforeAgeQd + periodQd) / 960) - Math.floor(beforeAgeQd / 960);
  const agingOptions = { schoolPeriodKey, school: periodSchool };
  const localAging = !calendariaGate.snapshot?.available && elapsedYears > 0
    ? deps.advanceAges(previewHolding, elapsedYears, agingOptions) : null;
  const calendarAdvance = deps.advanceCalendar(previewHolding, calendariaGate, agingOptions);
  const aging = calendarAdvance?.aging ?? localAging;
  if (aging?.changed) rawReport.work.push(`Возрастные категории изменились: ${aging.changed}.`);
  if (aging?.educated) rawReport.work.unshift(...aging.education);
  clock ??= advanceTendayClock(previewHolding, periodQd);
  advanceSharedMarketClock(previewHolding);
  const marketStockRecovery = recoverMarketStock({
    holding: previewHolding,
    currentTenday: clock.afterPeriod,
    updatedAt: `tenday:${clock.afterPeriod}`
  });
  rawReport.marketStockRecovery = marketStockRecovery;
  if (marketStockRecovery.recoveredQty > 0) rawReport.work.push(`Внешние рынки восстановили ${marketStockRecovery.recoveredQty} ед. запаса.`);
  const report = deps.appendStorageLog(previewHolding, rawReport, { operationId });
  const eventPeriods = Math.max(1, Math.floor(periodQd / 40));
  const events = typeof deps.prepareEvents === "function"
    ? deps.prepareEvents(previewHolding, {
      data: executionData,
      periods: eventPeriods,
      expiredArrivals: rawReport.expiredArrivals,
      operationId,
      regionOptions: data?.catalog?.eventRegions,
      control: eventPeriods === 1 ? (rawReport?.morale?.control ?? null) : null,
      morale: eventPeriods === 1 && Number.isFinite(Number(rawReport?.morale?.rawMorale)) ? Number(rawReport.morale.rawMorale) : null
    })
    : { periods: eventPeriods, entries: [], events: [], warnings: ["Модуль событий недоступен."] };
  if ((events.events?.length ?? 0) > 40) {
    return { ok: false, blocked: true, message: "За период выпало больше 40 событий. Расчёт не записан: уменьшите число внешних проверок, чтобы сохранить все решения." };
  }
  const preparedHolding = deps.normalizeHolding(previewHolding, data?.catalog?.resources);
  const dueEvents = dueTendaySchedule(preparedHolding, clock.after);
  const changeSet = buildTendayChangeSet(sourceSnapshot, preparedHolding, deps);
  const warnings = [];
  if (preparedHolding.special?.transportV2?.orders?.length) {
    const { transportTendayWarnings } = await import("../transport/tenday-review.js");
    warnings.push(...transportTendayWarnings(preparedHolding));
  }
  if (deps.safeNumber(report?.food?.hungryResidentDays, 0) > 0) warnings.push({ key: "food", severity: "danger", text: `Голод: ${report.food.hungryResidentDays} человеко-дней без пищи.` });
  const totalDeficit = deps.safeNumber(report?.treasury?.deficit, 0);
  const periodDeficit = report?.treasury?.periodDeficit === undefined ? totalDeficit : deps.safeNumber(report.treasury.periodDeficit, 0);
  if (totalDeficit > 0) {
    const deficitText = periodDeficit > 0 && periodDeficit < totalDeficit
      ? `Недоплата за десятник: ${deps.formatCurrency(periodDeficit)} (общий долг: ${deps.formatCurrency(totalDeficit)}).`
      : periodDeficit === 0
        ? `Накопленный долг казны: ${deps.formatCurrency(totalDeficit)}.`
        : `Дефицит казны: ${deps.formatCurrency(totalDeficit)}.`;
    warnings.push({ key: "treasury", severity: "danger", text: deficitText });
  }
  const volunteerIds = new Set(
    (preparedHolding.people?.list ?? []).filter((person) => person?.volunteerLabor === true).map((person) => String(person.id))
  );
  const blockedWorkers = report?.finance?.skippedWorkers instanceof Set
    ? [...report.finance.skippedWorkers].filter((workerId) => !volunteerIds.has(String(workerId))).length
    : Object.entries(report?.finance?.blockers?.workers ?? {})
      .filter(([id, row]) => row?.blocked && !volunteerIds.has(String(id))).length;
  if (blockedWorkers > 0) {
    const readyCrops = (preparedHolding.buildings?.list ?? [])
      .filter((building) => (building?.production?.operations ?? []).some((op) => op?.kind === "agriculture" && ["ready", "harvesting"].includes(op.phase)))
      .map((building) => building.name || "Поле");
    const cropHint = readyCrops.length ? ` В том числе ждёт уборки: ${readyCrops.join(", ")}.` : "";
    const recoveryText = totalDeficit > 0
      ? `Работников заблокировано старым долгом по зарплате: ${blockedWorkers}.${cropHint} Погасите долг или временно включите нужным жителям «Добровольный труд», чтобы не останавливать сбор еды и базовые работы.`
      : `Работников пропустило этот десятник из-за старого долга по зарплате: ${blockedWorkers}.${cropHint} Долг погашен — со следующего десятника они снова выйдут на работу.`;
    warnings.push({ key: "treasury-debt-block", severity: "warning", text: recoveryText });
  }
  if ((report?.skipped ?? []).length) warnings.push({ key: "skipped", severity: "warning", text: `Не выполнено операций: ${report.skipped.length}.` });
  if (dueEvents.length) warnings.push({ key: "due-events", severity: "warning", text: `Подошёл срок запланированных событий: ${dueEvents.length}.` });
  for (const text of events?.warnings ?? []) warnings.push({ key: "events", severity: "warning", text: String(text) });
  return {
    ok: true,
    operationId,
    holdingId: id,
    holdingName: String(source.name || "Владение"),
    qd: periodQd,
    rationUnitsPerResident: selectedRationUnits,
    periodLabel: String(report.periodLabel || `${periodQd} QD`),
    sourceHash,
    dependencyHash,
    dataRevision: Math.max(0, Number(data?.meta?.revision) || 0),
    preparedHolding,
    ...(sharedMarketDraft ? { preparedSharedMarkets: sharedMarketDraft } : {}),
    ...(sharedTransportDraft ? { preparedSharedTransport: sharedTransportDraft } : {}),
    report,
    recovery,
    calendarAdvance,
    calendariaGate,
    clock,
    readiness,
    events,
    dueEvents,
    changeSet,
    warnings,
    preparedAt
  };
}

export async function prepareTenday(input, deps) {
  const periodQd = normalizeTendayQd(input.qd);
  if (periodQd === TENDAY_QD) return prepareSingleTenday({ ...input, qd: periodQd }, deps);
  const { data, rationUnitsPerResident, dependencyHash: suppliedDependencyHash, operationId,
    preparedAt, includeTransportProjection } = input;
  const start = checkTendayStart(input, periodQd, deps);
  if (!start.ok) return start;
  const { id, source, calendariaGate } = start;
  const batchData = calendariaGate.startDateTime ? { ...data, holdings: data.holdings.map((holding) => {
    if (String(holding.id) !== id) return holding;
    const draft = clone(holding);
    deps.advanceCalendar(draft, { snapshot: calendariaGate.snapshot,
      targetDateTime: calendariaGate.startDateTime, targetTimestamp: deps.calendarTimestamp(calendariaGate.startDateTime) });
    return draft;
  }) } : data;
  const prepared = await prepareSequentialTendays({ holdingId: id, qd: periodQd, data: batchData, rationUnitsPerResident,
    operationId, preparedAt, includeTransportProjection,
    prepareSingle: (period) => prepareSingleTenday(period, deps), reportDependencies: deps.reportDependencies });
  if (!prepared.ok) return prepared.transportReview ? { ...prepared, qd: periodQd,
    sourceHash: stableDataHash(source), dependencyHash: String(suppliedDependencyHash || deps.dependencyHash(data, id)),
    dataRevision: Math.max(0, Number(data.meta?.revision) || 0), calendariaGate,
    calendarAdvance: { dateTime: calendariaGate.targetDateTime, timestamp: calendariaGate.targetTimestamp } } : prepared;
  prepared.sourceHash = stableDataHash(source);
  prepared.dependencyHash = String(suppliedDependencyHash || deps.dependencyHash(data, id));
  prepared.calendariaGate = calendariaGate;
  prepared.changeSet = buildTendayChangeSet(source, prepared.preparedHolding, deps);
  return prepared;
}
