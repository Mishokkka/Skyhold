import { politicsRuntimeEffects } from "../politics/runtime-effects.js";
import { carrierProvidersForRoute } from "./providers.js";

export const MARKET_TRANSPORT_TARIFFS = Object.freeze({
  caravan: Object.freeze({ label: "Наземный караван", dispatchCopper: 6, distanceCopper: 2, loadDistanceCopper: 1, operatingCopperPerQd: 0, qdPerDistance: 4 }),
  rail: Object.freeze({ label: "Железная дорога", dispatchCopper: 12, distanceCopper: 3, loadDistanceCopper: 0.15, operatingCopperPerQd: 0, qdPerDistance: 1 }),
  // The marginal mass rate follows bulk sea freight. The time-based component
  // pays the airship premium that a small dedicated vessel cannot recover from
  // a large liner's ton-mile rate: crew, upkeep, lift system and capital wear.
  airship: Object.freeze({ label: "Наёмный воздушный корабль", dispatchCopper: 20, distanceCopper: 5, loadDistanceCopper: 0.02, operatingCopperPerQd: 20, qdPerDistance: 1.5 })
});

const TRANSPORT = MARKET_TRANSPORT_TARIFFS;
const KM_PER_ROUTE_UNIT = 40;
const MARKET_SEASON_IDS = new Set(["spring", "summer", "autumn", "winter"]);

export const MARKET_DEFAULT_TRANSPORT_CAPACITY_LOAD = Object.freeze({
  caravan: 400,
  rail: 8000,
  airship: 4000
});

function finite(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalized(value = "") {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[‐‑‒–—−]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("ru");
}

function normalizedSeasonId(value = "") {
  const season = normalized(value);
  if (MARKET_SEASON_IDS.has(season)) return season;
  if (/весн/.test(season)) return "spring";
  if (/лет|summer/.test(season)) return "summer";
  if (/осен|autumn|fall/.test(season)) return "autumn";
  if (/зим|winter/.test(season)) return "winter";
  return "";
}

export function edgeSeasonalModifier(edge = {}, seasonId = "") {
  const id = normalizedSeasonId(seasonId);
  const row = id ? edge?.seasonalModifiers?.[id] : null;
  if (!row?.enabled) return { active: false, seasonId: id, costFactor: 1, timeFactor: 1, riskFactor: 1 };
  return {
    active: true,
    seasonId: id,
    costFactor: Math.max(0.25, Math.min(4, finite(row.costFactor, 1))),
    timeFactor: Math.max(0.25, Math.min(4, finite(row.timeFactor, 1))),
    riskFactor: Math.max(0.25, Math.min(4, finite(row.riskFactor, 1)))
  };
}

function findRegion(regionId = "", regions = [], resolver = null) {
  if (typeof resolver === "function") return resolver(regionId, regions);
  const current = normalized(regionId);
  if (!current) return null;
  return (regions ?? []).find((region) => [region?.value, region?.label, ...(region?.aliases ?? [])].some((candidate) => normalized(candidate) === current)) ?? null;
}

export function findHoldingRegion(holding = {}, regions = [], resolver = null) {
  return findRegion(holding?.overview?.region, regions, resolver);
}

export function buildMarketRouteGraph(regions = []) {
  const byId = new Map();
  const graph = new Map();
  const seen = new Set();
  const ensure = (id) => {
    if (!graph.has(id)) graph.set(id, []);
    return graph.get(id);
  };
  for (const region of regions ?? []) {
    const from = String(region?.value ?? "").trim();
    if (!from) continue;
    byId.set(from, region);
    ensure(from);
    for (const link of region?.marketLinks ?? []) {
      const to = String(link?.regionId ?? "").trim();
      if (!to || to === from) continue;
      const routeId = String(link?.routeId ?? "").trim().slice(0, 128);
      const key = `${[from, to].sort().join("::")}\u0000${routeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const distanceKm = Math.max(1, finite(link?.distanceKm, KM_PER_ROUTE_UNIT));
      const edge = {
        to,
        routeId,
        ursCost: Math.min(99, Math.max(1, Math.floor(finite(link?.ursCost ?? link?.accessCost, 1)))),
        distanceKm,
        distance: distanceKm / KM_PER_ROUTE_UNIT,
        modes: Array.isArray(link?.modes) ? link.modes : [],
        seasonalModifiers: link?.seasonalModifiers && typeof link.seasonalModifiers === "object" ? link.seasonalModifiers : {}
      };
      ensure(from).push(edge);
      ensure(to).push({ ...edge, to: from });
    }
  }
  return { byId, graph };
}

function routeGraph(regions = []) {
  return buildMarketRouteGraph(regions).graph;
}

export function requiresAirshipBetweenRegions(fromRegion = null, toRegion = null) {
  return Boolean(
    fromRegion?.marketLandmassId
    && toRegion?.marketLandmassId
    && fromRegion.marketLandmassId !== toRegion.marketLandmassId
  );
}

export function edgeAllowedTransportModes(edge, fromRegion, toRegion, { allowedModes = null, fromStop = true, toStop = true } = {}) {
  const mustFly = requiresAirshipBetweenRegions(fromRegion, toRegion);
  return (edge.modes?.length ? edge.modes : Object.keys(TRANSPORT)).filter((mode) => TRANSPORT[mode]
    && (!allowedModes || allowedModes.has(mode)) && (!mustFly || mode === "airship")
    && (!fromStop || !fromRegion?.marketTransportModes || fromRegion.marketTransportModes.includes(mode))
    && (!toStop || !toRegion?.marketTransportModes || toRegion.marketTransportModes.includes(mode)));
}

/**
 * Lightweight physical reachability check shared by Politics and V2 rules:
 * returns true as soon as any open external region is reachable within URS budget,
 * honoring transport modes, cross-landmass airship requirements, floating last-mile,
 * and country/condition trade locks without loading V1 or full V2 carrier engines.
 */
export function hasReachableExternalMarketRoute({
  holding = {}, regions = [], accessLevel = null, countries = [], organizations = [], regionFactors = null, isGM = false,
  requireHomeMarketEnabled = false
} = {}) {
  const home = findHoldingRegion(holding, regions);
  const homeId = String(home?.value ?? "").trim();
  if (!homeId) return false;
  const maxAccess = Number.isFinite(accessLevel)
    ? Math.max(0, Math.floor(accessLevel))
    : holdingMarketAccessLevel(holding).level;
  if (maxAccess <= 0) return false;

  const { byId, graph } = buildMarketRouteGraph(regions);
  if (!byId.has(homeId)) return false;
  const countryRows = new Map((countries ?? []).map((row) => [String(row?.id ?? ""), row]));
  const factorsCache = new Map();
  const factors = (id) => {
    if (!factorsCache.has(id)) factorsCache.set(id, regionFactors?.(byId.get(id)) ?? {});
    return factorsCache.get(id);
  };
  const regionHidden = (id) => !isGM && countryRows.get(String(byId.get(id)?.countryId ?? id))?.visibility === "gm";
  const countryDisabled = (id) => countryRows.get(String(byId.get(id)?.countryId ?? id))?.active === false;
  if (regionHidden(homeId) || countryDisabled(homeId)) return false;
  if ((requireHomeMarketEnabled || home.marketEnabled !== false) && factors(homeId).enabled === false) return false;

  const floating = ["sky-island", "ship"].includes(String(holding?.type ?? ""));
  const localAirshipAvailable = Boolean(home.marketTransportModes?.includes("airship"));
  const carrierKeys = new Map();
  const hasVisited = (state, id) => {
    for (let cursor = state; cursor; cursor = cursor.prev) if (cursor.node === id) return true;
    return false;
  };
  const stateKey = ({ node, mode, carrierKey, hasAirship }) => `${node}|${mode}|${carrierKey}|${hasAirship ? 1 : 0}`;
  const start = { node: homeId, mode: "", carrierKey: "", hasAirship: false, access: 0, hops: 0, prev: null };
  const bestAccess = new Map([[stateKey(start), 0]]);
  const queue = [start];

  while (queue.length) {
    let bestIndex = 0;
    for (let i = 1; i < queue.length; i += 1) {
      if (queue[i].access < queue[bestIndex].access) bestIndex = i;
    }
    const current = queue.splice(bestIndex, 1)[0];
    if (current.access > (bestAccess.get(stateKey(current)) ?? Infinity)) continue;
    const fromRegion = byId.get(current.node);
    const countryId = String(fromRegion?.countryId ?? current.node);
    const closedTransit = current.hops > 0 && factors(current.node).enabled === false;
    for (const edge of graph.get(current.node) ?? []) {
      const nextAccess = current.access + edge.ursCost;
      if (nextAccess > maxAccess) continue;
      if (hasVisited(current, edge.to) || regionHidden(edge.to)) continue;
      const toRegion = byId.get(edge.to);
      if (!toRegion) continue;
      const modes = edgeAllowedTransportModes(edge, fromRegion, toRegion, { fromStop: true, toStop: true });
      for (const mode of modes) {
        if (current.mode && current.mode !== mode) {
          if (fromRegion?.marketTransportModes && (!fromRegion.marketTransportModes.includes(current.mode) || !fromRegion.marketTransportModes.includes(mode))) continue;
        }
        if (floating && current.hops === 0 && mode !== "airship" && !localAirshipAvailable) continue;
        const key = `${countryId}:${mode}`;
        if (!carrierKeys.has(key)) {
          carrierKeys.set(key, carrierProvidersForRoute({ organizations, countryId, transportMode: mode, routeModes: [mode], isGM })
            .map((carrier) => carrier.id === "independent-carriers" ? `${carrier.id}:${countryId}` : carrier.id));
        }
        const nextHasAirship = current.hasAirship || mode === "airship";
        for (const carrierKey of carrierKeys.get(key)) {
          if (closedTransit && (current.mode !== mode || current.carrierKey !== carrierKey)) continue;
          if (factors(edge.to).enabled !== false && !countryDisabled(edge.to)
            && (!requiresAirshipBetweenRegions(home, toRegion) || nextHasAirship)) return true;
          const next = { node: edge.to, mode, carrierKey, hasAirship: nextHasAirship, access: nextAccess, hops: current.hops + 1, prev: current };
          const nextKey = stateKey(next);
          if (nextAccess >= (bestAccess.get(nextKey) ?? Infinity)) continue;
          bestAccess.set(nextKey, nextAccess);
          queue.push(next);
        }
      }
    }
  }
  return false;
}

export function marketRegionAccessCostMap({ holding = {}, regions = [], dependencies = {} } = {}) {
  const destination = findHoldingRegion(holding, regions, dependencies.regionResolver);
  const costs = new Map();
  const start = String(destination?.value ?? "").trim();
  if (!start) return costs;
  const graph = routeGraph(regions);
  const visited = new Set();
  costs.set(start, 0);
  while (true) {
    let current = "";
    let currentCost = Infinity;
    for (const [regionId, cost] of costs) {
      if (!visited.has(regionId) && cost < currentCost) {
        current = regionId;
        currentCost = cost;
      }
    }
    if (!current) break;
    visited.add(current);
    for (const edge of graph.get(current) ?? []) {
      const nextCost = currentCost + edge.ursCost;
      if (nextCost >= (costs.get(edge.to) ?? Infinity)) continue;
      costs.set(edge.to, nextCost);
    }
  }
  return costs;
}

export function shortestMarketRouteDistanceKm(fromId = "", toId = "", regions = [], { mode = "" } = {}) {
  return shortestMarketRoute(fromId, toId, regions, { mode })?.distanceKm ?? null;
}

export function shortestMarketRoute(fromId = "", toId = "", regions = [], { mode = "", allowedModes = [], metric = "distance", maxAccess = Infinity } = {}) {
  const from = String(fromId ?? "").trim();
  const to = String(toId ?? "").trim();
  if (!from || !to || maxAccess < 0) return null;
  const byId = new Map(regions.map((region) => [String(region.value), region]));
  const permittedModes = allowedModes.length ? new Set(allowedModes) : null;
  if (from === to) {
    const modes = edgeAllowedTransportModes({}, byId.get(from), byId.get(to), { allowedModes: permittedModes });
    if (!modes.length || (mode && !modes.includes(mode))) return null;
    return { distance: 0.5, distanceKm: KM_PER_ROUTE_UNIT / 2, hops: 0, accessCost: 0, path: [from], edges: [], ...(mode ? { directMode: mode } : {}) };
  }
  const graph = routeGraph(regions);
  const routes = new Map([[from, [{ score: 0, distance: 0, distanceKm: 0, hops: 0, accessCost: 0, path: [from], edges: [] }]]]);
  const visited = new Set();
  // A shorter prefix can consume more access than a longer one. Retain both
  // until the access-constrained destination is reached.
  const dominates = (a, b) => (!Number.isFinite(maxAccess) || a.accessCost <= b.accessCost)
    && (a.score < b.score || (a.score === b.score && a.distanceKm <= b.distanceKm));
  while (true) {
    let current = "";
    let currentRoute = null;
    for (const [id, alternatives] of routes) for (const route of alternatives) {
      if (visited.has(route)) continue;
      if (!currentRoute || route.score < currentRoute.score || (route.score === currentRoute.score && route.distanceKm < currentRoute.distanceKm)) {
        current = id;
        currentRoute = route;
      }
    }
    if (!current) break;
    if (current === to) return mode ? { ...currentRoute, directMode: mode } : currentRoute;
    visited.add(currentRoute);
    for (const edge of graph.get(current) ?? []) {
      // A single-mode journey need not stop at transit points (e.g. a flight over a non-port).
      const modes = edgeAllowedTransportModes(edge, byId.get(current), byId.get(edge.to), {
        allowedModes: permittedModes, fromStop: !mode || current === from, toStop: !mode || edge.to === to
      });
      if (!modes.length || (mode && !modes.includes(mode))) continue;
      const distanceKm = currentRoute.distanceKm + edge.distanceKm;
      const distance = distanceKm / KM_PER_ROUTE_UNIT;
      const hops = currentRoute.hops + 1;
      const accessCost = currentRoute.accessCost + edge.ursCost;
      if (accessCost > maxAccess) continue;
      const score = metric === "hops" ? hops : (metric === "access" ? accessCost : distanceKm);
      const candidate = {
        score,
        distance,
        distanceKm,
        hops,
        accessCost,
        path: [...currentRoute.path, edge.to],
        edges: [...currentRoute.edges, { from: current, ...edge, ...(mode ? { selectedMode: mode } : {}) }]
      };
      const previous = routes.get(edge.to) ?? [];
      if (previous.some(route => dominates(route, candidate))) continue;
      routes.set(edge.to, [...previous.filter(route => !dominates(candidate, route)), candidate]);
    }
  }
  return null;
}

export function holdingMarketAccessLevel(holding = {}, { politicsMarketAccess = null } = {}) {
  const manual = holding?.gm?.modifiers?.marketConnectionsLevel;
  const legacy = holding?.special?.market?.accessLevelOverride;
  const politics = politicsMarketAccess ?? politicsRuntimeEffects(holding)?.marketAccess ?? 0;
  const level = Math.max(0, Math.floor(finite(manual, finite(legacy, 1)) + politics));
  return { level, source: politics ? "GM · УРС + Политика" : "GM · УРС" };
}

function positiveFactor(value, fallback = 1) {
  if (value === null || value === undefined || value === "") return fallback;
  return Math.max(0, finite(value, fallback));
}

export function combineRouteEndpointFactor(originValue = 1, destinationValue = 1, { min = 0.01 } = {}) {
  return Math.max(
    Math.max(min, positiveFactor(originValue, 1)),
    Math.max(min, positiveFactor(destinationValue, 1))
  );
}

export function marketDirectionalFactors(factors = {}) {
  const priceFactor = Math.max(0.01, positiveFactor(factors.price, 1));
  const importFactor = Math.max(0, positiveFactor(factors.import, 1));
  const conditionDemandFactor = Math.max(0, positiveFactor(factors.demand, 1));
  const availabilityFactor = Math.max(0, positiveFactor(factors.availability, 1));
  const exportFactor = Math.max(0, positiveFactor(factors.export, 1));
  return {
    priceFactor,
    buyPriceFactor: priceFactor * importFactor,
    demandFactor: importFactor * conditionDemandFactor,
    stockFactor: availabilityFactor * exportFactor,
    deliveryFactor: Math.max(0.01, positiveFactor(factors.delivery, 1)),
    timeFactor: Math.max(0.01, positiveFactor(factors.time, 1)),
    riskFactor: Math.max(0.01, positiveFactor(factors.risk, 1)),
    taxRate: Math.max(0, Math.min(1, finite(factors.taxRate, 0))),
    exportTaxRate: Math.max(0, Math.min(1, finite(factors.exportTaxRate, 0)))
  };
}
