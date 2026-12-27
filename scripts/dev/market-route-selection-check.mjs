import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { normalizeEventRegionOptions } from "../data/random-events.js";
import { hasReachableExternalMarketRoute, shortestMarketRoute } from "../engines/market/logistics.js";
import { findCandidateHiredRoutes } from "../engines/transport/router.js";
import { prepareTransportContext, prepareTransportOptions } from "../apps/domains/transport-context.js";
import { bookTransportOrder } from "../engines/transport/runtime.js";
import { ensureTransportState } from "../data/transport/state.js";
import { worldShipTransportTerms } from "../engines/ships/world-market.js";
import { transportRiskBps } from "../engines/transport/economics.js";
import { carrierProvidersForRoute } from "../engines/market/providers.js";
import { prepareMarketAuthorityContext } from "../apps/market/authority-context.js";
import { worldMarketFixture } from "./world-ship-market-characterization-check.mjs";

function fixture(legs) {
  const { data, holding, ship } = worldMarketFixture();
  holding.type = "sky-island";
  holding.gm.modifiers.marketConnectionsLevel = legs.length;
  for (let index = 1; index < 36; index++) {
    const id = `review-sailor-${index}`;
    holding.people.list.push({ id, name: id, wageDailyOverrideCopper: 12 });
    ship.crewResidentIds.push(id);
  }
  holding.storage.resources = [{
    id: "review-sale",
    resourceId: "test-freight",
    name: "Ткани",
    forSale: true,
    qty: 20,
    batches: [{ id: "review-batch", qty: 20, ageQd: 0 }]
  }];
  const ids = ["home", ...legs.slice(1).map((_, index) => `relay-${index}`), "a"];
  data.catalog.eventRegions = normalizeEventRegionOptions(ids.map((value, index) => ({
    value,
    label: value,
    countryId: "public",
    marketLandmassId: "land",
    marketTransportModes: index === legs.length ? [...legs.at(-1)] : ["rail", "caravan", "airship"],
    marketLinks: index < legs.length ? [{ regionId: ids[index + 1], distanceKm: 75, modes: legs[index] }] : []
  })), { fallback: false });
  return { data, holding, ship, regions: data.catalog.eventRegions };
}

function ownShip() {
  const { data, holding, ship, regions } = fixture([["rail", "airship"], ["airship"]]);
  const selectedRoute = shortestMarketRoute("home", "a", regions, { mode: "airship" });
  assert.deepEqual(selectedRoute.edges.map((edge) => edge.selectedMode), ["airship", "airship"],
    "an explicit airship route must retain its mode on intermediate multimode links");
  const initial = prepareMarketAuthorityContext({ data, holding, marketId: "a", isGM: true });
  const request = { marketId: initial.market.id, ownShipId: ship.id, direction: "outbound", quantities: { "test-freight": 2 }, insurance: false };
  const discovered = prepareTransportContext({ data, holding, request, isGM: true });
  const service = discovered.services.find((row) => row.kind === "owned" && row.from === discovered.from && row.to === discovered.to);
  assert.ok(service, "the current planner finds the direct owned airship route through multimode links");
  request.serviceIds = [service.id];
  const view = prepareTransportContext({ data, holding, request, isGM: true });
  const terms = worldShipTransportTerms(data, holding, ship, "home", "a", { loadPoints: 8 });
  const expectedRisk = transportRiskBps(terms.riskExposureQd, 300);
  assert.equal(service.distanceKm, 150);
  assert.equal(service.seasonal.legs.length, 2);
  const state = ensureTransportState(data);
  const order = bookTransportOrder({
    state, holding, plan: view.plan, services: view.services,
    id: "review-own-ship", direction: "outbound", commercial: view.commercial, ship
  });
  assert.equal(order.stages.length, 1);
  assert.equal(order.stages[0].service.kind, "owned");
  assert.equal(order.stages[0].runs[0].riskBps, expectedRisk, "the saved current order keeps the airship path's physical risk");
  assert.equal(order.ownShipId, ship.id);
}

function multimodalAndLastMile() {
  const { data, holding, regions } = fixture([["rail", "airship"], ["caravan"]]);
  for (const type of ["sky-island", "ship"]) {
    const floating = { ...holding, type };
    assert.equal(hasReachableExternalMarketRoute({ holding: floating, regions, isGM: true }), true,
      "a rejected ground prefix must not hide a valid airship/caravan alternative");
    for (const isGM of [true, false]) {
      const initial = prepareMarketAuthorityContext({ data, holding: floating, marketId: "a", isGM });
      const offer = initial.quote.offers.find((row) => row.resourceId === "test-freight");
      const inbound = prepareTransportOptions({
        data, holding: floating, isGM,
        request: { marketId: "a", direction: "inbound", quantities: { [offer.id]: 2 } }
      });
      const outbound = prepareTransportOptions({
        data, holding: floating, isGM,
        request: { marketId: "a", direction: "outbound", quantities: { "test-freight": 2 } }
      });
      assert.equal(inbound.options.regular.ok, true, "GM/player inbound V2 planning accepts airship+caravan multimodal chain");
      assert.equal(outbound.options.regular.ok, true, "GM/player outbound V2 planning accepts airship+caravan multimodal chain");
      assert.deepEqual(outbound.options.regular.plan.stages.map((s) => s.service.mode), ["airship", "caravan"]);
    }
    const lowUrs = { ...floating, gm: { ...floating.gm, modifiers: { marketConnectionsLevel: 1 } } };
    const blocked = findCandidateHiredRoutes({
      holding: lowUrs, market: { regionId: "a", transportModes: ["caravan"] }, regions,
      organizations: [], countries: data.catalog.marketEconomy.countries, accessLimit: 1, isGM: true
    });
    assert.equal(blocked.routes.length, 0, "route substitution cannot bypass insufficient URS");
  }

  // Ground link at floating holding requires local airship capability for last mile.
  const groundAtHome = fixture([["caravan"], ["airship"], ["caravan"]]);
  const noLocalAir = structuredClone(groundAtHome.regions);
  noLocalAir[0].marketTransportModes = ["caravan"];
  assert.equal(hasReachableExternalMarketRoute({
    holding: groundAtHome.holding, regions: noLocalAir, isGM: true
  }), false, "floating holding without local airship port cannot reach a caravan-only entry");
  const blockedLastMile = findCandidateHiredRoutes({
    holding: groundAtHome.holding, market: { regionId: "a", transportModes: ["caravan"] },
    regions: noLocalAir, organizations: [], countries: groundAtHome.data.catalog.marketEconomy.countries,
    accessLimit: 5, isGM: true
  });
  assert.equal(blockedLastMile.routes.length, 0, "V2 rejects floating delivery when local airship last mile is unavailable");
}

function selectedModes() {
  for (const blockedId of ["home", "relay-0", "a"]) {
    const { data, holding, ship, regions } = fixture([["airship"], ["airship"]]);
    regions.find((row) => row.value === blockedId).marketTransportModes = ["caravan"];
    const transit = blockedId === "relay-0";
    assert.equal(Boolean(shortestMarketRoute("home", "a", regions, { mode: "airship" })), transit,
      "direct flight checks endpoint ports, preserving a flight over a non-port transit point");
    if (transit) regions[1].marketEnabled = false;
    for (const isGM of [true, false]) {
      let view;
      try {
        view = prepareTransportContext({
          data, holding, isGM, allowIncomplete: true,
          request: { marketId: "a", ownShipId: ship.id, direction: "outbound", quantities: { "test-freight": 2 }, insurance: false }
        });
      } catch (error) {
        if (transit) throw error;
        assert.match(error.message, /маршрут|цепоч|перевозк|порт|рынок/);
      }
      assert.equal(Boolean(view?.plan), transit, "current GM/player own-ship planning rejects restricted endpoints but permits non-port overflight");
    }
  }

  const { data, holding, ship, regions } = fixture([["airship"], ["airship"]]);
  regions[1].marketTransportModes = ["caravan"];
  regions[0].marketLinks[0].modes = ["caravan"];
  regions[0].marketLinks.push({ regionId: "detour", distanceKm: 120, modes: ["airship"] });
  regions.push({
    ...structuredClone(regions[1]),
    value: "detour",
    label: "Обход",
    marketTransportModes: ["airship"],
    marketLinks: [{ regionId: "a", distanceKm: 120, modes: ["airship"] }]
  });
  const detour = shortestMarketRoute("home", "a", regions, { mode: "airship" });
  assert.deepEqual(detour.path, ["home", "detour", "a"], "a forbidden shortcut must not hide a longer permissible flight");
  assert.equal(detour.distanceKm, 240);
  for (const isGM of [true, false]) {
    const options = prepareTransportOptions({
      data, holding, isGM,
      request: { marketId: "a", ownShipId: ship.id, mode: "owned", direction: "outbound", quantities: { "test-freight": 2 }, insurance: false }
    });
    assert.equal(options.options.owned.ok, true, "V2 own-ship planning finds the permissible airship detour");
    assert.equal(options.options.owned.plan.stages[0].service.distanceKm, 240);
  }
}

function modeShareFallbackAndCarrierPresence() {
  const organization = {
    id: "regional",
    label: "Региональный",
    visibility: "public",
    carrier: {
      enabled: true,
      modes: ["rail", "caravan"],
      countryShares: [{ countryId: "public", sharePct: 20, modeShares: { rail: 70, caravan: null } }]
    }
  };
  const provider = carrierProvidersForRoute({
    organizations: [organization], countryId: "public", transportMode: "multimodal",
    routeModes: ["rail", "caravan"], isGM: true
  }).find((row) => row.id === organization.id);
  assert.equal(provider.sharePct, 20, "an unspecified mode share inherits the country's general share before taking the bottleneck");

  const { data, holding, regions } = fixture([["rail", "caravan"]]);
  holding.type = "village";
  data.catalog.marketEconomy.organizations = [{
    id: "regional",
    label: "Региональный",
    visibility: "public",
    carrier: {
      enabled: true,
      modes: ["rail", "caravan"],
      countryShares: [{ countryId: "public", sharePct: 100, modeShares: { rail: 100, caravan: 0 } }]
    }
  }];
  for (const isGM of [true, false]) {
    const routes = findCandidateHiredRoutes({
      holding, market: { regionId: "a", transportModes: ["rail", "caravan"] },
      regions, organizations: data.catalog.marketEconomy.organizations,
      countries: data.catalog.marketEconomy.countries, accessLimit: 3, isGM
    }).routes;
    const legs = routes.flatMap((row) => row.transportPlan.legs);
    assert.ok(legs.some((leg) => leg.carrierId === "regional" && leg.mode === "rail"),
      "regional carrier serves rail where it holds 100% presence");
    assert.equal(legs.some((leg) => leg.carrierId === "regional" && leg.mode === "caravan"), false,
      "a carrier cannot serve a mode where its explicit modeShare is 0");
    assert.ok(legs.some((leg) => leg.carrierId === "independent-carriers" && leg.mode === "caravan"),
      "independent carriers retain the residual caravan presence");
  }
}

const cases = {
  "own-ship": ownShip,
  "multimodal-and-last-mile": multimodalAndLastMile,
  "selected-modes": selectedModes,
  "mode-share-and-presence": modeShareFallbackAndCarrierPresence
};

export function checkMarketRouteSelection() {
  for (const check of Object.values(cases)) check();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv[2]) cases[process.argv[2]](); else checkMarketRouteSelection();
  console.log("Market route selection (V2): own-ship multimode/overflight, multimodal last-mile, URS, GM/player planning, carrier presence and inherited shares passed.");
}
