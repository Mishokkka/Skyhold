import { constructionCrewEligibility } from "../../engines/economy/construction-stages.js";
import { financeObligationBlockers } from "../../engines/economy/finance-obligations.js";
import { financePeriodIdentity } from "../../engines/economy/finance-period.js";
import { constructionMoraleModifier } from "../../engines/settlement/morale-scale.js";
// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { canReadConstructionCrew, canReadWorkTarget } from "../../data/access-guard.js";
import { constructionContributionDetail, normalizeConstructionDiceRules } from "../../engines/workers/construction-dice.js";
import { hasSergeantTraining } from "../../data/military-resident-rules.js";
import { splitList } from "../../core/helpers.js";
import { buildingOperationalState } from "../../core/building-state.js";
import { residentLaborUnavailableReason } from "../../data/labor-model.js";
import { makeId } from "../../data/utils.js";
import { clearResidentAllBuildingLabor, mutateResidentBuildingLabor } from "../../data/labor-mutations.js";
import { clearPersonFromAssignments } from "../../data/resident-assignments.js";
import { normalLaborQdPerTenday, residentLaborCapacity } from "../../data/labor-budget.js";
import { buildingAcceptsWorkers, buildingLaborCapacityQd, buildingReservedQd } from "../../data/labor-model.js";
import { buildingWorkerIds, buildWorkAllocationTargets } from "../../data/work-allocations.js";
import {
  constructionLeaderCoordinationBonus,
  constructionLeaderQualification
} from "../../engines/workers/construction-leadership.js";

export const AssignmentDomain = {
_assignedWorkerSet(holding, exceptBuildingId = null) {
  const set = new Set();
  for (const building of holding?.buildings?.list ?? []) {
    if (exceptBuildingId && building.id === exceptBuildingId) continue;
    for (const id of buildingWorkerIds(holding, building?.id)) set.add(String(id));
  }
  if (!exceptBuildingId) {
    for (const person of holding?.people?.list ?? []) {
      if (!(person?.workAllocations ?? []).some((row) => Math.max(0, Number(row?.normalQd ?? row?.qd ?? 0) || 0) + Math.max(0, Number(row?.overtimeQd ?? 0) || 0) > 0)) continue;
      if (person?.id) set.add(String(person.id));
    }
  }
  for (const crew of this._constructionCrews(holding)) {
    if (crew?.leaderId) set.add(String(crew.leaderId));
    for (const id of crew?.memberIds ?? []) if (id) set.add(String(id));
  }
  const defense = holding?.gm?.defense ?? {};
  if (defense.commanderId) set.add(String(defense.commanderId));
  for (const squad of defense.squads ?? []) {
    if (squad?.sergeantId) set.add(String(squad.sergeantId));
    for (const id of (squad?.memberIds ?? []).slice(0, 4)) if (id) set.add(String(id));
  }
  return set;
},

_findPerson(holding, personId) {
  return (holding?.people?.list ?? []).find((person) => String(person.id) === String(personId));
},

_clearPersonFromAssignments(holding, personId, options = {}) {
  return clearPersonFromAssignments(holding, personId, options);
},

_setPersonFree(holding, personId, options = {}) {
  const person = this._findPerson(holding, personId);
  if (!person) return;
  person.workAssignment = "";
  clearResidentAllBuildingLabor(holding, person, options);
  person.role = this._isChildResident?.(person) ? "Ребенок" : "Свободен";
},

_applyDefenseSalaries(holding) {
  if (!holding?.gm?.defense || !Array.isArray(holding.gm.defense.squads)) return 0;
  const defense = holding.gm.defense;
  const peopleList = holding?.people?.list ?? [];
  const people = new Map(peopleList.map((person) => [String(person.id), person]));
  const currentIds = new Set();
  for (const squad of defense.squads) {
    if (squad?.sergeantId) currentIds.add(String(squad.sergeantId));
    for (const id of (Array.isArray(squad?.memberIds) ? squad.memberIds.slice(0, 4) : [])) if (id) currentIds.add(String(id));
  }
  const commanderId = String(defense.commanderId ?? "");
  for (const person of peopleList) {
    const role = String(person?.role ?? "");
    const id = String(person?.id ?? "");
    if (String(person?.workAssignment ?? "") === "soldier" && /^(Сержант|Солдат):/.test(role) && !currentIds.has(id)) this._setPersonFree?.(holding, id);
    if (String(person?.workAssignment ?? "") === "defenseCommander" && id !== commanderId) this._setPersonFree?.(holding, id);
  }
  let assigned = 0;
  for (const [index, squad] of defense.squads.entries()) {
    const squadName = squad?.name || `${index + 1}-й отряд`;
    const typeDefs = this._squadTypeDefs?.() ?? {};
    const type = String(squad?.type ?? "line") === "militia" ? "line" : String(squad?.type ?? "line");
    const typeLabel = typeDefs[type]?.label ?? "Отряд";
    const ids = [String(squad?.sergeantId ?? ""), ...(Array.isArray(squad?.memberIds) ? squad.memberIds.slice(0, 4).map((id) => String(id ?? "")) : [])].filter(Boolean);
    const uniqueIds = [...new Set(ids)];
    for (const id of uniqueIds) {
      const person = people.get(id);
      if (!person) continue;
      const isSergeant = String(squad?.sergeantId ?? "") === id && hasSergeantTraining(person);
      person.workAssignment = "soldier";
      clearResidentAllBuildingLabor(holding, person);
      person.role = `${isSergeant ? "Сержант" : "Солдат"}: ${squadName} (${typeLabel})`;
      assigned += 1;
    }
  }
  if (commanderId) {
    const commander = people.get(commanderId);
    if (commander && !commander.dead) {
      const soldierCount = peopleList.filter((row) => {
        const id = String(row?.id ?? "");
        if (!id || id === commanderId) return false;
        const role = String(row?.role ?? "");
        return currentIds.has(id) || String(row?.workAssignment ?? "") === "soldier" || /солдат|сержант|страж|охран|guard|soldier/i.test(role);
      }).length;
      commander.workAssignment = "defenseCommander";
      clearResidentAllBuildingLabor(holding, commander);
      commander.role = `Командир обороны: ${soldierCount} солд.`;
      assigned += 1;
    }
  }
  return assigned;
},

_assignPersonToBuilding(holding, personId, buildingId, options = {}) {
  const person = this._findPerson(holding, personId);
  const building = (holding?.buildings?.list ?? []).find((item) => String(item.id) === String(buildingId));
  if (!person || !building || !buildingOperationalState(building).operational || !buildingAcceptsWorkers(building)) {
    return false;
  }
  const admission = this._buildingWorkerAdmission?.(building, person) ?? { eligible: true, hard: false, overridden: false };
  if (admission.hard && !admission.eligible && !admission.overridden && !options.allowAdmissionOverride) return false;

  const targets = buildWorkAllocationTargets(holding).filter((row) => row.sourceId === String(building.id)
    && row.available
    && (options.isGM !== false || row.visibility !== "gm"));
  if (!options.functionId && targets.length > 1 && options.allowFirstTarget !== true) {
    if (options.out) options.out.reason = "Выберите рабочую функцию здания в общем плане работ.";
    return false;
  }
  const target = options.functionId
    ? targets.find((row) => row.functionId === String(options.functionId))
    : targets[0];
  if (!target) return false;

  const replace = options.replace === true;
  const cap = residentLaborCapacity(person, normalLaborQdPerTenday(holding));
  const currentAllocations = Array.isArray(person.workAllocations) ? person.workAllocations : [];
  const usedNormal = replace ? 0 : currentAllocations.reduce((sum, row) => sum + Math.max(0, Math.floor(Number(row?.normalQd ?? row?.qd ?? 0) || 0)), 0);
  const remainingNormal = Math.max(0, cap.normalQd - usedNormal);
  if (remainingNormal <= 0) return false;

  const capacityQd = buildingLaborCapacityQd(building);
  const buildingUsedQd = capacityQd === null
    ? 0
    : buildingReservedQd(holding, building.id, { excludePersonId: replace ? personId : "" });
  const remainingBuilding = capacityQd === null ? remainingNormal : Math.max(0, capacityQd - buildingUsedQd);
  const requested = options.qd !== undefined ? Math.max(0, Math.floor(Number(options.qd) || 0)) : remainingNormal;
  const qd = Math.min(requested, remainingNormal, remainingBuilding);
  if (qd <= 0) return false;

  const check = mutateResidentBuildingLabor(holding, { personId, buildingId, functionId: target.functionId,
    action: replace ? "set" : "add", normalQd: qd, replaceOccupation: replace, replaceAllocations: replace,
    isGM: options.isGM, preserveAdmissionOverrides: options.preserveAdmissionOverrides,
    allowAdmissionOverride: options.isGM !== false && options.preserveAdmissionOverrides !== true
      && Boolean(admission.overridden || options.allowAdmissionOverride) });
  if (!check.ok && options.out) options.out.reason = check.message;
  return check.ok;
},

_assignPersonToCrew(holding, personId, crewId = null, options = {}) {
  const person = this._findPerson(holding, personId);
  if (!person || residentLaborUnavailableReason(holding, person) || (this._canResidentWork && !this._canResidentWork(person, holding))) return false;
  if (!Array.isArray(holding.constructionCrews)) holding.constructionCrews = [];
  if (!holding.constructionCrews.length) holding.constructionCrews.push({ id: makeId("crew"), name: "Стройбригада", memberIds: [], leaderId: "", suitableWorkerTypes: "Строитель, Силач, Умелец" });
  const crew = crewId ? holding.constructionCrews.find((item) => String(item.id) === String(crewId)) : holding.constructionCrews[0];
  if (!crew) return false;
  this._clearPersonFromAssignments(holding, personId, options);
  if (!Array.isArray(crew.memberIds)) crew.memberIds = [];
  if (!crew.memberIds.some((id) => String(id) === String(personId))) crew.memberIds.push(String(personId));
  person.workAssignment = `construction:${crew.id}`;
  person.role = crew.name || "Стройбригада";
  return true;
},

_setCrewSlot(holding, crewId, slot, personId, options = {}) {
  const crew = (holding?.constructionCrews ?? []).find((item) => String(item.id) === String(crewId));
  if (!crew) return false;
  if (!Array.isArray(crew.memberIds)) crew.memberIds = [];
  while (crew.memberIds.length <= slot) crew.memberIds.push("");
  const oldId = String(crew.memberIds[slot] ?? "");
  if (personId) {
    const person = this._findPerson(holding, personId);
    if (!person || residentLaborUnavailableReason(holding, person) || (this._canResidentWork && !this._canResidentWork(person, holding))) return false;
  }
  if (oldId && oldId !== String(personId)) this._setPersonFree(holding, oldId, options);
  crew.memberIds[slot] = "";
  if (!personId) {
    while (crew.memberIds.length && !crew.memberIds[crew.memberIds.length - 1]) crew.memberIds.pop();
    return true;
  }
  const person = this._findPerson(holding, personId);
  this._clearPersonFromAssignments(holding, personId, options);
  crew.memberIds[slot] = String(personId);
  if (person) {
    person.workAssignment = `construction:${crew.id}`;
    person.role = crew.name || "Стройбригада";
  }
  while (crew.memberIds.length && !crew.memberIds[crew.memberIds.length - 1]) crew.memberIds.pop();
  return true;
},

_setCrewLeader(holding, crewId, personId, options = {}) {
  const crew = (holding?.constructionCrews ?? []).find((item) => String(item.id) === String(crewId));
  if (!crew) return false;
  const nextId = String(personId ?? "");
  const oldId = String(crew.leaderId ?? "");
  if (!nextId) {
    crew.leaderId = "";
    if (oldId) this._setPersonFree(holding, oldId, options);
    return true;
  }
  const person = this._findPerson(holding, nextId);
  if (!person || !(this._canResidentWork?.(person, holding) ?? true) || !constructionLeaderQualification(person).eligible) return false;
  if (oldId && oldId !== nextId) this._setPersonFree(holding, oldId, options);
  this._clearPersonFromAssignments(holding, nextId, options);
  if (!Array.isArray(crew.memberIds)) crew.memberIds = [];
  crew.memberIds = crew.memberIds.filter((id) => String(id) !== nextId);
  crew.leaderId = nextId;
  person.workAssignment = `construction-leader:${crew.id}`;
  person.role = `Руководитель: ${crew.name || "Стройбригада"}`;
  return true;
},

_constructionLeaderQualification(person = {}) {
  return constructionLeaderQualification(person);
},

_constructionCrews(holding) {
  const source = Array.isArray(holding?.constructionCrews) ? holding.constructionCrews : [];
  if (source.length) return source.map((crew, index) => ({
    id: String(crew.id ?? `crew-${index}`),
    name: String(crew.name ?? (index ? `Стройбригада ${index + 1}` : "Стройбригада")),
    memberIds: Array.isArray(crew.memberIds) ? crew.memberIds.map((id) => String(id ?? "")).filter(Boolean) : [],
    leaderId: String(crew.leaderId ?? ""),
    suitableWorkerTypes: String(crew.suitableWorkerTypes ?? ""),
    distributed: Boolean(crew.distributed),
    distributedIds: Array.isArray(crew.distributedIds) ? crew.distributedIds.map((id) => String(id ?? "")).filter(Boolean) : [],
    lastConstructionPeriod: Math.max(0, Math.floor(this._safeNumber(crew.lastConstructionPeriod, 0))),
    lastConstructionOperationId: String(crew.lastConstructionOperationId ?? ""),
    visibility: crew.visibility === "gm" ? "gm" : "public",
    isDefault: index === 0
  }));
  const ids = Array.isArray(holding?.constructionCrewIds) ? holding.constructionCrewIds.map((id) => String(id ?? "")).filter(Boolean) : [];
  return [{ id: "legacy", name: "Стройбригада", memberIds: ids, leaderId: "", suitableWorkerTypes: "Строитель, Силач, Умелец", distributed: false, distributedIds: [], visibility: "public", isDefault: true }];
},

_constructionCrew(holding, crewId = null, { user = globalThis.game?.user } = {}) {
  const crews = this._constructionCrews(holding).filter((crew) => canReadConstructionCrew(holding, crew, user));
  const target = crewId ? (crews.find((crew) => String(crew.id) === String(crewId)) ?? null) : (crews[0] ?? null);
  return {
    ...this._prepareConstructionCrew(holding, target),
    busyLines: this._constructionCrewBusyLines(holding, crews, { user })
  };
},

_constructionCrewBusyLines(holding, crewsArg = null, { user = globalThis.game?.user } = {}) {
  const crews = (Array.isArray(crewsArg) ? crewsArg : this._constructionCrews(holding))
    .filter((crew) => canReadConstructionCrew(holding, crew, user));
  const buildings = (Array.isArray(holding?.buildings?.list) ? holding.buildings.list : [])
    .filter((building) => canReadWorkTarget(holding, { sourceId: building?.id, visibility: building?.visibility }, user));
  return crews.map((crew) => {
    const crewId = String(crew?.id ?? "");
    const projects = buildings.filter((building) => {
      if (!crewId || String(building?.constructionCrewId ?? "") !== crewId) return false;
      const state = buildingOperationalState(building);
      return state.lifecycle === "planned" || state.lifecycle === "building" || state.repairActive;
    });
    const projectLabels = projects.map((building) => {
      const name = String(building?.name ?? "").trim() || "Проект";
      const statusLabel = this._buildingStatus?.(building)?.label ?? String(building?.constructionStatus ?? "").trim();
      return statusLabel ? `${name} (${statusLabel})` : name;
    });
    const name = String(crew?.name ?? "").trim() || "Стройбригада";
    const label = projectLabels.length ? projectLabels.join(", ") : "свободна";
    return {
      id: crewId,
      name,
      label,
      title: `${name}: ${label}`,
      busy: projectLabels.length > 0
    };
  });
},

_prepareConstructionCrew(holding, crew) {
  const { periodKey: currentPeriodKey, periodIndex: currentPeriodIndex } = financePeriodIdentity(holding);
  const { workers } = financeObligationBlockers({ finance: holding.finance, currentPeriodKey, currentPeriodIndex });
  const people = (holding?.people?.list ?? [])
    .filter((person) => !residentLaborUnavailableReason(holding, person))
    .filter((person) => person.volunteerLabor === true || !workers[String(person.id)]?.blocked)
    .filter((person) => !this._canResidentWork || this._canResidentWork(person, holding));
  const peopleById = new Map(people.map((person) => [String(person?.id ?? ""), person]));
  const leaderId = String(crew?.leaderId ?? "");
  const ids = new Set((crew?.memberIds ?? []).map((id) => String(id || "")).filter((id) => id && id !== leaderId));
  const assignmentKey = crew?.id ? `construction:${crew.id}` : "construction";
  for (const person of people) {
    const assignment = String(person?.workAssignment ?? "");
    if ((assignment === assignmentKey || (crew?.isDefault && assignment === "construction")) && String(person.id) !== leaderId) ids.add(String(person.id));
  }
  const members = Array.from(ids).map((id) => peopleById.get(id)).filter(Boolean);
  const suitable = splitList(crew?.suitableWorkerTypes).map((item) => item.toLowerCase());
  const rules = normalizeConstructionDiceRules(holding?.gm?.constructionDiceRules);
  const prepared = members.map((person) => {
    const detail = this._constructionContributionDetail(person, suitable, rules);
    return {
      ...person,
      contribution: detail.dice,
      contributionReasons: detail.reasons.join("; "),
      type: this._workerType(person),
      attributes: this._attributeSummary(person)
    };
  });
  const leaderSource = peopleById.get(leaderId) ?? null;
  const leaderQualification = constructionLeaderQualification(leaderSource);
  const leaderContribution = leaderSource && leaderQualification.eligible
    ? this._constructionContributionDetail(leaderSource, suitable, rules)
    : { dice: 0, reasons: [] };
  const leaderPerson = leaderSource ? {
    ...leaderSource,
    type: this._workerType(leaderSource),
    attributeSummary: this._attributeSummary(leaderSource),
    qualification: leaderQualification,
    contribution: leaderContribution.dice,
    contributionReasons: leaderContribution.reasons.join("; ")
  } : null;
  const leaderBonus = leaderPerson && leaderQualification.eligible
    ? constructionLeaderCoordinationBonus(leaderPerson, prepared.length) * rules.coordination
    : 0;
  const gmCrewMod = this._gmEfficiencyModifiers?.(holding)?.constructionCrew ?? this._safeNumber(holding?.gm?.efficiencyModifiers?.constructionCrew, 0);
  const rawDice = prepared.reduce((sum, person) => sum + person.contribution, 0) + leaderContribution.dice + leaderBonus + gmCrewMod;
  const moraleMod = this._constructionMoraleModifier(holding, rawDice);
  const dice = Math.max(0, moraleMod.overrideDice !== undefined ? moraleMod.overrideDice : rawDice + moraleMod.value);
  const preparedCrew = {
    ...crew,
    members: prepared,
    leader: leaderPerson,
    leaderReady: Boolean(leaderPerson && leaderQualification.eligible),
    leaderReason: leaderQualification.reason,
    count: prepared.length,
    rawDice,
    leaderBonus,
    gmCrewMod,
    moraleMod: moraleMod.value,
    moraleReason: moraleMod.reason,
    dice,
    suitableLine: splitList(crew?.suitableWorkerTypes).join(", ") || "—",
    names: [leaderPerson ? `${leaderPerson.name} (руководитель)` : "руководитель не назначен", ...prepared.map((person) => `${person.name} (${person.contribution})`)].join(", ")
  };
  const gate = crew ? constructionCrewEligibility({ holding, crewId: crew.id, crew: preparedCrew })
    : { ok: false, code: "missing-crew", message: "Стройбригада не найдена." };
  const canRoll = Boolean(crew && gate.ok && preparedCrew.leaderReady && prepared.length >= 2 && dice > 0);
  let rollBlockedReason = "";
  if (!canRoll) {
    if (!crew) rollBlockedReason = gate.message;
    else if (prepared.length < 2) rollBlockedReason = "Для строительства нужны минимум 2 живых доступных рабочих и отдельный руководитель.";
    else if (!leaderId) rollBlockedReason = "Для строительства назначь отдельного подходящего руководителя бригады.";
    else if (!preparedCrew.leaderReady) rollBlockedReason = (!gate.ok && gate.message) || "Руководитель бригады сейчас недоступен для работы.";
    else if (dice <= 0) rollBlockedReason = "Пул костей бригады равен 0 — бросок недоступен.";
    else rollBlockedReason = gate.message || "Для броска нужны доступный руководитель и положительный пул костей.";
  }
  return { ...preparedCrew, canRoll, rollBlockedReason };
},

_constructionContributionDetail(person, suitableTypes = [], rules = {}) {
  return constructionContributionDetail({
    type: this._workerType(person),
    traits: this._traitBadges(person?.traitsText ?? person?.traits).map((trait) => trait.name.toLowerCase()),
    suitableTypes,
    rules,
    matchesType: (type, criterion) => this._workerTypeMatchesCriterion(type, criterion)
  });
},

_constructionMoraleModifier(holding, rawDice = 0) {
  return constructionMoraleModifier(holding.gm?.moraleSnapshot?.rawMorale ?? 0, rawDice);
}
};
