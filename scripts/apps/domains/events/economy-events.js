// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { escapeHtml } from "../../../core/helpers.js";
import { SkyholdData } from "../../../data/store.js";
import { clone, makeId } from "../../../data/utils.js";
import { stableDataHash } from "../../../data/storage-commit.js";
import { appendHoldingOperation } from "../../../data/operations.js";
import { mergeHoldingDefaults } from "../../../data/normalizers.js";
import { withResourceCatalog } from "../../../core/resources.js";
import { adjustResidentAttributesForAgeTransition, ageGroupFromAge, ageThresholdsFor, raceKeyFromResident } from "../../../generators/resident-rules.js";
import { isResidentInPopulation } from "../../../data/resident-presence.js";
import { recordedWorkThreshold } from "../../../engines/production/work-targets.js";
import { buildingServiceBlockReasons, serviceFuelBlockReason, traceFunctionQd, traceFunctionWorkerIds } from "../../../engines/economy/building-service.js";
import { buildingCompositionStatus, workerMatchesCompositionRequirement } from "../../../engines/workers/building-qualification.js";
import { SCHOOL_MILESTONE_REPORT_PREFIX } from "../../../engines/tenday/operation-payload.js";
import { addCalendariaQd, calendariaDateKey, formatCalendariaDateTime, getCalendariaSnapshot, parseCalendariaDateInput, timestampForCalendariaDate } from "../../../integrations/calendaria-bridge.js";
import {
  applyPreparedTenday,
  normalizeTendayQd,
  preparedTendayReplay,
  tendayDependencySnapshot
} from "./tenday-preview.js";
import { createHoldingChatMessage, foundryChatSpeaker } from "../../../integrations/foundry-runtime.js";
import { buildTendayOperationPayload } from "../../../engines/tenday/operation-payload.js";
import { openTendayApp, openTendayHistory } from "../../lazy-apps.js";
import { prepareTenday } from "../../../workflows/tenday/prepare-single.js";
import { productionOperationFunctionId } from "../../../data/access-guard.js";
import { resolveCanonicalFunctionProvider } from "../../../engines/production/building-queries.js";
import { projectPublicTendayChatV74, tendayProductionReportRows } from "../../../engines/production/projection.js";

export function tendayPeriodRange(prepared = {}) {
  const after = Number(prepared?.clock?.afterPeriod);
  const before = Number(prepared?.clock?.beforePeriod);
  const count = Math.max(1, Math.floor((Number(prepared?.qd) || 40) / 40));
  const first = Number.isFinite(before) ? before + 1 : Number.isFinite(after) ? Math.max(1, after - count + 1) : NaN;
  if (count > 1 && Number.isFinite(first) && Number.isFinite(after) && after > first) {
    return { plural: true, label: `№${first}–${after}` };
  }
  return { plural: false, label: `№${prepared?.clock?.afterPeriod ?? "—"}` };
}

export const EconomyEventActions = {
  click: {
    "run-economy-period": "_onRunEconomyPeriod",
    "open-tenday-history": "_onOpenTendayHistory"
  }
};

export const EconomyEventDomain = {
async _onOpenTendayHistory(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  const operationId = String(event.currentTarget?.dataset?.operationId ?? "");
  const data = SkyholdData.get();
  const holdingId = this._activeWritableHoldingId(data);
  const holding = (data?.holdings ?? []).find((row) => String(row?.id ?? "") === String(holdingId ?? ""));
  const operation = (holding?.log ?? []).find((row) => String(row?.operationId ?? row?.id ?? "") === operationId);
  if (!operation || String(operation.type ?? "") !== "tenday") {
    ui.notifications?.warn?.("Сохранённый отчёт десятника не найден.");
    return;
  }
  const app = await openTendayHistory({ holdingId, holdingName: holding.name, operation });
  if (!app) ui.notifications?.warn?.("Эта старая операция не содержит полного отчёта.");
},

async _onRunEconomyPeriod(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  const qd = normalizeTendayQd(event.currentTarget?.dataset?.qd);
  const data = SkyholdData.get();
  const holdingId = this._activeWritableHoldingId(data);
  if (!holdingId) return this._warnNoActiveHolding();
  return openTendayApp({ holdingId, qd });
},

_tendayDependencyHash(data, holdingId) {
  const snapshot = tendayDependencySnapshot(data, holdingId);
  return snapshot ? stableDataHash(snapshot) : "";
},

_isPreparedTendayCurrent(prepared = {}, suppliedData = null) {
  if (!prepared?.holdingId || !prepared?.dependencyHash) return false;
  const data = suppliedData ?? SkyholdData.view();
  // External world settings are included in the hash, not the data revision.
  return this._tendayDependencyHash(data, prepared.holdingId) === prepared.dependencyHash
    && this._checkPreparedTendayCalendar(prepared, data).ok;
},

_checkPreparedTendayCalendar(prepared, data) {
  const holding = data?.holdings?.find((row) => String(row.id) === String(prepared.holdingId));
  const gate = this._checkCalendariaEconomyAdvance(holding, prepared.qd);
  if (!gate.ok) return gate;
  const wasAvailable = Boolean(prepared.calendariaGate?.snapshot?.available);
  if (wasAvailable !== Boolean(gate.snapshot?.available)) {
    return { ok: false, message: "Подключение Calendaria изменилось после расчёта. Подготовь десятник заново." };
  }
  if (wasAvailable && (gate.targetTimestamp !== prepared.calendarAdvance?.timestamp
    || calendariaDateKey(gate.targetDateTime) !== calendariaDateKey(prepared.calendarAdvance?.dateTime))) {
    return { ok: false, message: "Дата расчёта Calendaria изменилась. Подготовь десятник заново." };
  }
  return { ok: true };
},

async _prepareTendayOperation({ dataView, operationId, preparedAt, ...input } = {}) {
  if (!game.user?.isGM) return { ok: false, message: "Провести десятник может только GM." };
  return prepareTenday({ ...input, data: dataView ?? SkyholdData.view(),
    operationId: operationId || makeId("tenday", 20), preparedAt: preparedAt || new Date().toISOString() }, {
    checkCalendar: this._checkCalendariaEconomyAdvance.bind(this),
    advanceCalendar: this._commitCalendariaEconomyAdvance.bind(this),
    dependencyHash: this._tendayDependencyHash.bind(this),
    isFoodResource: this._isFoodResource.bind(this),
    roomLabel: this._storageRoomLabel.bind(this),
    formatNumber: this._formatNumber.bind(this),
    periodLabel: (qd) => this._periodLabel(qd),
    runCycle: this._runTendayCycleV74.bind(this),
    readiness: this._tendayReadinessContext.bind(this),
    schoolContext: this._schoolEducationContext.bind(this),
    advanceRecovery: this._advanceResidentRecovery.bind(this),
    advanceAges: this._advanceResidentAges.bind(this),
    appendStorageLog: this._appendEconomyStorageLog.bind(this),
    prepareEvents: this._prepareTendayRandomEvents?.bind(this),
    safeNumber: this._safeNumber.bind(this),
    formatCurrency: this._formatCopperCurrency.bind(this),
    normalizeHolding: (holding, resources) => withResourceCatalog(resources, () => mergeHoldingDefaults(holding)),
    calendarTimestamp: timestampForCalendariaDate,
    reportDependencies: () => this._economyReportDependencies?.() ?? {},
    projectTransport: async (data, holding, qd) => {
      const { projectTendayTransport } = await import("../../../workflows/transport/tenday-review.js");
      return projectTendayTransport(data, holding, qd, this);
    }
  });
},

async _applyPreparedTendayOperation(prepared = {}) {
  if (!game.user?.isGM) return { ok: false, message: "Провести десятник может только GM." };
  if (!prepared?.ok || !prepared?.preparedHolding || !prepared?.holdingId) return { ok: false, message: "Подготовленный расчёт десятника отсутствует." };
  const payload = buildTendayOperationPayload(prepared);
  const result = await SkyholdData.updateHolding(prepared.holdingId, (holding, data) => {
    const replay = preparedTendayReplay(holding, prepared.operationId);
    if (replay) {
      return SkyholdData.skipTransaction({
        ok: true,
        replay: true,
        duplicate: true,
        holding: clone(holding),
        operationId: prepared.operationId
      });
    }
    if (prepared.preparedHolding.special?.transportV2?.orders?.some(order => order.status === "needsResolution")) {
      return SkyholdData.skipTransaction({ ok: false, stale: true,
        message: "Разберите происшествия перевозок и подготовьте десятник заново перед проведением хозяйства." });
    }
    const dependencyHash = this._tendayDependencyHash(data, prepared.holdingId);
    if (!dependencyHash || dependencyHash !== prepared.dependencyHash) {
      return SkyholdData.skipTransaction({ ok: false, stale: true, message: "Владение или влияющий каталог изменились после расчёта. Подготовь десятник заново." });
    }
    const calendarCheck = this._checkPreparedTendayCalendar(prepared, data);
    if (!calendarCheck.ok) return SkyholdData.skipTransaction({ ...calendarCheck, stale: true });
    const applied = applyPreparedTenday(holding, prepared.preparedHolding, prepared.sourceHash, { hash: stableDataHash, clone });
    if (!applied.ok) {
      return SkyholdData.skipTransaction({ ok: false, stale: true, message: "Владение изменилось после расчёта. Подготовь десятник заново." });
    }
    if (prepared.preparedSharedMarkets) data.meta.sharedMarkets = clone(prepared.preparedSharedMarkets);
    if (prepared.preparedSharedTransport) data.meta.transportV2 = clone(prepared.preparedSharedTransport);
    const periodRange = tendayPeriodRange(prepared);
    appendHoldingOperation(holding, {
      operationId: prepared.operationId,
      type: "tenday",
      createdAt: new Date().toISOString(),
      title: `${periodRange.plural ? "Проведены десятники" : "Проведён десятник"} ${periodRange.label}: ${prepared.holdingName}`,
      summary: `Казна ${prepared.changeSet?.money?.deltaText ?? "0"}; изменено ресурсов ${prepared.changeSet?.resources?.length ?? 0}; стройки ${prepared.report?.construction?.attempts ?? 0}; события ${prepared.events?.events?.length ?? 0}.`,
      payload
    });
    return { ok: true, holding: clone(holding), operationId: prepared.operationId };
  }, { fallback: false, reason: `economy:tenday:${prepared.operationId}` });
  if (!result?.ok) return result ?? { ok: false, message: "Не удалось записать десятник." };
  if (result.replay) return { ...result, chatPosted: false, chatError: "", prepared };

  let chatPosted = true;
  let chatError = "";
  try {
    await this._postTendaySummaryChat(result.holding, prepared);
  } catch (error) {
    chatPosted = false;
    chatError = error?.message ?? String(error);
    console.error("FBL Skyhold | Tenday committed, but chat summary failed", error);
    ui.notifications.warn("Десятник проведён, но краткую карточку не удалось отправить в чат.");
  }
  this.requestRender?.();
  return { ...result, chatPosted, chatError, prepared };
},

_advanceResidentRecovery(holding, days = 0) {
  const delta = Math.max(0, Math.floor(this._safeNumber(days, 0)));
  if (!delta) return { recovered: 0 };
  let recovered = 0;
  for (const person of holding?.people?.list ?? []) {
    const current = Math.max(0, Math.floor(this._safeNumber(person?.injuredDays, 0)));
    if (!current) continue;
    const next = Math.max(0, current - delta);
    person.injuredDays = next;
    if (next <= 0) {
      recovered += 1;
      if (/ранен|тяжело|сломлен|injured|wound/i.test(String(person.status ?? ""))) person.status = "";
      if (person.battleCondition) person.battleCondition = "";
    } else {
      person.status = `Ранен (${next} дн.)`;
    }
  }
  return { recovered };
},

_advanceResidentAges(holding, years = 1, { schoolPeriodKey = "", school: periodSchool = null } = {}) {
  const count = Math.max(0, Math.floor(this._safeNumber(years, 0)));
  if (!count) return { aged: 0, changed: 0 };
  const school = periodSchool ?? this._schoolEducationContext(holding, schoolPeriodKey);
  let aged = 0;
  let changed = 0;
  const education = [];
  for (const person of holding?.people?.list ?? []) {
    if (!person || person.dead) continue;
    const oldAge = Math.max(0, Math.floor(this._safeNumber(person.age, 0)));
    const oldGroup = ageGroupFromAge(person.age, person.race, person.subrace, person.raceId);
    const newAge = Math.max(0, oldAge + count);
    if (school.active && isResidentInPopulation(person, holding)) {
      for (const decision of this._applySchoolEducation(holding, person, oldAge, newAge, school)) education.push(decision);
    }
    person.age = newAge;
    const newGroup = ageGroupFromAge(person.age, person.race, person.subrace, person.raceId);
    person.ageGroup = newGroup;
    aged += 1;
    if (oldGroup !== newGroup) {
      changed += 1;
      const groups = ["Ре", "Мл", "Вз", "Ст"];
      const oldIndex = groups.indexOf(oldGroup);
      const newIndex = groups.indexOf(newGroup);
      const names = { strength: "Сила", agility: "Ловкость", wits: "Разум", empathy: "Эмпатия" };
      const transitionNotes = [];
      if (oldIndex >= 0 && newIndex > oldIndex) {
        for (let index = oldIndex + 1; index <= newIndex; index += 1) {
          const fromGroup = groups[index - 1];
          const toGroup = groups[index];
          const adjusted = adjustResidentAttributesForAgeTransition(person.attributes, fromGroup, toGroup);
          person.attributes = adjusted.attributes;
          const changeText = adjusted.changes
            .map(({ key, delta }) => `${names[key]} ${delta > 0 ? "+" : ""}${delta}`)
            .join(", ");
          transitionNotes.push(`${fromGroup} → ${toGroup}${changeText ? `; ${changeText}` : ""}`);
        }
      }
      const prefix = oldGroup === "Ре" ? "Вырос" : "Возрастная категория изменилась";
      person.notes = [String(person.notes ?? "").trim(), `${prefix}: ${transitionNotes.join("; ") || `${oldGroup} → ${newGroup}`}.`].filter(Boolean).join("\n");
    }
  }
  return { aged, changed, educated: education.length, education };
},

_schoolEducationContext(holding, periodKey) {
  const teachers = new Set();
  let publicSchool = false;
  const peopleById = new Map((holding?.people?.list ?? []).map((person) => [String(person?.id ?? ""), person]));
  for (const building of holding?.buildings?.list ?? []) {
    const id = `${String(building?.id ?? "")} ${String(building?.templateId ?? "")}`.toLowerCase();
    const name = String(building?.name ?? "").toLowerCase();
    if (building.functions?.culture !== true || !(id.includes("school") || name.includes("школ"))) continue;
    const state = building.serviceState;
    if (!periodKey || state?.periodKey !== periodKey) continue;
    const provider = resolveCanonicalFunctionProvider(building, "culture");
    const canonicalFnId = provider ? productionOperationFunctionId(provider) : "culture";
    if (serviceFuelBlockReason(state, canonicalFnId)) continue;
    const service = buildingServiceBlockReasons(holding, building, "culture");
    const nonLaborReasons = (service.reasons ?? []).filter((reason) => !["workers-missing", "qd-missing", "result-missing", "service-stopped", "composition-missing"].includes(reason.code));
    if (nonLaborReasons.length) continue;
    const primaryIds = traceFunctionWorkerIds(state, canonicalFnId);
    const traceFnId = primaryIds.length || canonicalFnId === "culture" ? canonicalFnId : "culture";
    const recordedIds = primaryIds.length ? primaryIds : traceFunctionWorkerIds(state, traceFnId);
    if (!recordedIds.length) continue;
    const workerQd = state?.workedQdByWorkerAndFunction;
    const workedPeople = recordedIds.map((workerId) => peopleById.get(workerId)).filter((person) => {
      if (!person || person.dead || !isResidentInPopulation(person, holding)) return false;
      if (this._safeNumber(person.injuredDays, 0) > 0) return false;
      if (workerQd && typeof workerQd === "object") {
        return traceFunctionQd({ workedQdByFunction: workerQd[String(person.id)] }, traceFnId) > 0;
      }
      return true;
    });
    if (!workedPeople.length) continue;
    const totalWorkedQd = workerQd && typeof workerQd === "object"
      ? workedPeople.reduce((sum, person) => sum + traceFunctionQd({ workedQdByFunction: workerQd[String(person.id)] }, traceFnId), 0)
      : workedPeople.length === recordedIds.length ? traceFunctionQd(state, traceFnId) : 0;
    const requiredQd = Math.max(1, recordedWorkThreshold(holding, building, traceFnId, provider ?? building.culture, { periodKey }).minQd);
    if (totalWorkedQd < requiredQd) continue;
    const adults = workedPeople.filter((person) => ageGroupFromAge(person.age, person.race, person.subrace, person.raceId) !== "Ре");
    if (!adults.length) continue;
    const composition = buildingCompositionStatus(building, adults, { excludeGroups: ["ЧУДОТВОРЕЦ"] });
    if (!composition.met) continue;
    for (const person of adults) {
      if (!composition.requirements.length || composition.requirements.some((rule) => workerMatchesCompositionRequirement(person, rule))) {
        teachers.add(person.id);
        if (building.visibility !== "gm" && provider?.visibility !== "gm") publicSchool = true;
      }
    }
  }
  return { active: teachers.size > 0, teacherCount: teachers.size, publicSchool };
},

_childEducationMilestones(person = {}) {
  const thresholds = ageThresholdsFor(raceKeyFromResident(person));
  const young = Math.max(1, Math.floor(this._safeNumber(thresholds?.young, 18)));
  return [
    { key: "child-third-1", age: Math.max(1, Math.floor(young / 3)), label: "первая треть детства" },
    { key: "child-third-2", age: Math.max(1, Math.floor((young * 2) / 3)), label: "вторая треть детства" },
    { key: "child-end", age: young, label: "выход из детства" }
  ];
},

_applySchoolEducation(holding, person = {}, oldAge = 0, newAge = 0, school = {}) {
  const oldGroup = ageGroupFromAge(oldAge, person.race, person.subrace, person.raceId);
  if (oldGroup !== "Ре") return [];
  if (!Array.isArray(person.educationMilestones)) person.educationMilestones = [];
  const done = new Set(person.educationMilestones.map((value) => String(value)));
  const resolutions = [];
  for (const milestone of this._childEducationMilestones(person)) {
    if (done.has(milestone.key)) continue;
    if (!(oldAge < milestone.age && newAge >= milestone.age)) continue;
    person.educationMilestones.push(milestone.key);
    const operationId = `school-milestone:${String(person?.id ?? "resident")}:${milestone.key}:${milestone.age}`;
    const summary = `${SCHOOL_MILESTONE_REPORT_PREFIX}${person.name || "Ребёнок"} · ${milestone.label}. ГМ определяет ролевой результат. Характеристики и черты сохраняются.`;
    appendHoldingOperation(holding, {
      operationId,
      type: "system",
      title: `Решение ГМа: обучение ${person.name || "ребёнка"}`,
      summary,
      payload: { needsResolution: true, resolutionKind: "school-milestone", residentId: person.id, milestone: milestone.key, age: milestone.age, teacherCount: school.teacherCount }
    });
    if (school.publicSchool) {
      person.notes = [String(person.notes ?? "").trim(), `Школа: достигнута веха «${milestone.label}».`].filter(Boolean).join("\n");
    }
    resolutions.push(summary);
  }
  return resolutions;
},

_checkCalendariaEconomyAdvance(holding, qd = 0) {
  const snapshot = getCalendariaSnapshot();
  if (!snapshot.available) return { ok: true, snapshot, targetDateTime: null, targetTimestamp: null };
  const calendar = holding?.gm?.calendaria ?? {};
  const lastDateTime = calendar.lastDateTime && typeof calendar.lastDateTime === "object" ? calendar.lastDateTime : null;
  if (!snapshot.dateTime || !Number.isFinite(snapshot.timestamp)) {
    return { ok: false, snapshot, message: "Calendaria не смогла определить текущую дату. Проверь календарь и повтори расчёт." };
  }
  if (!lastDateTime) {
    const startDateTime = addCalendariaQd(snapshot.dateTime, -qd);
    if (!startDateTime) return { ok: false, snapshot, message: "Calendaria не смогла определить начало периода. Укажи дату последнего обновления." };
    return { ok: true, snapshot, startDateTime, targetDateTime: snapshot.dateTime, targetTimestamp: snapshot.timestamp };
  }
  const targetDateTime = addCalendariaQd(lastDateTime, qd);
  const targetTimestamp = timestampForCalendariaDate(targetDateTime);
  if (!targetDateTime || !Number.isFinite(targetTimestamp)) {
    return { ok: false, snapshot, message: "Calendaria не смогла рассчитать дату следующего десятника. Проверь дату последнего обновления и календарь." };
  }
  if (Number.isFinite(targetTimestamp) && Number.isFinite(Number(snapshot.timestamp)) && targetTimestamp > Number(snapshot.timestamp) + 0.0001) {
    return {
      ok: false,
      snapshot,
      targetDateTime,
      targetTimestamp,
      message: `Нельзя обновить владение дальше текущей даты Calendaria. Последнее обновление: ${formatCalendariaDateTime(lastDateTime)}; попытка: ${formatCalendariaDateTime(targetDateTime)}; сейчас: ${snapshot.text}.`
    };
  }
  return { ok: true, snapshot, targetDateTime, targetTimestamp };
},

_commitCalendariaEconomyAdvance(holding, gate = {}, agingOptions = {}) {
  const snapshot = gate.snapshot ?? getCalendariaSnapshot();
  if (!snapshot.available) return { available: false, aging: null, dateTime: null, timestamp: null };
  if (!holding.gm) holding.gm = {};
  if (!holding.gm.calendaria || typeof holding.gm.calendaria !== "object") holding.gm.calendaria = {};
  const previous = holding.gm.calendaria.lastDateTime && typeof holding.gm.calendaria.lastDateTime === "object" ? holding.gm.calendaria.lastDateTime : null;
  const dateTime = gate.targetDateTime ?? snapshot.dateTime;
  let aging = null;
  if (previous && dateTime && Number.isFinite(Number(previous.year)) && Number.isFinite(Number(dateTime.year)) && Number(dateTime.year) > Number(previous.year)) {
    aging = this._advanceResidentAges(holding, Math.max(1, Math.floor(Number(dateTime.year) - Number(previous.year))), agingOptions);
  }
  const timestamp = Number.isFinite(gate.targetTimestamp) ? gate.targetTimestamp : snapshot.timestamp;
  holding.gm.calendaria.lastDateTime = dateTime ? (foundry?.utils?.deepClone?.(dateTime) ?? JSON.parse(JSON.stringify(dateTime))) : null;
  holding.gm.calendaria.lastTimestamp = Number.isFinite(timestamp) ? timestamp : null;
  holding.gm.calendaria.lastDateKey = calendariaDateKey(dateTime);
  holding.gm.calendaria.lastDateText = dateTime ? formatCalendariaDateTime(dateTime) : "";
  return { available: true, aging, dateTime, timestamp: holding.gm.calendaria.lastTimestamp };
},

async _onCalendariaLastDateChange(event) {
  event.preventDefault();
  event.stopPropagation();
  if (!game.user?.isGM) return;
  const value = String(event.currentTarget?.value ?? "").trim();
  try {
    const snapshot = getCalendariaSnapshot();
    const parsed = parseCalendariaDateInput(value, snapshot.dateTime);
    if (!parsed && value && /^-?\d+\D+\d{1,2}\D+\d{1,2}/.test(value)) {
      ui.notifications.warn("Такого месяца нет в активном календаре Calendaria. Для этого календаря используйте месяц из доступного диапазона.");
      this.requestRender();
      return;
    }
    const result = await this._updateActiveHolding((holding) => {
      if (!holding.gm) holding.gm = {};
      if (!holding.gm.calendaria || typeof holding.gm.calendaria !== "object") holding.gm.calendaria = {};
      if (!parsed && value) {
        holding.gm.calendaria.lastDateText = value;
        holding.gm.calendaria.lastDateTime = null;
        holding.gm.calendaria.lastTimestamp = null;
        holding.gm.calendaria.lastDateKey = value;
        return { warnTextDate: true };
      }
      if (parsed) {
        const timestamp = timestampForCalendariaDate(parsed);
        holding.gm.calendaria.lastDateTime = parsed;
        holding.gm.calendaria.lastTimestamp = Number.isFinite(timestamp) ? timestamp : null;
        holding.gm.calendaria.lastDateKey = calendariaDateKey(parsed);
        holding.gm.calendaria.lastDateText = formatCalendariaDateTime(parsed);
        return { warnTextDate: false };
      }
      holding.gm.calendaria.lastDateText = "";
      holding.gm.calendaria.lastDateTime = null;
      holding.gm.calendaria.lastTimestamp = null;
      holding.gm.calendaria.lastDateKey = "";
      return { warnTextDate: false };
    }, { reason: "economy:set-calendaria-date" });
    if (!result) return;
    if (result.warnTextDate) ui.notifications.warn("Дата сохранена как текст. Для защиты от перегонки времени используй формат ГГГГ-ММ-ДД ЧЧ:ММ.");
    this.requestRender();
  } catch (error) {
    console.error("FBL Skyhold | Failed to set Calendaria last update date", error);
    ui.notifications.error("Не удалось сохранить дату последнего обновления. Подробности в консоли.");
  }
},

async _postTendaySummaryChat(holding, prepared = {}) {
  const rawReport = prepared?.report ?? {};
  const isPublic = holding.visibility !== "gm";
  const report = isPublic ? projectPublicTendayChatV74(holding, rawReport) : rawReport;
  const production = tendayProductionReportRows(report);
  const changeSet = prepared?.changeSet ?? {};
  const money = changeSet?.money ?? { before: 0, after: 0, delta: 0 };
  const moneyDelta = isPublic ? report.ledgerTotals.moneyIn - report.ledgerTotals.moneyOut : this._safeNumber(money.delta, 0);
  const moneyDeltaText = `${moneyDelta > 0 ? "+" : moneyDelta < 0 ? "−" : ""}${this._formatCopperCurrency(Math.abs(moneyDelta))}`;
  const food = report?.food ?? {};
  const publicEvents = (prepared?.events?.events ?? []).filter((event) => !isPublic || String(event?.visibility ?? "public") !== "gm");
  const publicTitles = publicEvents.slice(0, 3).map((event) => String(event?.title ?? "Событие"));
  const publicEventText = publicTitles.length
    ? `${publicTitles.join("; ")}${publicEvents.length > publicTitles.length ? `; ещё ${publicEvents.length - publicTitles.length}` : ""}`
    : "Активных событий нет.";
  const construction = report?.construction ?? {};
  const skipped = [...production.skipped, ...(report.skipped ?? [])];
  const producedCount = production.produced.length + (report.produced ?? []).length;
  const consumedCount = production.consumed.length + (report.consumed ?? []).length;
  const treasuryText = isPublic ? `по открытым записям: ${moneyDeltaText}`
    : `${this._formatCopperCurrency(money.before)} → ${this._formatCopperCurrency(money.after)} (${moneyDeltaText})`;
  const periodRange = tendayPeriodRange(prepared);
  const periodHeading = `${periodRange.plural ? "Десятники" : "Десятник"} ${periodRange.label}`;
  await createHoldingChatMessage(holding, {
    speaker: foundryChatSpeaker({ alias: holding.name || "Владение" }),
    content: `
      <div class="fbls-chat-card fbls-chat-tenday-summary">
        <h3>${escapeHtml(periodHeading)}: ${escapeHtml(holding.name || "Владение")}</h3>
        <p><strong>Казна:</strong> ${escapeHtml(treasuryText)}.</p>
        ${isPublic ? "" : `<p><strong>Пища:</strong> съедено ${this._safeNumber(food.eaten, 0)} из ${this._safeNumber(food.needed, 0)}${this._safeNumber(food.hungryResidentDays, 0) > 0 ? `; голод ${this._safeNumber(food.hungryResidentDays, 0)} человеко-дней` : ""}.</p>`}
        <p><strong>Хозяйство:</strong> производственных изменений ${producedCount}, расходных ${consumedCount}${isPublic ? "" : `; стройки ${this._safeNumber(construction.attempts, 0)}, завершено ${this._safeNumber(construction.completed, 0)}`}${production.partial.length ? `; частично ${production.partial.length}` : ""}${skipped.length ? `; не выполнено ${skipped.length}` : ""}.</p>
        <p><strong>События:</strong> ${escapeHtml(publicEventText)}</p>
      </div>
    `
  });
},

};
