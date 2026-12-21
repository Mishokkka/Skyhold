// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { SkyholdData } from "../../../data/store.js";
import { isMedicalBuilding, SPECIAL_BUILDING_KINDS } from "../../../core/building-specials.js";
import { buildingOperationalState } from "../../../core/building-state.js";
import { buildingServiceBlockReasons } from "../../../engines/economy/building-service.js";
import { isResidentInPopulation } from "../../../data/resident-presence.js";
import { reservedOccupation } from "../../../data/labor-model.js";
import { normalLaborQdPerTenday, residentLaborCapacity } from "../../../data/labor-budget.js";
import { canReadWorkTarget, readableWorkHolding } from "../../../data/access-guard.js";

export const BuildingRowsDomain = {
_isMedicalBuildingRecord(building = {}) {
  return isMedicalBuilding(building);
},

_isMedicalPatient(person = {}) {
  if (!person || person.dead) return false;
  const hasExplicitCounter = Object.hasOwn(person ?? {}, "injuredDays");
  const injured = this._safeNumber(person?.injuredDays, 0);
  if (injured > 0) return true;
  const text = `${person?.status ?? ""} ${person?.notes ?? ""} ${person?.deathNote ?? ""}`.toLowerCase();
  if (/болен|больн|лихорад|жар|карантин|инфекц/.test(text)) return true;
  return !hasExplicitCounter && /ранен|тяжело|сломлен|травм|injured|wound/.test(text);
},

_medicalPatientLabel(person = {}) {
  const parts = [];
  const injured = this._safeNumber(person?.injuredDays, 0);
  if (injured > 0) parts.push(`ранен ${injured} дн.`);
  const status = String(person?.status ?? "").trim();
  if (status && !/погиб/i.test(status)) parts.push(status);
  return parts.join("; ") || "требует ухода";
},

_medicalBuildingBaseRows(holding) {
  return (holding?.buildings?.list ?? []).filter((building) => this._isMedicalBuildingRecord(building));
},

_medicalCapacityForBuilding(holding, building, _workerContext = null) {
  const def = SPECIAL_BUILDING_KINDS.medical;
  const built = buildingOperationalState(building).operational;
  const status = buildingServiceBlockReasons(holding, building, "medical");
  const assigned = status.workforce?.count ?? 0;
  const total = status.active ? Math.max(0, this._safeNumber(status.workforce?.equivalentWorkers, 0)) : 0;
  const perEfficiency = Math.max(1, this._safeNumber(building?.medical?.patientsPerEfficiency, def.patientsPerEfficiency) || def.patientsPerEfficiency);
  const maxPatients = Math.max(0, this._safeNumber(building?.medical?.maxPatients ?? building?.medical?.capacity, def.defaultMaxPatients) || def.defaultMaxPatients);
  const rawCapacity = built && status.active && assigned > 0 ? Math.floor(total * perEfficiency) : 0;
  const capacity = Math.min(maxPatients, rawCapacity);
  const publicHolding = readableWorkHolding(holding, { isGM: false });
  const publicBuilding = publicHolding?.buildings.list.find((row) => row.id === building.id);
  const publicStatus = publicBuilding ? buildingServiceBlockReasons(publicHolding, publicBuilding, "medical") : { reasons: [] };
  const visibleAssigned = publicStatus.workforce?.count ?? 0;
  const publicEfficiency = publicStatus.active ? Math.max(0, this._safeNumber(publicStatus.workforce?.equivalentWorkers, 0)) : 0;
  const publicRawCapacity = built && publicStatus.active && visibleAssigned > 0 ? Math.floor(publicEfficiency * perEfficiency) : 0;
  const publicCapacity = Math.min(maxPatients, publicRawCapacity);
  return {
    assigned, visibleAssigned, efficiency: total, publicEfficiency, perEfficiency, maxPatients,
    rawCapacity, publicRawCapacity, capacity, publicCapacity, built, active: status.active, publicActive: publicStatus.active,
    blockReasons: status.reasons ?? [], publicBlockReasons: publicStatus.reasons ?? []
  };
},

_medicalAssignments(holding, workerContext = null, { publicOnly = false } = {}) {
  const patients = (holding?.people?.list ?? []).filter((person) => (!publicOnly || person?.visibility !== "gm")
    && isResidentInPopulation(person, holding) && this._isMedicalPatient(person));
  const buildings = this._medicalBuildingBaseRows(holding).filter((building) => !publicOnly || building?.visibility !== "gm");
  const result = new Map();
  let cursor = 0;
  for (const building of buildings) {
    const stats = this._medicalCapacityForBuilding(holding, building, workerContext);
    const capacity = publicOnly ? stats.publicCapacity : stats.capacity;
    const efficiency = publicOnly ? stats.publicEfficiency : stats.efficiency;
    const assignedPatients = patients.slice(cursor, cursor + capacity);
    cursor += assignedPatients.length;
    result.set(String(building?.id ?? ""), { ...stats, capacity, efficiency, patients: assignedPatients });
  }
  const overflow = patients.slice(cursor);
  for (const building of buildings) {
    const key = String(building?.id ?? "");
    const row = result.get(key) ?? this._medicalCapacityForBuilding(holding, building, workerContext);
    result.set(key, { ...row, overflow, totalPatients: patients.length });
  }
  return result;
},

_medicalBuildingSummary(holding, building, _workerEfficiency = null, assignmentsArg = null, options = {}) {
  const isGM = Boolean(options?.isGM ?? (typeof game !== "undefined" ? game?.user?.isGM : false));
  const assignments = assignmentsArg instanceof Map ? assignmentsArg : this._medicalAssignments(holding, null, { publicOnly: !isGM });
  const own = assignments.get(String(building?.id ?? "")) ?? { patients: [], overflow: [], totalPatients: 0, capacity: 0, assigned: 0, visibleAssigned: 0, efficiency: 0, perEfficiency: 5, built: false, blockReasons: [] };
  const efficiency = Math.max(0, this._safeNumber(isGM ? own.efficiency : (own.publicEfficiency ?? own.efficiency), 0));
  const assigned = Math.max(0, this._safeNumber(options.plannedDoctors ?? (isGM ? own.assigned : own.visibleAssigned), 0));
  const capacity = isGM ? own.capacity : (own.publicCapacity ?? own.capacity);
  const activeDoctors = (isGM ? own.active : own.publicActive) ? Math.min(assigned, isGM ? own.assigned : own.visibleAssigned) : 0;
  const rawCapacity = isGM ? (own.rawCapacity ?? capacity) : (own.publicRawCapacity ?? capacity);
  const shownPatients = own.patients ?? [];
  const visibleOverflow = own.overflow ?? [];
  const patientRows = shownPatients.map((person) => ({
    id: person.id,
    name: person.name || "Без имени",
    label: this._medicalPatientLabel(person),
    injuredDays: this._safeNumber(person?.injuredDays, 0),
    status: String(person?.status ?? ""),
    notes: String(person?.notes ?? "")
  }));
  const overflowRows = visibleOverflow.map((person) => ({ id: person.id, name: person.name || "Без имени", label: this._medicalPatientLabel(person) }));
  const used = patientRows.length;
  const free = Math.max(0, capacity - used);
  const blockText = ((isGM ? own.blockReasons : own.publicBlockReasons) ?? []).map((reason) => reason?.text).filter(Boolean).join("; ");
  const tooltip = patientRows.length
    ? patientRows.map((person) => `${person.name}: ${person.label}`).join("; ")
    : (capacity ? "Свободные койки есть, пациентов нет." : (blockText || (assigned ? "Эффективности врачей не хватает для палат." : "Без врачей лазарет не работает.")));
  return {
    enabled: true,
    doctors: activeDoctors, plannedDoctors: assigned, showDoctorGap: activeDoctors < assigned,
    doctorGapReason: blockText || "Не все назначенные работники могут оказывать медицинскую помощь.",
    inactiveReason: assigned ? `Служба не работает: ${blockText || "недостаточно эффективности для одной койки"}.` : "Врачи не назначены.",
    doctorEfficiency: efficiency,
    doctorEfficiencyText: this._formatNumber ? this._formatNumber(efficiency) : String(Math.round(efficiency * 100) / 100),
    perEfficiency: own.perEfficiency,
    maxPatients: own.maxPatients ?? SPECIAL_BUILDING_KINDS.medical.defaultMaxPatients,
    rawCapacity,
    maxPatientsPath: `${String(building?.basePath ?? "")}.medical.maxPatients`,
    capacity,
    used,
    free,
    totalPatients: own.totalPatients ?? 0,
    overflow: overflowRows.length,
    patientRows,
    overflowRows,
    hasPatients: patientRows.length > 0,
    hasOverflow: overflowRows.length > 0,
    active: capacity > 0,
    statusText: capacity > 0 ? `${used}/${capacity} пациентов` : "нет рабочих медмест",
    text: capacity > 0 ? `${used}/${capacity}` : "0/0",
    tooltip
  };
},

_holdingIndexForBuilding(building) {
  const data = this._contextData ?? SkyholdData.get();
  return data.holdings.findIndex((holding) => (holding.buildings?.list ?? []).some((item) => item.id === building?.id));
},

_buildingStatus(building) {
  return buildingOperationalState(building);
},

_medicalDoctorOptions(holding, building, options = {}) {
  const isGM = Boolean(options?.isGM ?? (typeof game !== "undefined" ? game?.user?.isGM : false));
  const optionsList = [{ id: "", name: "— Назначить врача —", disabled: false, hint: "" }];
  const people = (holding?.people?.list ?? [])
    .filter((person) => person && !person.dead && (isGM || person.visibility !== "gm") && isResidentInPopulation(person, holding) && this._safeNumber(person?.injuredDays, 0) <= 0);
  for (const person of people) {
    const id = String(person.id ?? "");
    if (!id) continue;
    if (this._canResidentWork && !this._canResidentWork(person, holding)) continue;
    if (reservedOccupation(holding, person)) continue;
    const cap = residentLaborCapacity(person, normalLaborQdPerTenday(holding));
    const usedNormal = (person.workAllocations ?? []).filter((row) => canReadWorkTarget(holding, row, { isGM }))
      .reduce((sum, allocation) => sum + Math.max(0, Math.floor(this._safeNumber(allocation?.normalQd ?? allocation?.qd, 0))), 0);
    const freeNormal = Math.max(0, cap.normalQd - usedNormal);
    if (freeNormal <= 0) continue;
    const admission = this._buildingWorkerAdmission?.(building, person) ?? { eligible: true, hard: false, overridden: false, text: "—" };
    const efficiency = this._workerEfficiencyForPerson?.(holding, building, person);
    const qualification = efficiency?.details?.length ? efficiency.details.join(", ") : "без бонуса";
    const admissionHint = admission.eligible
      ? "допуск"
      : (admission.overridden ? "GM-допуск" : (admission.hard ? `нет допуска: ${admission.text}` : `рек.: ${admission.text}`));
    optionsList.push({
      id,
      name: person.name || "Без имени",
      disabled: Boolean(admission.hard && !admission.eligible && !admission.overridden && !isGM),
      hint: `${this._workerType(person)} · ${freeNormal} QD · ${admissionHint} · ${qualification}`
    });
  }
  return optionsList;
},

_findHoldingForBuilding(building) {
  const data = SkyholdData.get();
  return data.holdings.find((holding) => (holding.buildings?.list ?? []).some((item) => item.id === building?.id)) ?? null;
}
};
