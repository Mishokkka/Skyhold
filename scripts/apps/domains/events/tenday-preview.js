import { normalLaborQdPerTenday } from "../../../data/labor-budget.js";

export { advanceTendayClock, dueTendaySchedule, normalizeTendayQd, TENDAY_QD } from "../../../engines/tenday/clock.js";

export function applyPreparedTenday(current, prepared, sourceHash, { hash, clone } = {}) {
  if (typeof hash !== "function" || typeof clone !== "function") throw new TypeError("Tenday apply requires hash and clone dependencies.");
  if (!current || !prepared || hash(current) !== String(sourceHash ?? "")) return { ok: false, stale: true };
  for (const key of Object.keys(current)) delete current[key];
  Object.assign(current, clone(prepared));
  return { ok: true, stale: false };
}

export function preparedTendayReplay(current, operationId = "") {
  const id = String(operationId ?? "").trim();
  if (!id) return null;
  return (current?.log ?? []).find((row) => (
    String(row?.operationId ?? row?.id ?? "") === id
      && String(row?.type ?? "") === "tenday"
  )) ?? null;
}

export function tendayDependencySnapshot(data = {}, holdingId = "") {
  const id = String(holdingId ?? "");
  const holding = (data?.holdings ?? []).find((row) => String(row?.id ?? "") === id) ?? null;
  if (!holding) return null;
  return {
    holding,
    normalLaborQdPerTenday: normalLaborQdPerTenday(holding),
    ...(data?.meta?.sharedMarkets ? { sharedMarkets: data.meta.sharedMarkets } : {}),
    ...(data?.meta?.transportV2 ? { transportV2: data.meta.transportV2 } : {}),
    catalog: {
      resources: data?.catalog?.resources ?? [],
      marketEconomy: data?.catalog?.marketEconomy ?? {},
      eventRegions: data?.catalog?.eventRegions ?? [],
      races: data?.catalog?.races ?? []
    }
  };
}
