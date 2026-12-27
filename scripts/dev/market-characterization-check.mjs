import assert from "node:assert/strict";
import { mixedMarketRouteFixture } from "./fixtures/mixed-market-route.mjs";
import { DEFAULT_EXTERNAL_MARKET } from "../data/market/default-market.js";
import { normalizeMarketOffer } from "../data/market/market-catalog.js";
import { marketRegionForValue } from "../data/market/region-market.js";
import { DEFAULT_MARKET_CONDITIONS, normalizeMarketEconomy } from "../data/market/economy.js";
import { marketLocationFactors } from "../engines/market/composition.js";
import { normalizeEventRegionOptions } from "../data/random-events.js";
import { marketRouteDistanceKm, marketRoutePolylineLength, normalizeMarketRouteMap } from "../data/market/route-map.js";
import {
  MARKET_CHARTER_ETA_FACTOR,
  MARKET_DELIVERY_SERVICES,
  MARKET_EXPRESS_ETA_FACTOR,
  MARKET_EXPRESS_SURCHARGE_RATE,
  MARKET_STANDARD_ETA_FACTOR,
  marketLocationText,
  marketQuotePeriodKey,
  prepareMarketQuote,
  resolveMarketLocation,
  selectMarketPurchaseCargo
} from "../engines/market/pricing.js";
import {
  hasReachableExternalMarketRoute,
  holdingMarketAccessLevel,
  marketDirectionalFactors,
  marketRegionAccessCostMap,
  MARKET_TRANSPORT_TARIFFS,
  shortestMarketRoute,
  shortestMarketRouteDistanceKm
} from "../engines/market/logistics.js";
import { findCandidateHiredRoutes } from "../engines/transport/router.js";
import { transportServicesFromRoutes } from "../engines/transport/services.js";
import { planTransportChain } from "../engines/transport/planner.js";
import { transportLoad } from "../engines/transport/quantities.js";
import { allResourceDefs, normalizeResourceCatalogRow } from "../core/resources.js";
import { copperCurrencyParts, formatCopperCurrencyCompact } from "../core/currency.js";
import { normalizeStorageLogRow } from "../data/normalizers/storage.js";
import { buildHoldingOperationTimeline } from "../data/operation-timeline.js";
import { mergeHoldingDefaults, normalizeSkyholdData } from "../data/normalizers.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";

function holding({ region = "Центральный городской порт", period = "Неделя 1", moneyCopper = 100000, reputation = 0, urs = 3 } = {}) {
  return {
    id: "market-test",
    overview: { region, period, altitude: "", drift: "", reputation },
    storage: { moneyCopper },
    gm: { modifiers: { reputation: 0, marketConnectionsLevel: urs }, calendaria: { lastDateKey: "" } }
  };
}

function marketFixture(row = {}) {
  const modes = Array.isArray(row.transportModes)
    ? row.transportModes
    : String(row.transportModes ?? "").split(/[,;|\n]+/).map((item) => item.trim()).filter(Boolean);
  return {
    active: true,
    visibility: "public",
    quotePeriodDays: 10,
    deliveryMode: "instant",
    baseDeliveryQd: 8,
    regionId: "",
    accessLevelOverride: 0,
    deliveryDistanceCopper: 0,
    deliveryLoadDistanceCopper: 0,
    airshipHireCopper: 120,
    caravanCapacityLoad: 400,
    railCapacityLoad: 8000,
    airshipCapacityLoad: 4000,
    ...row,
    transportModes: modes.length ? modes : ["caravan", "rail", "airship"],
    offers: (row.offers ?? []).map((offer, index) => normalizeMarketOffer(offer, index))
  };
}

const resources = allResourceDefs({ catalogRows: [] });
const quotedCatalogResource = normalizeResourceCatalogRow({ id: "quoted-catalog-resource", label: "Каталожный груз", basePriceCopper: 37, loadPoints: 5 });
const canonicalEconomicsQuote = prepareMarketQuote({
  holding: holding(),
  market: {
    id: "canonical-economics",
    label: "Canonical economics",
    deliveryMode: "instant",
    quotePeriodDays: 10,
    offers: [
      { id: "canonical-inherited", sourceType: "resource", resourceId: quotedCatalogResource.id, kind: "resource", priceFactor: 2, baseStock: 10, volatility: 0 },
      { id: "canonical-override", sourceType: "resource", resourceId: quotedCatalogResource.id, kind: "resource", priceOverrideCopper: 50, loadOverridePoints: 3, priceFactor: 0.5, baseStock: 10, volatility: 0 },
      { id: "canonical-item", sourceType: "item", itemUuid: "Compendium.world.goods.Item.quote-test", kind: "consumable", basePriceCopper: 40, load: 2, baseStock: 10, volatility: 0 }
    ]
  },
  resources: [...resources, quotedCatalogResource],
  location: { id: "flat", label: "Flat", priceFactor: 1, availabilityFactor: 1, deliveryQdFactor: 1, categoryFactors: {} },
  logistics: { priceFactor: 1, stockFactor: 1 }
});
assert.deepEqual(
  canonicalEconomicsQuote.offers.map((offer) => [offer.id, offer.basePriceCopper, offer.unitPriceCopper, offer.loadPoints, offer.load]),
  [
    ["canonical-inherited", 74, 74, 5, 1.25],
    ["canonical-override", 25, 25, 5, 1.25],
    ["canonical-item", 40, 40, 8, 2]
  ],
  "resource prices may be overridden, but all resource cargo uses canonical load; Items retain their own economics"
);
assert.equal(formatCopperCurrencyCompact(112), "1 З 1 С 2 М", "compact market currency must use one-letter denominations");
assert.deepEqual(copperCurrencyParts(112).map(({ value, label, tone }) => [value, label, tone]), [[1, "З", "gold"], [1, "С", "silver"], [2, "М", "copper"]], "market currency must expose denomination tones to the template");

const connected = holding();
const quoteA = prepareMarketQuote({ holding: connected, market: DEFAULT_EXTERNAL_MARKET, resources });
const quoteARepeat = prepareMarketQuote({ holding: connected, market: DEFAULT_EXTERNAL_MARKET, resources });
assert.deepEqual(quoteA, quoteARepeat, "same holding period must produce a stable quote");
assert.equal(quoteA.location.id, "connected", "region text must resolve the connected route");
assert.equal(quoteA.deliveryMode, "scheduled");
assert.equal(quoteA.deliveryQd, 2, "built-in preparation time must remain separate from route travel time");
assert.ok(quoteA.offers.every((offer) => offer.unitPriceCopper > 0 && offer.stock >= 0), "offers must have positive prices and non-negative stock");

const basisRegionHolding = holding();
basisRegionHolding.overview.altitude = "Небесный остров";
basisRegionHolding.overview.drift = "Отдалённый маршрут";
assert.equal(marketLocationText(basisRegionHolding), basisRegionHolding.overview.region, "market location text must use only the region selected in Basis");
assert.equal(resolveMarketLocation(basisRegionHolding, DEFAULT_EXTERNAL_MARKET.locationProfiles).id, "connected", "altitude and drift must not override the Basis region");

const nextPeriod = prepareMarketQuote({ holding: holding({ period: "Неделя 2" }), market: DEFAULT_EXTERNAL_MARKET, resources });
assert.notDeepEqual(
  quoteA.offers.map((offer) => offer.unitPriceCopper),
  nextPeriod.offers.map((offer) => offer.unitPriceCopper),
  "prices must change between quote periods"
);
const elapsedTendayHolding = holding({ period: "Неделя 1" });
elapsedTendayHolding.gm.calendaria.lastQd = 40;
assert.equal(marketQuotePeriodKey(elapsedTendayHolding), "game:1:10", "internal tenday time must rotate quotes when Calendaria is unavailable");
const elapsedTendayQuote = prepareMarketQuote({ holding: elapsedTendayHolding, market: DEFAULT_EXTERNAL_MARKET, resources });
assert.notDeepEqual(
  quoteA.offers.map((offer) => offer.unitPriceCopper),
  elapsedTendayQuote.offers.map((offer) => offer.unitPriceCopper),
  "conducting a tenday must rotate market quotes even when overview.period is unchanged"
);

const aerialHolding = holding({ region: "Небесный остров", period: "Неделя 1" });
const aerialQuote = prepareMarketQuote({ holding: aerialHolding, market: DEFAULT_EXTERNAL_MARKET, resources });
assert.equal(resolveMarketLocation(aerialHolding, DEFAULT_EXTERNAL_MARKET.locationProfiles).id, "aerial");
assert.notDeepEqual(
  quoteA.offers.map((offer) => offer.unitPriceCopper),
  aerialQuote.offers.map((offer) => offer.unitPriceCopper),
  "location must affect market prices"
);

const configuredRegions = normalizeEventRegionOptions([{
  value: "central-port",
  label: "Центральный городской порт",
  marketPriceFactor: 1.25,
  marketAvailabilityFactor: 0.8,
  marketDeliveryFactor: 1.5
}], { fallback: false });
assert.equal(marketRegionForValue("  Центральный городской порт  ", configuredRegions)?.value, "central-port", "catalog resolver must match the Basis region label robustly");
const unplacedHoldingData = normalizeSkyholdData({
  meta: { ...DEFAULT_SKYHOLD_DATA.meta },
  holdings: [
    { ...holding({ region: "" }), type: "settlement" },
    { ...holding({ region: "  Центральный городской порт  " }), id: "labeled-region", type: "settlement" }
  ],
  catalog: { buildings: [], resources: [], markets: [], eventRegions: configuredRegions }
});
assert.equal(unplacedHoldingData.holdings[0].overview.region, "", "unplaced holdings must keep an empty region instead of silently teleporting to eventRegions[0]");
assert.equal(unplacedHoldingData.holdings[1].overview.region, "central-port", "a holding whose region matches a catalog label must still reconcile to its canonical region ID");

const logisticsRegions = normalizeEventRegionOptions([
  { value: "izauver", label: "Изуавер", countryId: "izauver", marketLandmassId: "griston", marketConditionId: "thriving", marketTransportModes: "caravan, rail, airship", marketLinks: ["novand:80km:airship", { regionId: "fletchenrand", distance: 1, distanceMode: "scaled", pathPoints: [{ x: 120, y: 80 }, { x: 240, y: 160 }], modes: ["caravan", "rail"], seasonalModifiers: { winter: { enabled: true, costFactor: 1.4, timeFactor: 1.5, riskFactor: 1.25 } } }] },
  { value: "fletchenrand", label: "Флеченранд", countryId: "fletchenrand", marketLandmassId: "griston", marketTaxRate: 0.05, marketTransportModes: ["caravan", "rail", "airship"], marketLinks: [{ regionId: "izauver", distance: 1, modes: ["caravan", "rail"] }] },
  { value: "novand", label: "Нованд", countryId: "novand", marketLandmassId: "novand", marketConditionId: "ruined", marketAirshipOnly: true, marketTransportModes: ["airship"], marketPriceFactor: 1.1, marketAvailabilityFactor: 0.8, marketTimeFactor: 1.2, marketTaxRate: 0.05 }
], { fallback: false });
assert.equal(logisticsRegions[2].marketConditionId, "ruined");
assert.equal(Object.hasOwn(logisticsRegions[2], "marketStatus"), false, "retired legacy marketStatus must not be emitted on regions");
assert.equal(Object.hasOwn(logisticsRegions[2], "marketProfile"), false, "retired legacy marketProfile must not be emitted on regions");
assert.equal(logisticsRegions[2].marketAirshipOnly, true);
assert.equal(logisticsRegions[0].marketLinks[0].regionId, "novand");
assert.equal(logisticsRegions[0].marketLinks[0].distanceKm, 80, "explicit kilometer strings must not be remultiplied as legacy route units");
assert.equal(logisticsRegions[0].marketLinks[1].distanceKm, 40, "legacy string distances must migrate at 40 km per route unit");
assert.equal(logisticsRegions[0].marketLinks[1].distanceMode, "scaled", "automatic distance mode must survive region normalization");
assert.deepEqual(logisticsRegions[0].marketLinks[1].pathPoints, [{ x: 120, y: 80 }, { x: 240, y: 160 }], "route waypoints must survive region normalization");
assert.equal(logisticsRegions[0].marketLinks[1].seasonalModifiers.winter.costFactor, 1.4, "editable edge season factors must survive normalization");
assert.equal(shortestMarketRoute("fletchenrand", "novand", logisticsRegions).distance, 3, "editable region graph must determine route distance");
assert.equal(shortestMarketRouteDistanceKm("fletchenrand", "novand", logisticsRegions), 120, "route graph must expose canonical real-world distance in kilometers");
const novandRoute = shortestMarketRoute("fletchenrand", "novand", logisticsRegions, { metric: "hops" });
assert.deepEqual(novandRoute.path, ["fletchenrand", "izauver", "novand"], "route graph must expose the traversed locations");
assert.equal(novandRoute.hops, 2, "each traversed graph edge must count as one access step");
assert.equal(MARKET_TRANSPORT_TARIFFS.caravan.loadDistanceCopper, 1, "historical tariff contract must stay test-visible");
assert.equal(MARKET_TRANSPORT_TARIFFS.airship.loadDistanceCopper, 0.02, "sea-like airship mass freight must retain the corrected bulk-shipping calibration");
assert.equal(MARKET_TRANSPORT_TARIFFS.airship.operatingCopperPerQd, 20, "airship crew and upkeep must be funded separately from marginal cargo mass");
assert.ok(MARKET_TRANSPORT_TARIFFS.airship.loadDistanceCopper < MARKET_TRANSPORT_TARIFFS.rail.loadDistanceCopper, "bulk airship freight must not remain four times dearer than rail while claiming a maritime calibration");

const developedHolding = {
  ...holding({ region: "Флеченранд" }),
  type: "settlement",
  overview: { ...holding({ region: "Флеченранд" }).overview, development: { technology: 4, culture: 2 } },
  buildings: { list: [] },
  special: { market: {} }
};
assert.equal(holdingMarketAccessLevel(developedHolding).level, 3, "the GM-entered URS must be the market-access budget");
assert.equal(holdingMarketAccessLevel(holding({ urs: 7 })).level, 7, "URS must not collapse all values of four or more into global access");
assert.equal(marketRegionAccessCostMap({ holding: developedHolding, regions: logisticsRegions, dependencies: { regionResolver: marketRegionForValue } }).get("novand"), 2, "the reusable reachability map must sum URS costs from the settlement region");

const weightedRegions = normalizeEventRegionOptions([
  { value: "weighted-a", label: "Weighted A", marketLinks: [{ regionId: "weighted-b", distanceKm: 10, ursCost: 4 }, { regionId: "weighted-c", distanceKm: 20, ursCost: 1 }] },
  { value: "weighted-b", label: "Weighted B", marketLinks: [] },
  { value: "weighted-c", label: "Weighted C", marketLinks: [{ regionId: "weighted-b", distanceKm: 20, ursCost: 1 }] }
], { fallback: false });
const weightedRoute = shortestMarketRoute("weighted-a", "weighted-b", weightedRegions, { metric: "access" });
assert.deepEqual(weightedRoute.path, ["weighted-a", "weighted-c", "weighted-b"], "route access must prefer the lower total URS cost over fewer links");
assert.equal(weightedRoute.accessCost, 2, "route access must sum per-link URS costs");
assert.equal(marketRegionAccessCostMap({ holding: holding({ region: "Weighted A" }), regions: weightedRegions, dependencies: { regionResolver: marketRegionForValue } }).get("weighted-b"), 2, "market reachability must use weighted URS costs");

const novandMarket = marketFixture({
  id: "novand-wine",
  label: "Новандские винные дома",
  regionId: "novand",
  accessLevelOverride: 0,
  transportModes: "caravan, rail, airship",
  deliveryDistanceCopper: 0,
  deliveryLoadDistanceCopper: 0,
  airshipHireCopper: 120,
  deliveryMode: "scheduled",
  baseDeliveryQd: 8,
  offers: [
    { id: "novand-wine-offer", resourceId: "water", name: "Вино", basePriceCopper: 10, baseStock: 500, load: 1, accessDifficulty: 0 },
    { id: "novand-licensed-offer", resourceId: "custom", name: "Лицензируемый узел", basePriceCopper: 100, baseStock: 5, load: 1, accessDifficulty: 2 }
  ]
});
const logisticsEconomy = normalizeMarketEconomy({
  conditions: DEFAULT_MARKET_CONDITIONS,
  countries: logisticsRegions.map((row) => ({ id: row.countryId, label: row.label, conditionId: "stable" }))
});
const regionFactorsFn = (region) => marketLocationFactors(region, logisticsEconomy, logisticsRegions, { normalizedEconomy: true });
const novandDirectional = marketDirectionalFactors(regionFactorsFn(logisticsRegions[2]));
assert.ok(novandDirectional.priceFactor > 1 && novandDirectional.stockFactor < 1,
  "ruined origin condition must affect export price and stock without lore hardcoding");

// V2 multimodal routing across landmasses and holding relocation.
const novandV2 = findCandidateHiredRoutes({
  holding: developedHolding,
  market: novandMarket,
  regions: logisticsRegions,
  organizations: [],
  countries: logisticsEconomy.countries,
  accessLimit: 3,
  isGM: true,
  regionFactors: regionFactorsFn
}).routes;
assert.ok(novandV2.length > 0, "V2 router combines ground and air legs across landmasses");
assert.ok(novandV2.some((row) => row.transportPlan.distanceKm === 120 && row.transportPlan.legs.map((l) => l.mode).includes("airship")));
const movedHolding = { ...developedHolding, overview: { ...developedHolding.overview, region: "Изуавер" } };
const movedAccess = marketRegionAccessCostMap({ holding: movedHolding, regions: logisticsRegions, dependencies: { regionResolver: marketRegionForValue } }).get("novand");
assert.equal(movedAccess, 1, "moving a holding to a neighboring region must recalculate market access");
assert.equal(shortestMarketRouteDistanceKm("izauver", "novand", logisticsRegions), 80);

// URS offer gating: route access + item difficulty <= holding URS.
const ursExampleLocalMarket = marketFixture({
  id: "urs-example-local",
  label: "Local strategic goods",
  regionId: "fletchenrand",
  transportModes: "caravan, rail, airship",
  offers: [{ id: "urs-example-core", resourceId: "custom", name: "Crystal Core", basePriceCopper: 1000, baseStock: 1, load: 1, accessDifficulty: 4 }]
});
const ursExampleNeighborMarket = marketFixture({
  id: "urs-example-neighbor",
  label: "Neighbor common goods",
  regionId: "izauver",
  transportModes: "caravan, rail, airship",
  offers: [{ id: "urs-example-pastry", resourceId: "custom", name: "Sweet Pastry", basePriceCopper: 5, baseStock: 20, load: 1, accessDifficulty: 1 }]
});
const ursExampleHolding1 = {
  ...developedHolding,
  gm: { ...developedHolding.gm, modifiers: { ...developedHolding.gm.modifiers, marketConnectionsLevel: 1 } }
};
const accessMap1 = marketRegionAccessCostMap({ holding: ursExampleHolding1, regions: logisticsRegions, dependencies: { regionResolver: marketRegionForValue } });
assert.equal(accessMap1.get("fletchenrand"), 0, "a market in the settlement region must add zero route URS");
assert.equal(accessMap1.get("izauver"), 1, "a neighboring market must add exactly one route URS");
const ursExampleLocalQuote1 = prepareMarketQuote({ holding: ursExampleHolding1, market: ursExampleLocalMarket, resources, logistics: { accessLevel: 1, routeAccessLevel: 0 } });
const ursExampleNeighborQuote1 = prepareMarketQuote({ holding: ursExampleHolding1, market: ursExampleNeighborMarket, resources, logistics: { accessLevel: 1, routeAccessLevel: 1 } });
assert.equal(ursExampleLocalQuote1.offers.length, 0, "URS 1 must not reveal a local item with difficulty 4");
assert.equal(ursExampleNeighborQuote1.offers.length, 0, "URS 1 must not reveal a neighboring item with difficulty 1 because the total is 2");
const ursExampleHolding2 = {
  ...ursExampleHolding1,
  gm: { ...ursExampleHolding1.gm, modifiers: { ...ursExampleHolding1.gm.modifiers, marketConnectionsLevel: 2 } }
};
const ursExampleLocalQuote2 = prepareMarketQuote({ holding: ursExampleHolding2, market: ursExampleLocalMarket, resources, logistics: { accessLevel: 2, routeAccessLevel: 0 } });
const ursExampleNeighborQuote2 = prepareMarketQuote({ holding: ursExampleHolding2, market: ursExampleNeighborMarket, resources, logistics: { accessLevel: 2, routeAccessLevel: 1 } });
assert.equal(ursExampleLocalQuote2.offers.length, 0, "URS 2 must still hide a local item with difficulty 4");
assert.equal(ursExampleNeighborQuote2.offers[0]?.requiredUrs, 2, "one route hop plus item difficulty 1 must require URS 2");

const routeMap = normalizeMarketRouteMap({
  background: "worlds/demo/map.webp",
  backgroundOpacity: 0.55,
  worldWidth: 3200,
  worldHeight: 1800,
  centerX: 900,
  centerY: 650,
  zoom: 1.7,
  nodeMode: "compact",
  kmPerPixel: 0.5,
  calibration: { pointA: { x: 100, y: 100 }, pointB: { x: 300, y: 100 }, distanceKm: 100 }
});
assert.deepEqual(routeMap, {
  background: "worlds/demo/map.webp",
  backgroundOpacity: 0.55,
  worldWidth: 3200,
  worldHeight: 1800,
  centerX: 900,
  centerY: 650,
  zoom: 1.7,
  nodeMode: "compact",
  kmPerPixel: 0.5,
  calibration: { pointA: { x: 100, y: 100 }, pointB: { x: 300, y: 100 }, distanceKm: 100 },
  contentVersion: 1,
  contentSource: ""
}, "route-map background, viewport, node mode and scale calibration must survive normalization");
const bentRoutePoints = [{ x: 0, y: 0 }, { x: 30, y: 40 }, { x: 60, y: 40 }];
assert.equal(marketRoutePolylineLength(bentRoutePoints), 80, "route geometry must sum every straight segment");
assert.equal(marketRouteDistanceKm(bentRoutePoints, routeMap), 40, "calibrated route distance must follow the bent path instead of the direct chord");

// V2 rail vs caravan economics and seasonal winter modifier on configured edge.
const caravanV2 = findCandidateHiredRoutes({
  holding: developedHolding, market: { ...novandMarket, regionId: "izauver", transportModes: ["caravan"] },
  regions: logisticsRegions, organizations: [], countries: logisticsEconomy.countries, seasonId: "summer", accessLimit: 3, isGM: true, regionFactors: regionFactorsFn
}).routes;
const railV2 = findCandidateHiredRoutes({
  holding: developedHolding, market: { ...novandMarket, regionId: "izauver", transportModes: ["rail"] },
  regions: logisticsRegions, organizations: [], countries: logisticsEconomy.countries, seasonId: "summer", accessLimit: 3, isGM: true, regionFactors: regionFactorsFn
}).routes;
const winterCaravanV2 = findCandidateHiredRoutes({
  holding: developedHolding, market: { ...novandMarket, regionId: "izauver", transportModes: ["caravan"] },
  regions: logisticsRegions, organizations: [], countries: logisticsEconomy.countries, seasonId: "winter", accessLimit: 3, isGM: true, regionFactors: regionFactorsFn
}).routes;
const heavyCargo = [{ lotId: "bulk", resourceId: "wood", qty: 50, unitLoad: transportLoad(1), unitCopper: 10, ageQd: 0 }];
const caravanSvc = transportServicesFromRoutes(caravanV2, {}, logisticsRegions, { homeRegionId: "fletchenrand" }).find((s) => s.kind === "regular");
const railSvc = transportServicesFromRoutes(railV2, {}, logisticsRegions, { homeRegionId: "fletchenrand" }).find((s) => s.kind === "regular");
const winterSvc = transportServicesFromRoutes(winterCaravanV2, {}, logisticsRegions, { homeRegionId: "fletchenrand" }).find((s) => s.kind === "regular");
assert.ok(planTransportChain({ cargo: heavyCargo, services: [caravanSvc] }).totalCopper > planTransportChain({ cargo: heavyCargo, services: [railSvc] }).totalCopper,
  "rail must become cheaper than a caravan for a sufficiently heavy shipment");
assert.ok(winterSvc.travelQd > caravanSvc.travelQd, "seasonal edge time factor must increase ETA");
assert.ok(winterSvc.riskBps > caravanSvc.riskBps, "seasonal edge risk factor must increase shipment risk");
assert.ok(planTransportChain({ cargo: heavyCargo, services: [winterSvc] }).totalCopper > planTransportChain({ cargo: heavyCargo, services: [caravanSvc] }).totalCopper,
  "winter road premium must raise route cost without a global hardcode");

// Altitude and drift must never substitute for the Basis region.
const driftOnlyHolding = { ...developedHolding, overview: { ...developedHolding.overview, region: "", altitude: "Флеченранд", drift: "Флеченранд" } };
assert.equal(hasReachableExternalMarketRoute({ holding: driftOnlyHolding, regions: logisticsRegions, isGM: true }), false,
  "altitude and drift must never substitute for the Basis region");

// Sky-island without local airship port cannot reach a ground-only neighboring region.
const noAirHomeRegions = structuredClone(logisticsRegions);
noAirHomeRegions[0].marketTransportModes = ["caravan", "rail"];
const skyIslandHolding = { ...developedHolding, type: "sky-island", overview: { ...developedHolding.overview, region: "Изуавер" } };
assert.equal(hasReachableExternalMarketRoute({ holding: skyIslandHolding, regions: noAirHomeRegions, isGM: true }), false,
  "sky-island delivery must be locked when the home region cannot handle airships");

// Mixed transfer route: ground-only supplier hands cargo to airship carriers at an intermediate transfer port.
const { regions: transferRegions, holding: transferHolding, market: transferMarket } = mixedMarketRouteFixture();
for (const direction of ["inbound", "outbound"]) {
  const routes = findCandidateHiredRoutes({
    holding: transferHolding, market: transferMarket, regions: transferRegions,
    organizations: [], countries: [], direction, accessLimit: 4, isGM: true
  }).routes;
  assert.ok(routes.length > 0, `a ground-only supplier can hand cargo to airship carriers at an intermediate transfer port (${direction})`);
}
assert.equal(findCandidateHiredRoutes({
  holding: transferHolding, market: transferMarket, regions: transferRegions,
  organizations: [], countries: [], accessLimit: 3, isGM: true
}).routes.length, 0, "transfers still require the URS of the entire route");
const noTransfer = structuredClone(transferRegions);
noTransfer[3].marketTransportModes = ["caravan"];
assert.equal(findCandidateHiredRoutes({
  holding: transferHolding, market: transferMarket, regions: noTransfer,
  organizations: [], countries: [], accessLimit: 4, isGM: true
}).routes.length, 0, "a transfer port must support both adjacent transport modes");
assert.equal(findCandidateHiredRoutes({
  holding: transferHolding, market: { ...transferMarket, transportModes: ["rail"] }, regions: transferRegions,
  organizations: [], countries: [], accessLimit: 4, isGM: true
}).routes.length, 0, "supplier restrictions still apply to its own terminal leg");

const buildingAccessHolding = { ...developedHolding, overview: { ...developedHolding.overview, development: { technology: 0, culture: 0 } }, buildings: { list: [{ name: "Большой воздушный порт", lifecycle: "active", condition: "intact", marketAccessLevel: 4 }] } };
assert.equal(holdingMarketAccessLevel(buildingAccessHolding).level, 3, "buildings must not silently replace the manually entered URS");

const logisticsQuote = prepareMarketQuote({
  holding: developedHolding,
  market: novandMarket,
  resources,
  location: resolveMarketLocation(developedHolding, DEFAULT_EXTERNAL_MARKET.locationProfiles),
  logistics: { accessLevel: 3, routeAccessLevel: 2, priceFactor: novandDirectional.priceFactor, stockFactor: novandDirectional.stockFactor }
});
assert.equal(logisticsQuote.offers.length, 1, "an item whose route hops plus difficulty exceed URS must stay hidden");
assert.equal(logisticsQuote.offers[0].requiredUrs, 2, "a common item must require only the route hops");
assert.equal(logisticsQuote.hiddenOfferCount, 1);
const connectedRareQuote = prepareMarketQuote({
  holding: { ...developedHolding, gm: { ...developedHolding.gm, modifiers: { ...developedHolding.gm.modifiers, marketConnectionsLevel: 4 } } },
  market: novandMarket,
  resources,
  location: resolveMarketLocation(developedHolding, DEFAULT_EXTERNAL_MARKET.locationProfiles),
  logistics: { accessLevel: 4, routeAccessLevel: 2, priceFactor: novandDirectional.priceFactor, stockFactor: novandDirectional.stockFactor }
});
assert.equal(connectedRareQuote.offers.length, 2, "raising URS must reveal the difficult item without changing the market location");
assert.equal(connectedRareQuote.offers.find((offer) => offer.id === "novand-licensed-offer")?.requiredUrs, 4);

assert.equal(MARKET_EXPRESS_SURCHARGE_RATE, 0.2);
assert.equal(MARKET_EXPRESS_ETA_FACTOR, 0.7);
assert.equal(MARKET_STANDARD_ETA_FACTOR, 1.25);
assert.equal(MARKET_CHARTER_ETA_FACTOR, 0.85);
assert.deepEqual(Object.keys(MARKET_DELIVERY_SERVICES), ["standard", "express", "charter"], "shared delivery-service constants remain defined");

// Cargo selection invariants (qty cap, subtotal, load, empty selection).
const first = quoteA.offers[0];
const selectedCargo = selectMarketPurchaseCargo({ quote: quoteA, quantities: { [first.id]: 3 }, targetRoomId: "outdoors" });
assert.equal(selectedCargo.lines[0].qty, 3);
assert.equal(selectedCargo.subtotalCopper, 3 * first.unitPriceCopper);
const cappedCargo = selectMarketPurchaseCargo({ quote: quoteA, quantities: { [first.id]: first.stock + 999 } });
assert.equal(cappedCargo.lines[0].qty, first.stock, "purchase quantity must be capped by quoted stock");
const emptyCargo = selectMarketPurchaseCargo({ quote: quoteA, quantities: {} });
assert.equal(emptyCargo.lines.length, 0);
assert.equal(emptyCargo.subtotalCopper, 0);

const logRow = normalizeStorageLogRow({
  id: "market-log",
  kind: "market-purchase",
  roomId: "warehouse",
  laputaDateText: "10 день",
  operationId: "market-order-1"
});
assert.equal(logRow.roomId, "warehouse");
assert.equal(logRow.laputaDateText, "10 день");
assert.equal(logRow.operationId, "market-order-1", "market/storage correlation id must survive normalization");
const timeline = buildHoldingOperationTimeline({
  log: [{ operationId: "market-order-1", type: "market-purchase", title: "Покупка", createdAt: "2026-07-13T00:00:00.000Z" }],
  storage: { log: [{ ...logRow, ts: "2026-07-13T00:00:00.000Z", qty: 3, name: "Древесина" }] }
});
assert.equal(timeline.length, 1, "correlated market storage rows must collapse into the summarized operation timeline entry");
assert.equal(timeline[0].icon, "fa-solid fa-store");
const normalizedOrderHolding = mergeHoldingDefaults({
  id: "market-order-normalization",
  special: { market: { orders: [{
    id: "order-1",
    marketId: "guild-market",
    marketLabel: "Гильдейская ярмарка",
    lines: [{ offerId: "guild-item", sourceType: "item", itemUuid: "Compendium.world.goods.Item.example", name: "Набор", qty: 1, unitPriceCopper: 40 }]
  }] } }
});
assert.equal(normalizedOrderHolding.special.market.orders[0].marketId, "guild-market");
assert.equal(normalizedOrderHolding.special.market.orders[0].lines[0].sourceType, "item");
assert.equal(normalizedOrderHolding.special.market.orders[0].lines[0].itemUuid, "Compendium.world.goods.Item.example");
const legacyRiskHolding = mergeHoldingDefaults({ id: "legacy-market-risk", special: { market: { orders: [{ id: "legacy-transit", status: "in-transit", deliveryMode: "scheduled", deliveryQd: 4, remainingQd: 3 }] } } });
assert.equal(legacyRiskHolding.special.market.orders[0].riskStatus, "waived", "pre-risk in-transit orders must not receive a retroactive loss roll");
assert.equal(legacyRiskHolding.special.market.orders[0].dispatchStatus, "departed", "legacy in-transit orders must not become retroactively cancellable");

const providerQuotesStarted = performance.now();
const largeProvider = {
  ...DEFAULT_EXTERNAL_MARKET,
  id: "large-provider",
  offers: Array.from({ length: 240 }, (_value, index) => ({
    id: `bulk-${index}`,
    resourceId: index % 2 ? "wood" : "stone",
    kind: "material",
    basePriceCopper: 5 + (index % 20),
    volatility: 0.2,
    baseStock: 100,
    load: 1
  }))
};
const largeQuote = prepareMarketQuote({ holding: connected, market: largeProvider, resources });
const providerQuoteMs = performance.now() - providerQuotesStarted;
assert.equal(largeQuote.offers.length, 240, "large provider quote must retain every configured offer");
assert.ok(providerQuoteMs < 250, `240-offer quote should remain interactive, got ${providerQuoteMs.toFixed(2)} ms`);

console.log(`FBL Skyhold market quotes: V2 routing, URS gating, seasonal edges, cargo selection, catalog/legacy normalization and 240 offers ${providerQuoteMs.toFixed(2)} ms.`);
