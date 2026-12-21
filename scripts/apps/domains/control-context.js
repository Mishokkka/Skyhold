import { buildingOperationalState } from "../../core/building-state.js";
import { isSheriffAppointment } from "../../data/control-appointments.js";
import { holdingPermissionContext } from "../../data/holding-permissions.js";
import { buildingAcceptsWorkers, buildingLaborCapacityQd, buildingWorkReservations } from "../../data/labor-model.js";
import { buildWorkAllocationTargets, residentWorkUnavailable, workFunctionMatches } from "../../data/work-allocations.js";
import { canReadResident, canReadWorkTarget, readableWorkBuilding, readableWorkHolding } from "../../data/access-guard.js";
import { normalLaborQdPerTenday, residentLaborCapacity } from "../../data/labor-budget.js";
import { isResidentPresent } from "../../data/resident-presence.js";
import { buildingServiceBlockReasons } from "../../engines/economy/building-service.js";
import { describeBuildingWorkTargets, workThreshold } from "../../engines/production/work-targets.js";
import { controlServiceFunctionId, controlTier } from "../../engines/settlement/control.js";

const CHAIN_IDS = ["sheriff-post", "guard-house", "guard-precinct", "court"];
const DEVELOPMENT_LABELS = { food: "Пища", technology: "Технологии", culture: "Культура", war: "Война" };
const whole = (value) => Math.max(0, Math.floor(Number(value) || 0));
const visible = (row, user) => user?.isGM || row?.visibility !== "gm";

export const publicControlHolding = readableWorkHolding;

export function hasControlEffect(building = {}) {
  return ["generalFlat", "generalPerWorker", "unrestOnlyFlat", "unrestOnlyPerWorker"]
    .some((key) => whole(building.control?.[key]) > 0);
}

export function controlEffectText(control = {}) {
  const parts = [];
  if (whole(control.generalFlat)) parts.push(`Общий Контроль +${whole(control.generalFlat)}`);
  if (whole(control.generalPerWorker)) parts.push(`Общий Контроль +${whole(control.generalPerWorker)} за работающего сотрудника`);
  if (whole(control.unrestOnlyFlat)) parts.push(`Против беспорядков +${whole(control.unrestOnlyFlat)}`);
  if (whole(control.unrestOnlyPerWorker)) parts.push(`Против беспорядков +${whole(control.unrestOnlyPerWorker)} за работающего сотрудника`);
  if (whole(control.maximum)) parts.push(`максимум ${whole(control.maximum)}`);
  if (whole(control.capacity)) parts.push(`охват ${whole(control.capacity)} жителей`);
  const institution = controlTier(control.ceiling);
  if (institution) parts.push(`${institution.tier} ступень (+${institution.tierProtection})`);
  return parts.join(" · ") || "Числовой эффект Контроля не задан";
}

/** Only free residents may become sheriff; Control building tasks also accept residents with free normal QD. */
export function controlResidentAvailable(holding, person, manager, { sheriff = false, assignedIds = null } = {}) {
  if (!person) return false;
  if (sheriff) {
    if (!manager?._canResidentWork?.(person, holding)) return false;
    if ((person?.workAllocations ?? []).some((row) => Number(row?.normalQd ?? row?.qd ?? 0) > 0 || Number(row?.overtimeQd ?? 0) > 0)) return false;
    if ((assignedIds ?? manager?._assignedWorkerSet?.(holding))?.has(String(person.id))) return false;
    if (isSheriffAppointment(person)) return true;
    return !String(person?.workAssignment ?? "")
      && ["", "Свободен", "Без работы", "Ребенок"].includes(String(person?.role ?? ""));
  }
  if (residentWorkUnavailable(holding, person)) return false;
  const cap = residentLaborCapacity(person, normalLaborQdPerTenday(holding));
  const usedNormal = (person?.workAllocations ?? []).reduce((sum, row) => (
    sum + Math.max(0, Math.floor(Number(row?.normalQd ?? row?.qd ?? 0) || 0))
  ), 0);
  return cap.normalQd - usedNormal > 0;
}

export function prepareControlContext(holding, catalog = [], summary = {}, manager, { user = globalThis.game?.user } = {}) {
  const permission = holdingPermissionContext(holding, { user });
  const canAssign = permission.canEditBuildings && typeof manager?._assignPersonToBuilding === "function";
  const scopedHolding = publicControlHolding(holding, user);
  const people = scopedHolding?.people?.list ?? [];
  const buildings = scopedHolding?.buildings?.list ?? [];
  const targets = buildWorkAllocationTargets(scopedHolding).filter((row) => canReadWorkTarget(holding, row, user));
  const reservedQd = buildingWorkReservations(scopedHolding, { canRead: (person) => canReadResident(person, user) });
  const sourcesById = new Map((summary.sources ?? []).map((source) => [String(source.id), source]));
  const totals = manager?._developmentSummary?.(holding)?.totals ?? {};
  const templates = new Map(catalog.map((template) => [String(template.id), template]));
  const templateName = (id) => {
    const template = templates.get(String(id));
    return template && !visible(template, user) ? "Скрытая предпосылка" : template?.name || id;
  };
  const assignedIds = manager?._assignedWorkerSet?.(scopedHolding) ?? new Set();
  const freePeople = people.filter((person) => visible(person, user) && controlResidentAvailable(scopedHolding, person, manager, { assignedIds }));
  const sheriffPeople = people.filter((person) => isSheriffAppointment(person) && !person.dead && visible(person, user));
  const sheriffSource = (summary.sources ?? []).find((source) => source.sourceKind === "appointment");
  const selectedSheriffId = sheriffSource?.id?.replace(/^sheriff:/, "") ?? String(sheriffPeople[0]?.id ?? "");
  const sheriffOptions = people.filter((person) => visible(person, user)
    && (sheriffPeople.includes(person) || controlResidentAvailable(scopedHolding, person, manager, { sheriff: true, assignedIds })))
    .map((person) => ({ id: person.id, name: person.name || "Житель", selected: String(person.id) === selectedSheriffId,
      disabled: String(person.id) !== selectedSheriffId && !controlResidentAvailable(scopedHolding, person, manager, { sheriff: true, assignedIds }) }));

  const jobs = buildings.filter((building) => hasControlEffect(building) && visible(building, user) && buildingAcceptsWorkers(building))
    .map((building) => {
      const state = buildingOperationalState(building);
      const controlFn = controlServiceFunctionId(building);
      const buildingId = String(building.id);
      const functions = controlFn
        ? targets.filter((target) => target.sourceId === buildingId && workFunctionMatches(target.functionId, controlFn))
        : [];
      const availableFunctions = functions.filter((target) => target.available);
      const namesByFunction = new Map(functions.map((target) => [target.functionId, target.functionName]));
      const workers = [];
      let allocatedQd = 0;
      for (const person of people) {
        if (!canReadResident(person, user) || person.dead || !isResidentPresent(person)) continue;
        for (const row of person.workAllocations ?? []) {
          const functionId = String(row?.functionId ?? "");
          if (!controlFn || String(row?.sourceId ?? "") !== buildingId || !workFunctionMatches(functionId, controlFn)) continue;
          const qd = whole(row?.normalQd ?? row?.qd) + whole(row?.overtimeQd);
          if (!qd) continue;
          allocatedQd += qd;
          workers.push({ id: String(person.id), name: person.name || "Житель", functionId,
            functionName: namesByFunction.get(functionId) ?? functionId, canRemove: canAssign });
        }
      }
      const workerIds = workers.map((worker) => worker.id);
      const candidates = freePeople.filter((person) => {
        const admission = manager?._buildingWorkerAdmission?.(building, person);
        return user?.isGM || !admission?.hard || admission.eligible || admission.overridden;
      }).map((person) => ({ id: person.id, name: person.name || "Житель" }));
      const capacityQd = buildingLaborCapacityQd(building);
      const buildingUsedQd = reservedQd.get(buildingId) ?? 0;
      const source = sourcesById.get(buildingId);
      const institution = controlTier(building.control.ceiling);
      const staffing = building.control.generalPerWorker > 0 && institution
        ? `${source?.workers ?? 0} из ${whole(building.workersMax)} работников · охват ${source?.effectiveCapacity ?? 0} из ${whole(building.control.capacity)} · ${institution.tier} ступень` : "";
      const workerCount = new Set(workerIds).size;
      return { id: building.id, staffing, name: building.name || "Здание", role: building.workerRole || "Сотрудник учреждения",
        workers, hasWorkers: workers.length > 0, capacityQd, buildingUsedQd, allocatedQd,
        hasCapacityLimit: capacityQd !== null,
        capacityFull: canAssign && state.operational && availableFunctions.length > 0
          && capacityQd !== null && buildingUsedQd >= capacityQd,
        count: workerCount, workerCount, qd: functions[0]?.minQd ?? 0, admission: building.workerProfile?.admission?.text || "",
        candidates, availableFunctions, multipleFunctions: availableFunctions.length > 1, firstFunctionId: availableFunctions[0]?.functionId,
        canAdd: canAssign && state.operational && availableFunctions.length > 0
          && (capacityQd === null || buildingUsedQd < capacityQd) && candidates.length > 0,
        stateLabel: state.operational && !availableFunctions.length ? "Нет доступной функции" : state.label };
    });

  // Keep catalog customizations. Owned buildings remain visible even if their template was removed.
  const rows = new Map(catalog.filter((row) => hasControlEffect(row) && visible(row, user)).map((row) => [String(row.id), row]));
  for (const building of buildings.filter((row) => hasControlEffect(row) && visible(row, user))) {
    const key = String(building.templateId || building.id);
    if (!rows.has(key)) rows.set(key, { ...building, id: key });
  }
  const progression = [...rows.values()].map((entry) => {
    const template = readableWorkBuilding(scopedHolding, entry, user);
    const owned = buildings.filter((building) => String(building.templateId || building.id) === String(template.id) && visible(building, user));
    const instances = owned.map((building) => {
      const state = buildingOperationalState(building);
      const instanceControlFn = controlServiceFunctionId(building);
      const status = instanceControlFn ? buildingServiceBlockReasons(scopedHolding, building, instanceControlFn) : { active: false, reasons: [] };
      const source = sourcesById.get(String(building.id));
      return { id: building.id, name: building.name || template.name, stateLabel: state.label, active: Boolean(source),
        actualEffects: source ? `Охрана +${source.general} · против беспорядков +${source.unrestOnly}${source.tier ? ` · охвачено ${source.usedCoverage} из ${source.effectiveCapacity}` : ""}` : "Сейчас Контроль не даёт",
        effects: controlEffectText(building.control), reasons: status.reasons.map((reason) => reason.text).join("; ") };
    });
    const required = (template.requiredBuildingIds ?? []).map(templateName);
    const any = (template.requiredAnyBuildingIds ?? []).map(templateName);
    const requirements = Object.entries(DEVELOPMENT_LABELS).filter(([key]) => whole(template.requirements?.[key]))
      .map(([key, label]) => ({ label, required: whole(template.requirements[key]), current: whole(totals[key]),
        met: whole(totals[key]) >= whole(template.requirements[key]) }));
    const builtCount = owned.filter((building) => {
      const state = buildingOperationalState(building);
      return ["active", "disabled"].includes(state.lifecycle) && state.condition !== "destroyed";
    }).length;
    const controlFn = controlServiceFunctionId(template);
    const controlTarget = controlFn && template.production?.version === 2
      ? describeBuildingWorkTargets(scopedHolding, template).find((target) => workFunctionMatches(target.functionId, controlFn))
      : null;
    const { minQd: qd, thresholdMode } = controlFn
      ? (controlTarget ?? workThreshold(scopedHolding, template, template[controlFn]))
      : { minQd: 0, thresholdMode: "calendar" };
    return { id: template.id, name: template.name || "Здание", stage: whole(template.developmentStage),
      effects: controlEffectText(template.control), activation: qd > 0
        ? `Исправность и обслуживание. Порог: ${qd} QD за десятник (${thresholdMode === "fixed" ? "фиксированный" : "по календарю"}).`
        : "Исправность и обслуживание.",
      minWorkers: whole(template.activation?.minWorkers ?? template.workersMin), maxWorkers: whole(template.workersMax),
      qd, prerequisites: [required.length ? `Нужны: ${required.join(", ")}` : "",
        any.length ? `Одно из: ${any.join(", ")}` : ""].filter(Boolean).join(". "), requirements,
      instances, present: builtCount > 0, statusLabel: builtCount ? `Построено: ${builtCount} · работает: ${instances.filter((row) => row.active).length}`
        : owned.length ? `Не построено · записей: ${owned.length}` : "Отсутствует" };
  }).sort((a, b) => a.stage - b.stage || a.name.localeCompare(b.name, "ru"));

  const chain = CHAIN_IDS.map((id) => progression.find((row) => row.id === id)).filter(Boolean);
  const otherBuildings = progression.filter((row) => !CHAIN_IDS.includes(String(row.id)));
  return { canAssign, permissionReason: !permission.mayEditBuildings ? "Назначения доступны с правом редактирования зданий."
    : !permission.writeAvailable ? permission.authorityStatus.detail : !canAssign ? "Откройте главное окно поселения для назначений." : "",
    sheriff: { options: sheriffOptions, empty: !selectedSheriffId, active: Boolean(sheriffSource),
      names: sheriffPeople.map((person) => person.name || "Житель").join(", ") || "Не назначен", multiple: sheriffPeople.length > 1 },
    jobs, hasJobs: jobs.length > 0,
    buildingGroups: [
      { label: "Прогрессия учреждений охраны", chain: true, rows: chain },
      { label: "Другие здания Контроля", chain: false, rows: otherBuildings }
    ], chain, otherBuildings };
}
