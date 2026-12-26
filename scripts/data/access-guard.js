import { allocationFunctionId, allocationSourceId } from "./labor-primitives.js";
import { clone } from "./utils.js";

export function buildingProductionOperations(building) {
  return building?.production?.version === 2 && Array.isArray(building.production.operations)
    ? building.production.operations : [];
}

export const productionOperationFunctionId = (operation) => `${operation.kind}:${operation.id}`;
const legacyProductionLineFunctionId = (line, index) => `production:${String(line?.id ?? "").trim() || `line-${index + 1}`}`;

export function sanitizeArrivalGroupForPlayer(group) {
  if (!group || group.status !== "open") return null;
  const { gmSecret: _gmSecret, rollMeta: _rollMeta, ...publicGroup } = clone(group);
  return publicGroup;
}

export function canReadHolding(holding, user = globalThis.game?.user) {
  if (!holding) return false;
  if (user?.isGM) return true;
  return holding.visibility !== "gm";
}

export function canReadWorkTarget(holding, row, user) {
  if (!row || !canReadHolding(holding, user ?? {})) return false;
  if (user?.isGM) return true;
  if (row.visibility === "gm") return false;
  const building = (holding.buildings?.list ?? []).find((entry) => String(entry.id) === allocationSourceId(row));
  if (building?.visibility === "gm") return false;
  const functionId = allocationFunctionId(row);
  if (Array.isArray(building?.productionLines) && building.productionLines.some((line, index) => (
    line?.visibility === "gm" && legacyProductionLineFunctionId(line, index) === functionId
  ))) return false;
  return !buildingProductionOperations(building).some((operation) => operation?.visibility === "gm"
    && productionOperationFunctionId(operation) === functionId);
}

const HIDDEN_SERVICE_FUNCTIONS = Symbol("hiddenServiceFunctions");

export function hasHiddenServiceFunction(building, functionId = "") {
  const hidden = building?.[HIDDEN_SERVICE_FUNCTIONS];
  if (!hidden?.size) return false;
  return functionId ? hidden.has(functionId) : true;
}

export function readableWorkBuilding(holding, building, user) {
  if (user?.isGM || !Array.isArray(building?.production?.operations)) return building;
  const operations = [];
  const hiddenFunctions = new Set();
  for (const op of building.production.operations) {
    if (canReadWorkTarget(holding, { sourceId: building.id, functionId: productionOperationFunctionId(op), visibility: op.visibility }, user)) {
      operations.push(op);
    } else if (op?.kind === "service") {
      for (const fn of op.fulfillsFunctions ?? []) hiddenFunctions.add(fn);
    }
  }
  const functions = hiddenFunctions.size && building.functions
    ? { ...building.functions, ...Object.fromEntries([...hiddenFunctions].map((fn) => [fn, false])) }
    : building.functions;
  const projected = { ...building, ...(functions ? { functions } : {}), production: { ...building.production, operations } };
  if (hiddenFunctions.size) projected[HIDDEN_SERVICE_FUNCTIONS] = hiddenFunctions;
  return projected;
}

export function readableWorkHolding(holding, user = globalThis.game?.user) {
  if (!holding || typeof holding !== "object" || user?.isGM) return holding;
  const buildings = (holding.buildings?.list ?? []).filter((row) => row.visibility !== "gm")
    .map((row) => readableWorkBuilding(holding, row, user));
  const people = (holding.people?.list ?? []).filter((person) => canReadResident(person, user)).map((person) => {
    if (!Array.isArray(person.workAllocations)) return person;
    const workAllocations = person.workAllocations.filter((row) => canReadWorkTarget(holding, row, user));
    return workAllocations.length === person.workAllocations.length ? person : { ...person, workAllocations };
  });
  const visiblePersonIds = new Set(people.map((person) => String(person?.id ?? "")));
  const arrivals = Array.isArray(holding.people?.arrivals)
    ? holding.people.arrivals.map((group) => sanitizeArrivalGroupForPlayer(group)).filter(Boolean)
    : [];
  const plan = holding.workforcePlan;
  const visible = (row) => canReadWorkTarget(holding, row, user);
  const visibleLock = (row) => visible(row) && (!row?.personId || visiblePersonIds.has(String(row.personId)));
  return { ...holding, buildings: { ...holding.buildings, list: buildings }, people: { ...holding.people, list: people, arrivals, arrivalArchive: [] },
    ...(plan ? { workforcePlan: { ...plan, productionGoals: (plan.productionGoals ?? []).filter(visible),
      locks: (plan.locks ?? []).filter(visibleLock) } } : {}) };
}

export function readableHeaderHolding(holding, user = globalThis.game?.user) {
  if (!holding || !user || user.isGM) return holding;
  return { ...readableWorkHolding(holding, user), gm: { ...holding.gm, modifiers: {} } };
}

export function readableHoldings(data, user = globalThis.game?.user) {
  const holdings = Array.isArray(data?.holdings) ? data.holdings : [];
  return holdings.filter((holding) => canReadHolding(holding, user));
}

const GM_EMPTY_HIDDEN = Symbol("gmEmptyHiddenBuildings");

export function hiddenBuildingIds(holding, isGM = Boolean(globalThis.game?.user?.isGM)) {
  const ids = new Set(isGM ? [] : (holding?.buildings?.list ?? [])
    .filter((building) => building.visibility === "gm")
    .map((building) => String(building.id)));
  if (isGM) ids[GM_EMPTY_HIDDEN] = true;
  return ids;
}

export const hiddenStorageRoomIds = hiddenBuildingIds;

export function canReadStorageRow(holding, row, user = globalThis.game?.user, hiddenRooms = null) {
  if (user?.isGM === true) return true;
  if (!row || row.visibility === "gm" || row.gmOnly === true) return false;
  const roomId = String(row.roomId ?? row.storageRoomId ?? "outdoors").trim() || "outdoors";
  return roomId === "outdoors" || !(hiddenRooms ?? hiddenStorageRoomIds(holding, false)).has(roomId);
}

export function canReadResident(person, user = globalThis.game?.user) {
  return Boolean(person && (user?.isGM || person.visibility !== "gm"));
}

export function canReadConstructionCrew(holding, crew, user = globalThis.game?.user) {
  if (!crew || !canReadHolding(holding, user ?? {})) return false;
  if (user?.isGM) return true;
  if (crew.visibility === "gm") return false;
  const ids = new Set([...(crew.memberIds ?? []), ...(crew.leaderId ? [crew.leaderId] : [])]
    .map((id) => String(id ?? ""))
    .filter(Boolean));
  if (!ids.size) return true;
  const people = holding?.people?.list ?? [];
  return people
    .filter((person) => ids.has(String(person?.id ?? "")))
    .every((person) => canReadResident(person, user));
}

export function residentHasHiddenWork(holding, person, hidden = hiddenBuildingIds(holding)) {
  if (!person || hidden?.[GM_EMPTY_HIDDEN]) return false;
  if (hidden.size && [person.workAssignment, ...(person.workAllocations ?? []).map((row) => row?.sourceId)]
    .some((id) => hidden.has(String(id ?? "")))) return true;
  if ((person.workAllocations ?? []).some((row) => !canReadWorkTarget(holding, row, { isGM: false }))) return true;
  return Boolean(hidden.size && person.workAssignment) && (holding?.buildings?.list ?? []).some((building) => hidden.has(String(building.id))
    && person.workAssignment === building.name);
}

export function findHoldingIndex(data, holdingId, { fallback = false } = {}) {
  const holdings = Array.isArray(data?.holdings) ? data.holdings : [];
  const id = String(holdingId ?? "");
  const exact = id ? holdings.findIndex((holding) => String(holding?.id ?? "") === id) : -1;
  if (exact >= 0) return exact;
  return fallback && holdings.length ? 0 : -1;
}

export function findReadableHoldingEntry(data, holdingId, { fallback = false, user = globalThis.game?.user } = {}) {
  const holdings = Array.isArray(data?.holdings) ? data.holdings : [];
  const id = String(holdingId ?? "");
  const exactIndex = id ? holdings.findIndex((holding) => String(holding?.id ?? "") === id) : -1;
  if (exactIndex >= 0 && canReadHolding(holdings[exactIndex], user)) return { data, holding: holdings[exactIndex], index: exactIndex };

  if (!fallback) return { data, holding: null, index: -1 };
  const fallbackIndex = holdings.findIndex((holding) => canReadHolding(holding, user));
  return {
    data,
    holding: fallbackIndex >= 0 ? holdings[fallbackIndex] : null,
    index: fallbackIndex
  };
}

export function warnNoHoldingAccess() {
  globalThis.ui?.notifications?.warn?.("Нет доступа к этому владению.");
}
