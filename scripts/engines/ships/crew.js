import { clearResidentLaborAllocations } from "../../data/resident-assignments.js";
import { residentShipAssignment } from "../../data/resident-presence.js";
import { canReadResident, hiddenBuildingIds, residentHasHiddenWork } from "../../data/access-guard.js";
import { COMMAND_ERROR } from "../../data/command-result.js";

function text(value = "") {
  return String(value ?? "").trim();
}

function whole(value, fallback = 0) {
  const parsed = Number(value);
  return Math.max(0, Math.floor(Number.isFinite(parsed) ? parsed : fallback));
}

function clone(value) {
  if (value === undefined) return undefined;
  return globalThis.structuredClone ? globalThis.structuredClone(value) : JSON.parse(JSON.stringify(value));
}

function crewResidentIds(ship = {}) {
  return (Array.isArray(ship?.crewResidentIds) ? ship.crewResidentIds : []).map(text).filter(Boolean);
}

function validateCrewResidents(holding = {}, ship = {}) {
  const shipId = text(ship?.id);
  if (!shipId) throw new TypeError("FBL Skyhold | Ship crew requires a stable ship id.");
  const residentIds = crewResidentIds(ship);
  if (new Set(residentIds).size !== residentIds.length) {
    throw new TypeError(`FBL Skyhold | Ship ${shipId} crewResidentIds contains duplicate resident ids.`);
  }
  const people = Array.isArray(holding?.people?.list) ? holding.people.list : [];
  const peopleById = new Map(people.map((person) => [text(person?.id), person]).filter(([id]) => id));
  const missing = residentIds.filter((id) => !peopleById.has(id));
  if (missing.length) {
    throw new TypeError(`FBL Skyhold | Ship ${shipId} references missing residents: ${missing.join(", ")}.`);
  }
  const conflicts = residentIds.filter((id) => {
    const assignment = residentShipAssignment(peopleById.get(id));
    return assignment?.away === true && text(assignment.shipId) !== shipId;
  });
  if (conflicts.length) {
    throw new TypeError(`FBL Skyhold | Residents already aboard another ship: ${conflicts.join(", ")}.`);
  }
  return { shipId, residentIds, peopleById };
}

function settlementPlanForResident(holding, residentId, person) {
  const buildings = [];
  const allocatedIds = new Set((Array.isArray(person?.workAllocations) ? person.workAllocations : [])
    .filter((row) => Number(row?.normalQd ?? row?.qd ?? 0) > 0 || Number(row?.overtimeQd ?? 0) > 0)
    .map((row) => text(row?.sourceId))
    .filter(Boolean));
  for (const building of holding?.buildings?.list ?? []) {
    const buildingId = text(building?.id);
    const admissionOverride = (building?.workerAdmissionOverrideIds ?? []).some((value) => text(value) === residentId);
    if (allocatedIds.has(buildingId) || admissionOverride) buildings.push({ buildingId, admissionOverride });
  }

  const construction = [];
  for (const crew of holding?.constructionCrews ?? []) {
    const crewId = text(crew?.id);
    const member = (crew?.memberIds ?? []).some((value) => text(value) === residentId);
    const distributed = (crew?.distributedIds ?? []).some((value) => text(value) === residentId);
    const leader = text(crew?.leaderId) === residentId;
    const distributedLeader = text(crew?.distributedLeaderId) === residentId;
    if (member || distributed || leader || distributedLeader) construction.push({ crewId, member, distributed, leader, distributedLeader });
  }

  const defense = holding?.gm?.defense ?? {};
  const squads = [];
  for (const squad of defense?.squads ?? []) {
    const squadId = text(squad?.id);
    const memberSlots = [];
    for (const [index, value] of (squad?.memberIds ?? []).entries()) {
      if (text(value) === residentId) memberSlots.push(index);
    }
    const sergeant = text(squad?.sergeantId) === residentId;
    if (memberSlots.length || sergeant) squads.push({ squadId, memberSlots, sergeant });
  }

  return {
    version: 2,
    workAssignment: text(person?.workAssignment),
    workAllocations: clone(Array.isArray(person?.workAllocations) ? person.workAllocations : []),
    locks: clone((holding.workforcePlan?.locks ?? []).filter((row) => text(row.personId) === residentId)),
    buildings,
    construction,
    legacyConstructionCrew: (holding?.constructionCrewIds ?? []).some((value) => text(value) === residentId),
    defense: {
      commander: text(defense?.commanderId) === residentId,
      squads
    }
  };
}

export function embarkingCrewResidents(holding, ship) {
  const ids = new Set(crewResidentIds(ship));
  return (holding.people?.list ?? []).filter((person) => ids.has(text(person.id)) && residentShipAssignment(person)?.away !== true);
}

export function shipLaborWithdrawalResidents(holding, ship, operation) {
  if (!ship) return [];
  if (operation.type === "return-to-ship") {
    const ids = new Set(crewResidentIds(ship));
    const targetId = text(operation.residentId);
    return ids.has(targetId)
      ? (holding.people?.list ?? []).filter((person) => text(person.id) === targetId)
      : [];
  }
  const departingHome = ship.location?.kind === "home" && ["depart-world", "depart-bundle", "relocate-world"].includes(operation.type);
  return departingHome || (operation.type === "gm-move" && operation.destinationKind === "market")
    ? embarkingCrewResidents(holding, ship) : [];
}

export const CREW_LABOR_CONFIRMATION_REQUIRED = "crew-labor-confirmation-required";

export function assertCrewLaborWithdrawal(holding, people, user, confirmed = false) {
  const hidden = hiddenBuildingIds(holding, user?.isGM === true);
  let hasLocks = false;
  for (const person of people) {
    const plan = settlementPlanForResident(holding, text(person.id), person);
    hasLocks ||= plan.locks.length > 0;
    if (user?.isGM) continue;
    const home = text(person.home);
    const buildingWork = home || plan.workAssignment || plan.workAllocations.length || plan.locks.length;
    const hiddenHome = home && hidden.size && (holding.buildings?.list ?? []).some((building) => hidden.has(String(building.id))
      && (home === text(building.id) || home === text(building.name)));
    const construction = plan.legacyConstructionCrew || plan.construction.length;
    const defense = plan.defense.commander || plan.defense.squads.length;
    if ((!canReadResident(person, user) && (buildingWork || construction || defense))
      || hiddenHome
      || residentHasHiddenWork(holding, person, hidden)
      || plan.workAllocations.some((row) => row.visibility === "gm")
      || plan.locks.some((lock) => lock.visibility === "gm" || hidden.has(text(lock.sourceId)))
      || ((buildingWork || construction) && holding.gm?.playersCanEditBuildings !== true)
      || (defense && holding.gm?.playersCanEditDefense !== true)) {
      throw Object.assign(new Error("Нельзя освободить назначения экипажа. Попросите ГМ проверить их."), { code: COMMAND_ERROR.FORBIDDEN });
    }
  }
  if (hasLocks && confirmed !== true) {
    throw Object.assign(new Error("Снять закрепления и освободить назначения экипажа?"), { code: CREW_LABOR_CONFIRMATION_REQUIRED });
  }
}

function clearResidentSettlementAssignments(holding, residentId, person) {
  let cleared = 0;
  if (Array.isArray(holding.workforcePlan?.locks)) {
    holding.workforcePlan.locks = holding.workforcePlan.locks.filter((row) => text(row.personId) !== residentId);
  }

  for (const crew of holding?.constructionCrews ?? []) {
    for (const field of ["memberIds", "distributedIds"]) {
      if (!Array.isArray(crew?.[field])) continue;
      const before = crew[field].length;
      crew[field] = crew[field].filter((value) => text(value) !== residentId);
      cleared += before - crew[field].length;
    }
    for (const field of ["leaderId", "distributedLeaderId"]) {
      if (text(crew?.[field]) !== residentId) continue;
      crew[field] = "";
      cleared += 1;
    }
  }
  if (Array.isArray(holding?.constructionCrewIds)) {
    const before = holding.constructionCrewIds.length;
    holding.constructionCrewIds = holding.constructionCrewIds.filter((value) => text(value) !== residentId);
    cleared += before - holding.constructionCrewIds.length;
  }

  const defense = holding?.gm?.defense;
  if (defense && typeof defense === "object") {
    if (text(defense.commanderId) === residentId) {
      defense.commanderId = "";
      cleared += 1;
    }
    for (const squad of defense.squads ?? []) {
      if (text(squad?.sergeantId) === residentId) {
        squad.sergeantId = "";
        cleared += 1;
      }
      if (Array.isArray(squad?.memberIds)) {
        squad.memberIds = squad.memberIds.map((value) => {
          if (text(value) !== residentId) return value;
          cleared += 1;
          return "";
        });
      }
    }
  }

  if (text(person?.workAssignment)) cleared += 1;
  if (Array.isArray(person?.workAllocations) && person.workAllocations.length) cleared += person.workAllocations.length;
  person.workAssignment = "";
  clearResidentLaborAllocations(holding, person, { preserveAdmissionOverrides: true });
  if (text(person.home)) cleared += 1;
  person.home = "";
  return cleared;
}

export function returnCrewResidentToShip(holding = {}, ship = {}, residentId = "") {
  if (!holding || typeof holding !== "object") throw new TypeError("FBL Skyhold | Return to ship requires a holding draft.");
  if (!ship || typeof ship !== "object") throw new TypeError("FBL Skyhold | Return to ship requires a ship draft.");
  const shipId = text(ship.id);
  const normalizedResidentId = text(residentId);
  if (!shipId) throw new TypeError("FBL Skyhold | Ship crew requires a stable ship id.");
  if (!normalizedResidentId || !crewResidentIds(ship).includes(normalizedResidentId)) {
    throw new TypeError("FBL Skyhold | Return to ship requires a current crew resident.");
  }
  const person = (holding.people?.list ?? []).find((row) => text(row?.id) === normalizedResidentId);
  if (!person) throw new TypeError("FBL Skyhold | Return to ship requires an existing resident.");
  const clearedAssignments = clearResidentSettlementAssignments(holding, normalizedResidentId, person);
  person.shipAssignment = { ...(person.shipAssignment ?? {}), shipId, away: false };
  delete person.shipAssignment.shoreDuty;
  return { ok: true, residentId: normalizedResidentId, shipId, shoreDuty: false, clearedAssignments };
}

export function markCrewResidentAway(holding, person, shipId, clockQd) {
  const residentId = text(person.id);
  const previousSettlementPlan = settlementPlanForResident(holding, residentId, person);
  const cleared = clearResidentSettlementAssignments(holding, residentId, person);
  person.shipAssignment = { shipId, away: true, sinceQd: whole(clockQd), previousSettlementPlan };
  return cleared;
}

export function embarkShipCrew(holding = {}, ship = {}, clockQd = 0) {
  if (!holding || typeof holding !== "object") throw new TypeError("FBL Skyhold | Embark requires a holding draft.");
  if (!ship || typeof ship !== "object") throw new TypeError("FBL Skyhold | Embark requires a ship draft.");
  const { shipId, residentIds, peopleById } = validateCrewResidents(holding, ship);
  const issues = [];
  let changed = 0;
  let clearedAssignments = 0;
  for (const residentId of residentIds) {
    const person = peopleById.get(residentId);
    const existing = residentShipAssignment(person);
    if (existing?.away === true && text(existing.shipId) === shipId) continue;
    if (person?.dead) issues.push({ code: "dead", residentId, message: `${text(person?.name) || residentId}: погибший житель числится в экипаже.` });
    else if (whole(person?.injuredDays) > 0) issues.push({ code: "injured", residentId, message: `${text(person?.name) || residentId}: житель ранен.` });
    clearedAssignments += markCrewResidentAway(holding, person, shipId, clockQd);
    changed += 1;
  }
  return { ok: true, changed, shipId, clockQd: whole(clockQd), residentIds, clearedAssignments, issues };
}

export function disembarkShipCrew(holding = {}, ship = {}, clockQd = 0) {
  if (!holding || typeof holding !== "object") throw new TypeError("FBL Skyhold | Disembark requires a holding draft.");
  if (!ship || typeof ship !== "object") throw new TypeError("FBL Skyhold | Disembark requires a ship draft.");
  const shipId = text(ship.id);
  if (!shipId) throw new TypeError("FBL Skyhold | Ship crew requires a stable ship id.");
  const residentIds = [...new Set(crewResidentIds(ship))];
  const peopleById = new Map((holding.people?.list ?? []).map((person) => [text(person.id), person]));
  let changed = 0;
  const issues = [];
  for (const residentId of residentIds) {
    const person = peopleById.get(residentId);
    if (!person) {
      issues.push({ code: "missing", residentId, message: `Житель ${residentId} удалён из поселения; оставшаяся команда возвращена.` });
      continue;
    }
    const existing = residentShipAssignment(person);
    if (!existing || text(existing.shipId) !== shipId || existing.away !== true) {
      issues.push({ code: "not-aboard", residentId, message: `${text(person?.name) || residentId}: житель не числился на борту.` });
      continue;
    }
    person.shipAssignment = {
      ...existing,
      shipId,
      away: false,
      returnedQd: whole(clockQd)
    };
    delete person.shipAssignment.shoreDuty;
    changed += 1;
  }
  return { ok: true, changed, shipId, clockQd: whole(clockQd), residentIds, clearedAssignments: 0, issues };
}
