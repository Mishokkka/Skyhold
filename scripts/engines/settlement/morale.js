import {
  buildingConfirmedHarmActive,
  buildingConfirmedLeisureCapacity,
  buildingConfirmedServiceCapacity,
  buildingConfirmedSocialStatus
} from "../economy/building-service.js";
import { specialMoraleModifier } from "../../core/special-effects.js";
import { toNumber } from "../../data/utils.js";
import { politicsRuntimeEffects } from "../politics/runtime-effects.js";
import { effectiveMoraleCaps, moraleState } from "./morale-scale.js";

function signedRound(value) {
  return Math.sign(value) * Math.round(Math.abs(value)) || 0;
}

export function settlementMorale(holding, residents, buildings, gmMorale) {
  const { population, leisure, services, harm, caps } = buildings;
  const people = population ? 10 * residents.reduce((sum, row) => sum + row.total, 0) / population : 0;
  const food = population ? Math.max(-20, Math.min(9, toNumber(holding.gm?.moraleSnapshot?.ration?.modifier, 0))) : 0;
  const politics = population ? politicsRuntimeEffects(holding)?.morale ?? 0 : 0;
  const specialAndGm = population ? (holding.special?.list ?? []).reduce((sum, row) => sum + specialMoraleModifier(row), gmMorale) : 0;
  const sum = people + food + leisure + services + harm + politics + specialAndGm;
  const rawMorale = population ? Math.max(-30, Math.min(30, signedRound(sum))) : 0;
  return { rawMorale, state: moraleState(rawMorale, population), residents, buildings: buildings.sources,
    sources: { population, people, food, leisure, services, harm, politics, specialAndGm, caps } };
}

export function buildingMoraleSummary(holding, operationalBuildings, population, caps = effectiveMoraleCaps(holding.gm?.moraleCaps, politicsRuntimeEffects(holding)?.moraleCaps)) {
  if (!population) return { total: 0, population, sources: [], harm: 0, services: 0, leisure: 0, caps };
  const groups = new Map();
  const negative = [];
  const leisureGroups = new Map();
  for (const [index, building] of operationalBuildings.entries()) {
    const leisure = building?.service?.leisure;
    const hasLeisure = leisure && typeof leisure === "object" && String(leisure.kind ?? "").trim();
    const delta = toNumber(building?.moraleDelta, 0);
    if (delta < 0 && buildingConfirmedHarmActive(holding, building)) negative.push({ building, raw: delta, value: delta });
    const raw = hasLeisure ? toNumber(leisure.capacity, 0) : delta;
    if (raw <= 0) continue;
    if (hasLeisure) {
      const capacity = buildingConfirmedLeisureCapacity(holding, building);
      if (capacity <= 0) continue;
      const kind = String(leisure.kind).trim().toLocaleLowerCase("ru");
      if (!leisureGroups.has(kind)) leisureGroups.set(kind, []);
      leisureGroups.get(kind).push({ building, raw, capacity, index, kind });
      continue;
    }
    const status = buildingConfirmedSocialStatus(holding, building);
    if (!status.active) continue;
    const templateId = String(building?.templateId ?? "").trim().toLocaleLowerCase("ru");
    const key = templateId ? `template:${templateId}` : `instance:${String(building?.id ?? index)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ building, raw, factor: status.laborFactor ?? 1, index });
  }

  let services = 0;
  let leisure = 0;
  const harm = negative.reduce((sum, row) => sum + row.value, 0);
  const sources = negative.map((row) => ({
    id: String(row.building?.id ?? ""),
    name: row.building?.name || "Здание",
    raw: row.raw,
    value: row.value,
    repeated: false,
    coverage: 1,
    negative: true
  }));
  for (const rows of groups.values()) {
    rows.sort((left, right) => String(left.building?.id ?? left.index).localeCompare(String(right.building?.id ?? right.index)));
    const first = rows[0];
    const serviceRows = rows.filter((row) => row.building?.service && typeof row.building.service === "object");
    let coverage = 1;
    let capacity = 0;
    let coverageTarget = population;
    if (serviceRows.length) {
      const coverageKind = String(first.building?.service?.coverageKind ?? "population");
      capacity = serviceRows.reduce((sum, row) => sum + buildingConfirmedServiceCapacity(holding, row.building), 0);
      if (["buildings", "target-buildings"].includes(coverageKind)) {
        const validIds = new Set(operationalBuildings.flatMap((building) => [String(building?.id ?? ""), String(building?.templateId ?? "")]).filter(Boolean));
        const covered = new Set(serviceRows.flatMap((row) => row.building?.service?.coveredBuildingIds ?? []).map(String).filter((id) => validIds.has(id)));
        coverageTarget = Math.max(1, operationalBuildings.length);
        capacity = Math.min(capacity, covered.size);
      }
      coverage = coverageTarget > 0 ? Math.min(1, capacity / coverageTarget) : 1;
    }
    const value = first.raw * (serviceRows.length ? coverage : first.factor);
    services += value;
    sources.push({
      id: String(first.building?.id ?? ""),
      name: first.building?.name || "Здание",
      raw: first.raw,
      value,
      repeated: false,
      coverage,
      capacity,
      coverageTarget,
      negative: false
    });
    for (const row of rows.slice(1)) {
      const repeatAllowed = row.building?.repeatSettlementEffects === true;
      const repeatValue = repeatAllowed ? row.raw * (serviceRows.length ? coverage : row.factor) : 0;
      services += repeatValue;
      sources.push({
        id: String(row.building?.id ?? ""),
        name: row.building?.name || "Здание",
        raw: row.raw,
        value: repeatValue,
        repeated: true,
        repeatAllowed,
        coverage: repeatAllowed ? (serviceRows.length ? coverage : row.factor) : 0,
        ...(repeatAllowed && serviceRows.length ? { capacity, coverageTarget } : {}),
        negative: false
      });
    }
  }

  const diversityFactors = [1, 0.75, 0.5];
  for (const rows of leisureGroups.values()) {
    rows.sort((left, right) => right.capacity - left.capacity
      || String(left.building?.id ?? left.index).localeCompare(String(right.building?.id ?? right.index)));
    const maximum = Math.max(...rows.map(({ building }) => Math.max(0,
      toNumber(building.service.leisure.maxBonus ?? caps.leisureKindDefaultMax, caps.leisureKindDefaultMax))));
    let remaining = population;
    for (const [index, row] of rows.entries()) {
      const rank = index + 1;
      const diversityFactor = diversityFactors[index] ?? 0.25;
      const seats = Math.min(remaining, row.capacity * diversityFactor);
      remaining -= seats;
      const value = maximum * seats / population;
      leisure += value;
      sources.push({
        id: String(row.building?.id ?? ""),
        name: row.building?.name || "Здание",
        raw: row.raw,
        value,
        repeated: rank > 1,
        repeatAllowed: true,
        coverage: seats / population,
        capacity: row.capacity,
        coverageTarget: population,
        negative: false,
        leisure: true,
        leisureKind: row.kind,
        diversityFactor,
        rank
      });
    }
  }
  leisure = Math.min(caps.leisureCap, leisure);
  services = Math.min(caps.servicesCap, services);
  return { total: harm + services + leisure, population, sources, harm, services, leisure, caps };
}
