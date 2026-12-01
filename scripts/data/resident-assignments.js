import { isResidentAway } from "./resident-presence.js";
import { createDefaultPoliticsState, POLITICS_STATE_VERSION } from "./politics-state.js";
import { allocationSourceId, allocationTotalQd } from "./labor-primitives.js";
import { syncResidentLaborRole } from "./labor-role.js";

export function clearResidentLaborAllocations(holding, person, { buildingId = "", isChild, preserveAdmissionOverrides = false } = {}) {
  if (!person) return;
  const id = String(buildingId ?? "").trim();
  const rows = Array.isArray(person.workAllocations) ? person.workAllocations : [];
  person.workAllocations = id ? rows.filter((row) => allocationSourceId(row) !== id) : [];
  if (!preserveAdmissionOverrides) {
    const staffed = new Set(person.workAllocations.filter((row) => allocationTotalQd(row) > 0).map(allocationSourceId));
    for (const building of holding?.buildings?.list ?? []) {
      const source = String(building.id).trim();
      if ((!id || source === id) && !staffed.has(source) && Array.isArray(building.workerAdmissionOverrideIds)) {
        building.workerAdmissionOverrideIds = building.workerAdmissionOverrideIds.filter((value) => String(value) !== String(person.id));
      }
    }
  }
  syncResidentLaborRole(person, { isChild: isChild ?? (person.ageGroup === "Ре") });
}

/** Explicit office vacancy, independent of ordinary changes of job. */
export function vacatePoliticsRepresentative(holding, residentId, reason) {
  const politics = holding?.politics;
  if (!politics || politics.version > POLITICS_STATE_VERSION
    || !residentId || String(politics.representative?.residentId) !== String(residentId)) return false;
  politics.representative = createDefaultPoliticsState().representative;
  politics.history = [...(politics.history ?? []), { type: "representative-vacant",
    residentId: String(residentId), periodIndex: Math.floor(Math.max(0, Number(holding?.gm?.calendaria?.lastQd) || 0) / 40) + 1,
    summary: `Должность представителя освобождена: ${reason}.` }].slice(-250);
  return true;
}

/**
 * Mutate a holding draft to release a resident's civilian, construction and defense assignments.
 * Slot positions and other residents survive; ship membership and political office are separate actions.
 * @param {object} holding Caller-owned draft; this helper never persists it.
 * @param {string} personId Resident identity to clear, whether or not the resident row still exists.
 * @returns {boolean} False for an unusable holding/ID, otherwise true even when no reference existed.
 */
export function clearPersonFromAssignments(holding, personId, { preserveAdmissionOverrides = false } = {}) {
  const id = String(personId ?? "");
  if (!id || !holding || typeof holding !== "object") return false;
  const person = (holding.people?.list ?? []).find((row) => String(row.id) === id);
  clearResidentLaborAllocations(holding, person, { preserveAdmissionOverrides });
  if (!preserveAdmissionOverrides && Array.isArray(holding.workforcePlan?.locks)) {
    holding.workforcePlan.locks = holding.workforcePlan.locks.filter((row) => String(row.personId) !== id);
  }
  if (Array.isArray(holding.constructionCrewIds)) holding.constructionCrewIds = holding.constructionCrewIds.filter((value) => String(value) !== id);

  if (!preserveAdmissionOverrides) {
    for (const building of holding?.buildings?.list ?? []) {
      if (Array.isArray(building.workerAdmissionOverrideIds)) building.workerAdmissionOverrideIds = building.workerAdmissionOverrideIds.filter((value) => String(value) !== id);
    }
  }
  for (const crew of holding?.constructionCrews ?? []) {
    if (!Array.isArray(crew.memberIds)) crew.memberIds = [];
    crew.memberIds = crew.memberIds.filter((value) => String(value) !== id);
    if (Array.isArray(crew.distributedIds)) crew.distributedIds = crew.distributedIds.filter((value) => String(value) !== id);
    if (String(crew.leaderId ?? "") === id) crew.leaderId = "";
    if (String(crew.distributedLeaderId ?? "") === id) crew.distributedLeaderId = "";
  }
  for (const squad of holding?.gm?.defense?.squads ?? []) {
    if (!squad || typeof squad !== "object") continue;
    if (!Array.isArray(squad.memberIds)) squad.memberIds = [];
    squad.memberIds = squad.memberIds.map((value) => String(value) === id ? "" : value);
    if (String(squad.sergeantId ?? "") === id) squad.sergeantId = "";
  }
  if (String(holding?.gm?.defense?.commanderId ?? "") === id) holding.gm.defense.commanderId = "";
  return true;
}

/** Explicit resident transfer only; ordinary job changes must retain ship membership. */
export function transferResidentBetweenHoldings(source, target, residentId) {
  const id = String(residentId ?? "");
  const person = source.people?.list?.find((row) => String(row.id) === id);
  if (!person || source === target) return { ok: false, message: "Житель или целевое владение не найдены." };
  if ((target.people?.list ?? []).some((row) => String(row.id) === id)) return { ok: false, message: "В целевом владении уже есть житель с этим ID." };
  if ((target.special?.ships?.list ?? []).some((ship) => (ship.crewResidentIds ?? []).includes(id)
    || ship.commanderResidentId === id || (ship.coCommanderResidentIds ?? []).includes(id))) {
    return { ok: false, message: "В целевом владении уже есть корабельная ссылка на этого жителя. ГМ должен проверить состав." };
  }
  const ships = (source.special?.ships?.list ?? []).filter((ship) => (ship.crewResidentIds ?? []).includes(id)
    || ship.commanderResidentId === id || (ship.coCommanderResidentIds ?? []).includes(id)
    || person.shipAssignment?.shipId === ship.id);
  if (isResidentAway(person) || ships.some((ship) => ship.activeVoyage || ship.orderBundle || ship.status !== "docked"
    || ship.navigationMode === "world" && ship.location?.kind !== "home")) {
    return { ok: false, message: "Перед переносом жителя верните его корабль и экипаж домой." };
  }
  clearPersonFromAssignments(source, id);
  if (Array.isArray(source.workforcePlan?.locks)) {
    source.workforcePlan.locks = source.workforcePlan.locks.filter((row) => String(row?.personId ?? "") !== id);
  }
  vacatePoliticsRepresentative(source, id, "житель перенесён в другое владение");
  for (const ship of ships) {
    ship.crewResidentIds = (ship.crewResidentIds ?? []).filter((value) => value !== id);
    ship.coCommanderResidentIds = (ship.coCommanderResidentIds ?? []).filter((value) => value !== id);
    if (ship.commanderResidentId === id) { ship.commanderResidentId = ""; ship.commanderName = ""; }
  }
  source.people.list = source.people.list.filter((row) => String(row.id) !== id);
  delete person.shipAssignment;
  person.workAssignment = "";
  person.workAllocations = [];
  person.role = "Свободен";
  person.home = "";
  target.people ??= { notes: "", list: [] };
  target.people.list ??= [];
  target.people.list.push(person);
  return { ok: true, personName: person.name || "Житель", targetName: target.name || "другое владение",
    shipIds: ships.filter((ship) => ship.navigationMode === "world").map((ship) => ship.id) };
}
