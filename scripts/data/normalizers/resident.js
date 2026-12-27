import { AGE_THRESHOLDS, ageGroupFromAge, detectRaceKeyFromText, normalizeBelief, normalizeResidentAttribute, normalizeStoredAge, representativeAgeForGroup } from "../../generators/resident-rules.js";
import { isPlainObject, makeId, toBoolean, toNumber } from "../utils.js";
import { normalizePersonWorkAllocations } from "../work-allocations.js";
import { normalizeWorkerTypeSet } from "./building.js";
import { clearPersonFromAssignments } from "../resident-assignments.js";

/**
 * Remove deletion-related workforce locks and assignments from a caller-owned holding draft.
 * The resident row is normally already removed; any retained matching row also loses its home.
 * @param {object} holding Mutable holding; persistence and political/ship cleanup belong to the caller.
 * @param {string} personId Deleted resident identity; an empty identity is a no-op.
 * @returns {void}
 */
export function clearPersonReferences(holding, personId) {
  const id = String(personId ?? "");
  if (!id) return;
  if (Array.isArray(holding?.workforcePlan?.locks)) {
    holding.workforcePlan.locks = holding.workforcePlan.locks.filter((row) => String(row?.personId ?? "") !== id);
  }
  clearPersonFromAssignments(holding, id);
  for (const person of holding?.people?.list ?? []) if (String(person?.id ?? "") === id) person.home = "";
}

export function clearBuildingReferences(holding, building) {
  const id = String(building?.id ?? "");
  const name = String(building?.name ?? "");
  if (!id && !name) return;
  for (const person of holding?.people?.list ?? []) {
    const assigned = String(person?.workAssignment ?? "");
    if (assigned === id || (name && assigned === name)) {
      person.workAssignment = "";
      person.role = "Свободен";
    }
    const home = String(person?.home ?? "");
    if (home === id || (name && home === name)) person.home = "";
  }
  for (const kind of ["locks", "productionGoals"]) {
    if (Array.isArray(holding?.workforcePlan?.[kind])) {
      holding.workforcePlan[kind] = holding.workforcePlan[kind].filter((row) => String(row?.sourceId ?? "") !== id);
    }
  }
  for (const candidate of holding?.buildings?.list ?? []) {
    if (!Array.isArray(candidate.requiredBuildingIds)) continue;
    candidate.requiredBuildingIds = candidate.requiredBuildingIds.filter((value) => {
      const text = String(value ?? "");
      return text !== id && (!name || text !== name);
    });
  }
}

export function normalizeConstructionCrew(crew, index = 0) {
  const normalized = isPlainObject(crew) ? crew : {};
  normalized.id = String(normalized.id || makeId("crew"));
  normalized.name = String(normalized.name || (index ? `Стройбригада ${index + 1}` : "Стройбригада"));
  normalized.leaderId = String(normalized.leaderId ?? "");
  normalized.suitableWorkerTypes = normalizeWorkerTypeSet(normalized.suitableWorkerTypes ?? "").line;
  if (!Array.isArray(normalized.memberIds)) normalized.memberIds = Array.isArray(normalized.ids) ? normalized.ids : [];
  normalized.memberIds = [...new Set(normalized.memberIds.map((id) => String(id ?? "")).filter(Boolean))];
  // A leader is a separate paid position and contributes no worker dice.
  if (normalized.leaderId) normalized.memberIds = normalized.memberIds.filter((id) => id !== normalized.leaderId);
  normalized.distributed = toBoolean(normalized.distributed, false);
  normalized.wageDailyCopper = Math.max(0, Math.floor(toNumber(normalized.wageDailyCopper, 0)));
  normalized.lastConstructionPeriod = Math.max(0, Math.floor(toNumber(normalized.lastConstructionPeriod, 0)));
  normalized.lastConstructionOperationId = String(normalized.lastConstructionOperationId ?? "");
  if (!Array.isArray(normalized.distributedIds)) normalized.distributedIds = [];
  normalized.distributedIds = normalized.distributedIds.map((id) => String(id ?? "")).filter(Boolean);
  normalized.distributedLeaderId = String(normalized.distributedLeaderId ?? "");
  return normalized;
}

export function normalizePerson(person) {
  person.id = String(person.id || makeId("person"));
  person.name = String(person.name ?? "");
  person.role = String(person.role ?? person.workplace ?? person.work ?? "");
  person.workAssignment = String(person.workAssignment ?? "");
  person.sex = String(person.sex ?? "");
  person.race = String(person.race ?? "");
  person.subrace = String(person.subrace ?? "");
  let raceId = "";
  if (Object.hasOwn(person, "raceId")) {
    const rawRaceId = String(person.raceId ?? "").trim();
    const validRaceId = rawRaceId && Object.hasOwn(AGE_THRESHOLDS, rawRaceId) ? rawRaceId : "";
    const detected = detectRaceKeyFromText(person.race, person.subrace);
    raceId = detected || validRaceId;
    person.raceId = raceId;
  }
  person.ageGroup = String(person.ageGroup ?? "Вз");
  person.age = person.age === undefined || person.age === null || person.age === ""
    ? representativeAgeForGroup(person.ageGroup, person.race, person.subrace, raceId)
    : normalizeStoredAge(person.age, person.race, person.subrace, raceId);
  person.ageGroup = ageGroupFromAge(person.age, person.race, person.subrace, raceId);
  person.culture = String(person.culture ?? "");
  person.belief = normalizeBelief(person.belief ?? "");
  person.background = String(person.background ?? "");
  person.appearance = String(person.appearance ?? "");
  person.traitsText = String(person.traitsText ?? (Array.isArray(person.traits) ? person.traits.join(", ") : ""))
    .split(/[,;\n]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .join(", ");
  person.home = String(person.home ?? "");
  delete person.salary;
  delete person.salaryModifier;
  delete person.staffAppointment;
  person.militarySalaryModifier = Math.trunc(toNumber(person.militarySalaryModifier, 0));
  const wage = toNumber(person.wageDailyOverrideCopper, null);
  person.wageDailyOverrideCopper = Number.isSafeInteger(wage) && wage > 0 ? wage : null;
  person.volunteerLabor = toBoolean(person.volunteerLabor, false);
  person.volunteerReason = String(person.volunteerReason ?? "");
  normalizePersonWorkAllocations(person);
  delete person.maintenancePointsPerTenday;
  if (!isPlainObject(person.attributes)) person.attributes = {};
  for (const key of ["strength", "agility", "wits", "empathy"]) {
    person.attributes[key] = normalizeResidentAttribute(person.attributes[key], 3);
  }
  const oldMorale = toNumber(person.moraleDelta, null);
  if (person.moraleBase === undefined) person.moraleBase = -1;
  person.moraleBase = toNumber(person.moraleBase, -1);
  person.moraleWork = toNumber(person.moraleWork, 0);
  person.moraleHome = toNumber(person.moraleHome, 0);
  person.moraleManual = person.moraleManual === undefined ? (oldMorale === null ? 0 : oldMorale - person.moraleBase - person.moraleWork - person.moraleHome) : toNumber(person.moraleManual, 0);
  person.moraleDelta = person.moraleBase + person.moraleWork + person.moraleHome + person.moraleManual;
  const status = String(person.status ?? "").trim();
  person.dead = toBoolean(person.dead ?? person.isDead ?? /погиб|мертв|мёртв|dead|deceased/i.test(status), false);
  person.deathDate = String(person.deathDate ?? "");
  person.deathNote = String(person.deathNote ?? "");
  person.injuredDays = Math.max(0, Math.floor(toNumber(person.injuredDays, 0)));
  if (!Array.isArray(person.educationMilestones)) person.educationMilestones = [];
  person.educationMilestones = person.educationMilestones.map((value) => String(value ?? "").trim()).filter(Boolean);
  person.actorUuid = String(person.actorUuid ?? "");
  person.status = person.dead && !status ? "Погиб" : (person.injuredDays > 0 && !/ранен/i.test(status) ? `Ранен (${person.injuredDays} дн.)` : status);
  person.notes = String(person.notes ?? "").trim();
}
