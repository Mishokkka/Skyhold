import { allocationFunctionId, allocationSourceId } from "./labor-primitives.js";

export function buildingProductionOperations(building) {
  return building?.production?.version === 2 && Array.isArray(building.production.operations)
    ? building.production.operations : [];
}

export const productionOperationFunctionId = (operation) => `${operation.kind}:${operation.id}`;
const legacyProductionLineFunctionId = (line, index) => `production:${String(line?.id ?? "").trim() || `line-${index + 1}`}`;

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
