import assert from "node:assert/strict";
import { transportMoney } from "../engines/transport/quantities.js";
import { normalizeMarketEconomy } from "../data/market/economy.js";
import { normalizeMarketDemandState, marketDemandKey } from "../data/market/demand-state.js";
import { normalizeMarketStockState, marketStockKey } from "../data/market/stock-state.js";
import { authorityMarketQuote } from "../apps/market/authority-context.js";
import { prepareMarketOutboundContext } from "../apps/market/outbound-context.js";
import { composeMarketLocation } from "../engines/market/composition.js";
import { marketDirectionalFactors, shortestMarketRoute } from "../engines/market/logistics.js";
import { findCandidateHiredRoutes } from "../engines/transport/router.js";
import { transportServicesFromRoutes } from "../engines/transport/services.js";
import { planTransportChain } from "../engines/transport/planner.js";
import { transportInsuranceCopper } from "../engines/transport/economics.js";
import { transportLoad } from "../engines/transport/quantities.js";
import { prepareMarketQuote, resolveMarketOfferEconomics, selectMarketPurchaseCargo } from "../engines/market/pricing.js";
import { summarizeTradeReport } from "../engines/economy/report.js";
import { settleMarketDemandReservations } from "../engines/market/demand.js";
import { overlayMarketQuoteStock, reserveMarketStock } from "../engines/market/stock.js";
import { itemQuantity } from "../engines/storage/item-quantity.js";
import { settleProductionDemand } from "../engines/production/demand.js";
import { normalizeStorageItemRow } from "../data/normalizers/storage.js";
import { planMarketOutboundSale } from "../engines/market/outbound.js";
import { worldMarketFixture } from "./world-ship-market-characterization-check.mjs";
import { transportFixture, transportRequest } from "./fixtures/transport-v2.mjs";
import { prepareTransportContext, prepareTransportOptions } from "../apps/domains/transport-context.js";
import { generateWorldShipOffers, quoteWorldShipBundle } from "../engines/ships/world-market.js";

const resource = { id: "wood", label: "Wood", basePriceCopper: 100, loadPoints: 4, categoryTag: "construction.simple" };

// Over-capacity single unit & money-overflow checks in V2 transport.
assert.throws(
  () => planTransportChain({
    cargo: [{ lotId: "heavy", resourceId: "wood", qty: 1, unitLoad: transportLoad(2), unitCopper: 1, ageQd: 0 }],
    services: [{ id: "small", from: "a", to: "b", kind: "regular", capacity: transportLoad(1), firstQd: 4, intervalQd: 40, travelQd: 4, dispatchCopper: 1 }]
  }),
  /вместимости/
);
assert.throws(
  () => transportMoney([100_000 * 1_000_000]),
  RangeError,
  "oversized transport totals must reject before creating an order"
);

const itemHolding = {
  gm: { calendaria: { lastQd: 40 }, economy: { internalDemand: { populationBudgetPerResidentCopper: 1000 } } },
  people: { list: [{ id: "buyer", name: "Житель", age: 30 }] },
  storage: {
    moneyCopper: 0,
    resources: [],
    items: [{ id: "item-1", name: "Tools", qty: 1, forSale: true, priceCopper: 100, itemData: { system: { quantity: 1 } } }]
  }
};
const shopService = {
  sourceId: "shop",
  functionId: "service:shop",
  workQd: 18,
  demandProfile: {
    sourceIds: ["population"],
    allowedTags: ["all"],
    allowedKinds: ["item"],
    roomId: "all",
    throughputUnits: 10,
    sellerEfficiency: 2,
    priority: 500
  }
};
for (let period = 0; period < 2; period++) {
  const applied = settleProductionDemand(itemHolding, [shopService], {
    operationId: `item-demand-${period}`, excludedLotIds: new Set(), excludedItemIds: new Set()
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.soldUnits, period === 0 ? 1 : 0, "an exhausted Item cannot reappear in the next demand period");
  itemHolding.storage.items = JSON.parse(JSON.stringify(itemHolding.storage.items)).map(normalizeStorageItemRow);
}
assert.equal(itemHolding.storage.moneyCopper, 100);
assert.equal(itemHolding.storage.items.length, 0);
assert.equal(itemQuantity({ quantity: 0, itemData: { system: { quantity: 1 } } }), 0, "the legacy storage alias must also preserve an explicit zero");
assert.equal(itemQuantity({ system: { quantity: 0 } }), 1, "the system document default remains separate from an explicit storage zero");

const rawStock = {};
const rawDemand = {};
for (let index = 0; index < 2001; index++) {
  const marketId = `market-${index}`;
  rawStock[index] = { marketId, offerId: "wood", baseStock: 100, availableStock: 0 };
  rawDemand[index] = {
    marketId,
    demandId: "wood",
    baseDemand: 100,
    consumedOutstanding: index === 2000 ? 0 : 50,
    reservations: index === 2000 ? { active: { operationId: "active", qty: 1 } } : {}
  };
}
const balances = JSON.parse(JSON.stringify({ stock: normalizeMarketStockState(rawStock), demand: normalizeMarketDemandState(rawDemand) }));
assert.equal(Object.keys(balances.stock).length, 2001);
assert.equal(Object.keys(balances.demand).length, 2001);
assert.equal(balances.stock[marketStockKey("market-2000", "wood")].availableStock, 0);
for (const outcome of ["consumed", "released"]) {
  const holding = { special: { market: structuredClone(balances) } };
  const args = {
    holding,
    reservations: [{
      marketId: "market-2000",
      demandId: "wood",
      qty: 1,
      reservationOperationId: "active",
      baseDemand: 100
    }],
    operationId: `settle-${outcome}`,
    outcome
  };
  assert.equal(settleMarketDemandReservations(args).ok, true, "the last active reservation must survive persistence");
  assert.equal(settleMarketDemandReservations(args).replay, true);
  assert.equal(holding.special.market.demand[marketDemandKey("market-2000", "wood")].reservedDemand, 0);
  assert.equal(overlayMarketQuoteStock({ holding, quote: { marketId: "market-2000", offers: [{ id: "wood", stock: 100 }] } }).offers[0].stock, 0);
}

function fixture(regions, merchantFactor = 1) {
  const holding = {
    id: "settlement",
    type: "village",
    overview: { region: regions[0].value },
    gm: { modifiers: { marketConnectionsLevel: 10 }, calendaria: { lastQd: 40 } },
    storage: {
      moneyCopper: 100000,
      resources: [{
        id: "wood-row",
        resourceId: "wood",
        forSale: true,
        qty: 100,
        batches: [{ id: "wood-batch", qty: 100, ageQd: 0 }]
      }]
    },
    special: { market: { orders: [], stock: {}, demand: {}, outbound: { orders: [] } } }
  };
  const economy = normalizeMarketEconomy({
    settings: {
      deliveryMode: "scheduled",
      handlingFlatCopper: 0,
      handlingLoadCopper: 0,
      handlingSubtotalRate: 0,
      caravanCapacityLoad: 1000
    },
    baseOffers: [{ id: "wood-offer", resourceId: "wood", baseStock: 100, baseDemand: 100, priceOverrideCopper: 100, volatility: 0 }],
    countries: [{ id: "country", label: "Country", priceFactor: 1, stockFactor: 1, taxRate: 0 }],
    organizations: [{
      id: "merchant",
      merchant: { enabled: true, priceFactor: merchantFactor, priceVolatility: 0, countryShares: [{ countryId: "country", sharePct: 100 }] }
    }]
  }, { locations: regions });
  const market = composeMarketLocation({ location: regions.at(-1), economy, resources: [resource], locations: regions, normalizedEconomy: true });
  const data = { catalog: { eventRegions: regions, marketEconomy: economy, resources: [resource] } };
  return { holding, economy, market, data };
}

const local = fixture([{
  value: "home",
  countryId: "country",
  marketSizeId: "town",
  marketEnabled: true,
  marketTransportModes: ["caravan"],
  marketImportFactor: 1.4
}], 0.5);
for (const isGM of [true, false]) {
  const quote = authorityMarketQuote({ ...local, resources: [resource], isGM });
  const offer = quote.offers.find((row) => row.resourceId === "wood");
  const selected = selectMarketPurchaseCargo({ quote, quantities: { [offer.id]: 10 } });
  const sale = prepareMarketOutboundContext({
    holding: local.holding,
    quote,
    resourceDefinitions: [resource],
    routes: [{ id: "local", freightCopper: 0, tariffCopper: 0, deliveryQd: 1 }],
    quantities: { wood: 10 },
    insuranceEnabled: false,
    isGM
  });
  assert(selected.lines.length === 1 && sale.plan.ok);
  assert(sale.plan.revenueCopper <= selected.subtotalCopper, "the authority quote must cap against the actual discounted merchant for both GM and player");
}
const originalQuote = authorityMarketQuote({ ...local, resources: [resource], isGM: true });
const bought = originalQuote.offers.find((row) => row.resourceId === "wood");
assert.equal(reserveMarketStock({ holding: local.holding, marketId: local.market.id, lines: [{ ...bought, qty: bought.stock }], operationId: "empty-market" }).ok, true);
const depleted = authorityMarketQuote({ ...local, resources: [resource], isGM: true });
assert(depleted.offers.every((offer) => offer.stock === 0));
assert.equal(depleted.outboundOffers[0].unitPriceCopper, originalQuote.outboundOffers[0].unitPriceCopper,
  "buying the last cheap unit must not lift the same-period resale cap");

const regions = [
  {
    value: "a",
    countryId: "country",
    marketSizeId: "town",
    marketEnabled: true,
    marketLandmassId: "island-a",
    marketTransportModes: ["caravan", "airship"],
    marketLinks: [{ routeId: "mixed", regionId: "b", distanceKm: 40, ursCost: 1, modes: ["caravan", "airship"] }]
  },
  {
    value: "b",
    countryId: "country",
    marketSizeId: "town",
    marketEnabled: true,
    marketLandmassId: "island-b",
    marketTransportModes: ["caravan", "airship"]
  }
];
const routed = fixture(regions);
assert(shortestMarketRoute("a", "b", regions, { mode: "airship" }));
const airRoutes = findCandidateHiredRoutes({
  holding: routed.holding,
  market: routed.market,
  regions,
  organizations: [],
  countries: routed.economy.countries,
  accessLimit: 10,
  isGM: true
}).routes;
assert.ok(airRoutes.length > 0);
assert.deepEqual(airRoutes[0].transportPlan.legs.map((leg) => leg.mode), ["airship"],
  "mandatory cross-landmass air transport is filtered before route selection");

const alternatives = structuredClone(regions);
for (const region of alternatives) region.marketLandmassId = "land";
alternatives[0].marketLinks = [
  { routeId: "long", regionId: "b", distanceKm: 1000, ursCost: 1, modes: ["caravan"] },
  { routeId: "short", regionId: "b", distanceKm: 40, ursCost: 2, modes: ["caravan"] }
];
const cheapest = fixture(alternatives);
for (const isGM of [true, false]) {
  const quote = authorityMarketQuote({ ...cheapest, resources: [resource], isGM });
  const offer = quote.offers.find((row) => row.resourceId === "wood");
  const inbound = prepareTransportOptions({
    data: cheapest.data,
    holding: cheapest.holding,
    isGM,
    request: { marketId: cheapest.market.id, direction: "inbound", quantities: { [offer.id]: 10 }, insurance: false }
  });
  const outbound = prepareTransportOptions({
    data: cheapest.data,
    holding: cheapest.holding,
    isGM,
    request: { marketId: cheapest.market.id, direction: "outbound", quantities: { wood: 10 }, insurance: false }
  });
  assert.equal(inbound.options.regular.plan.stages[0].service.distanceKm, 40,
    "money, rather than minimum access cost, chooses the actual inbound path");
  assert.equal(outbound.options.regular.plan.stages[0].service.distanceKm, 40,
    "outbound comparison must also consider the shorter higher-URS path");
  assert.equal(outbound.options.regular.plan.stages[0].service.mode, "caravan");
}
const limited = fixture(alternatives);
limited.holding.gm.modifiers.marketConnectionsLevel = 1;
const lowQuote = authorityMarketQuote({ ...limited, resources: [resource], isGM: true });
const lowOffer = lowQuote.offers.find((row) => row.resourceId === "wood");
const lowInbound = prepareTransportOptions({
  data: limited.data,
  holding: limited.holding,
  isGM: true,
  request: { marketId: limited.market.id, direction: "inbound", quantities: { [lowOffer.id]: 1 }, insurance: false }
});
assert.equal(lowInbound.options.regular.plan.stages[0].service.distanceKm, 1000,
  "when URS is limited to 1, V2 falls back to the 1000 km URS-1 route");

// Seasonal winter risk raises insurance on the riskier route so the safer 50 km route wins for high-value cargo.
const seasonal = structuredClone(alternatives);
seasonal[0].marketLinks = [
  { routeId: "safer", regionId: "b", distanceKm: 50, ursCost: 1, modes: ["caravan"] },
  {
    routeId: "riskier",
    regionId: "b",
    distanceKm: 40,
    ursCost: 1,
    modes: ["caravan"],
    seasonalModifiers: { winter: { enabled: true, costFactor: 1, timeFactor: 1, riskFactor: 4 } }
  }
];
const seasonalRoutes = findCandidateHiredRoutes({
  holding: routed.holding,
  market: { regionId: "b", transportModes: ["caravan"] },
  regions: seasonal,
  organizations: [],
  countries: routed.economy.countries,
  seasonId: "winter",
  accessLimit: 10,
  isGM: true
}).routes;
const seasonalServices = transportServicesFromRoutes(seasonalRoutes, { riskBps: 300 }, seasonal, { homeRegionId: "a" })
  .filter((row) => row.kind === "regular");
const valuableCargo = [{ lotId: "valuable", resourceId: "wood", qty: 1, unitLoad: transportLoad(1), unitCopper: 1_000_000, ageQd: 0 }];
const pricedSeasonal = seasonalServices.map((service) => {
  const plan = planTransportChain({ cargo: valuableCargo, services: [service] });
  const insurance = transportInsuranceCopper(plan, { insuranceBps: 0, insuranceCoverageBps: 8400 });
  return { distanceKm: service.distanceKm, total: plan.totalCopper + insurance };
}).sort((left, right) => left.total - right.total);
assert.equal(pricedSeasonal[0].distanceKm, 50,
  "the full V2 quote must prefer the safer longer route when its seasonal insurance is cheaper");

// Directional taxes: inbound pays destination import tax + origin export tax; outbound flips endpoints.
const aDir = marketDirectionalFactors({ taxRate: 0.05, exportTaxRate: 0.02 });
const bDir = marketDirectionalFactors({ taxRate: 0.2, exportTaxRate: 0.03 });
assert.equal(aDir.taxRate, 0.05);
assert.equal(bDir.exportTaxRate, 0.03);
assert.equal(bDir.taxRate, 0.2);
assert.equal(aDir.exportTaxRate, 0.02);
const taxQuote = prepareMarketQuote({
  holding: routed.holding,
  market: { id: "tax", deliveryMode: "scheduled", baseDeliveryQd: 1, offers: [{ id: "wood", resourceId: "wood", baseStock: 100, volatility: 0 }] },
  resources: [resource],
  location: { priceFactor: 1, availabilityFactor: 1 },
  logistics: { importTaxRate: bDir.taxRate, exportTaxRate: aDir.exportTaxRate, taxRate: bDir.taxRate + aDir.exportTaxRate }
});
assert.equal(taxQuote.logistics.importTaxRate, 0.2);
assert.equal(taxQuote.logistics.exportTaxRate, 0.02);
assert.equal(resolveMarketOfferEconomics({ resourceId: "wood", loadOverridePoints: 0 }, resource).loadPoints, 4);
assert.equal(resolveMarketOfferEconomics({ sourceType: "item", loadOverridePoints: 0 }).loadPoints, 0);

const summary = summarizeTradeReport({
  demandSources: 2,
  revenue: 230,
  purchases: [
    { name: "Wood", qty: 2, revenueCopper: 200 },
    { name: "Ночлег", qty: 1, revenueCopper: 30 }
  ]
});
assert.equal(summary.soldLines.length, 2);
assert(summary.soldLines.find((line) => line.startsWith("Wood")).includes("2 ЗМ"));
assert(summary.lines[0].startsWith("Источников спроса:"));
assert(summarizeTradeReport({ buyers: 2, revenue: 100, purchases: [{ item: "Legacy", qty: 1, revenue: 100 }] }).soldLines[0].includes("1 ЗМ"));

for (const revenue of [999999999, 1000000000, 1000000001, 2000000000]) {
  const first = Math.min(revenue, 1000000000);
  const lines = [{ resourceId: "a", qty: 1, unitPriceCopper: first }];
  if (revenue > first) lines.push({ resourceId: "b", qty: 1, unitPriceCopper: revenue - first });
  const plan = planMarketOutboundSale({
    resources: [{ id: "a", resourceId: "a", qty: 1 }, { id: "b", resourceId: "b", qty: 1 }],
    lines,
    routes: [{ id: "route", freightCopper: 0, tariffCopper: 0, deliveryQd: 1 }],
    insuranceEnabled: false
  });
  assert.equal(plan.revenueCopper, revenue);
  assert.equal(plan.ok, revenue <= 1000000000);
  if (plan.ok) assert.equal(transportMoney([plan.revenueCopper]), revenue);
  else assert.throws(() => transportMoney([plan.revenueCopper]), RangeError);
}
const tooLarge = planMarketOutboundSale({
  resources: [{ id: "a", resourceId: "a", qty: 1 }, { id: "b", resourceId: "b", qty: 1 }],
  lines: [{ resourceId: "a", qty: 1, unitPriceCopper: 1000000000 }, { resourceId: "b", qty: 1, unitPriceCopper: 1 }],
  routes: [{ id: "route", freightCopper: 0, tariffCopper: 0, deliveryQd: 1 }],
  insuranceEnabled: false
});
assert.equal(tooLarge.ok, false);
assert.throws(() => transportMoney([tooLarge.revenueCopper]), RangeError, "current transport accounting cannot accept an oversized aggregate sale");
const largeSale = planMarketOutboundSale({
  resources: [{ id: "rare", resourceId: "rare", qty: 1000 }],
  lines: [{ resourceId: "rare", qty: 1000, unitPriceCopper: 2000000 }],
  routes: [{ id: "route", freightCopper: 0, tariffCopper: 0, deliveryQd: 1 }],
  insuranceEnabled: false
});
assert.equal(largeSale.revenueCopper, 2000000000);
assert.equal(largeSale.ok, false, "individually allowed prices and quantities cannot overflow the order money limit");

const { data: shipData } = worldMarketFixture();
const shipHolding = shipData.holdings[0];
const ship = shipHolding.special.ships.list[0];
for (let index = 1; index < 36; index++) {
  const id = `review-sailor-${index}`;
  shipHolding.people.list.push({ id, name: id, wageDailyOverrideCopper: 12 });
  ship.crewResidentIds.push(id);
}
{
  const f = transportFixture();
  f.data.catalog.transportV2.riskBps = 300;
  const request = transportRequest(f, "a", { direction: "outbound", ownShipId: f.ship.id, insurance: true });
  const discovered = prepareTransportContext({ ...f, request, isGM: true });
  const service = discovered.services.find((row) => row.kind === "owned" && row.from === discovered.from && row.to === discovered.to);
  assert.ok(service);
  request.serviceIds = [service.id];
  const own = prepareTransportContext({ ...f, request, isGM: true });
  f.data.catalog.transportV2.overrides = Object.fromEntries(discovered.services.filter((row) => row.kind !== "owned")
    .map((row) => [row.id, { dispatchCopper: 999999, loadCopper: 999, riskBps: 9999 }]));
  const poisoned = prepareTransportContext({ ...f, request, isGM: true });
  assert.deepEqual(poisoned.plan, own.plan, "unrelated hired terms cannot set an owned vessel's physical terms or cost");
  assert.deepEqual(poisoned.commercial, own.commercial);
  assert.ok(own.plan.stages[0].runs[0].riskBps > 0 && own.commercial.insuranceCopper > 0);
}
const clientData = structuredClone(shipData);
clientData.catalog.marketEconomy.countries = clientData.catalog.eventRegions.map((region, index) => {
  region.countryId = `customs-${index}`;
  return { id: region.countryId, taxRate: 0.05, exportTaxRate: 0.01 * (index + 1) };
});
const clientHolding = clientData.holdings[0];
const clientShip = clientHolding.special.ships.list[0];
const clientOffers = generateWorldShipOffers(clientData, clientHolding, clientShip, { period: "review", random: () => 0.5 });
const freight = clientOffers.find((offer) => offer.kind === "freight");
assert(freight);
const pickupRegion = clientData.catalog.eventRegions.find((region) => region.value === freight.contract.pickup.regionId);
const pickupCountry = clientData.catalog.marketEconomy.countries.find((country) => country.id === pickupRegion.countryId);
const expectedExport = Math.ceil(freight.contract.cargo.valueCopper * pickupCountry.exportTaxRate);
assert.equal(freight.quote.costs.exportTaxCopper, expectedExport);
const mail = structuredClone(clientOffers.find((offer) => offer.kind === "commission"));
assert(mail);
mail.contract.cargo.loadPoints = 1;
const bundle = quoteWorldShipBundle(clientData, clientHolding, clientShip, [freight, mail]);
assert.equal(bundle.stops.reduce((sum, stop) => sum + (stop.legOffer.quote.costs.exportTaxCopper ?? 0), 0), expectedExport,
  "a bundle must charge export at its cargo pickup rather than at the delivery port");
console.log("Market review regressions passed: exhausted Items, >2000 balances, final merchant prices, constrained cheapest V2 routes, seasonal risk, directional taxes, canonical load, reports, money limits and independent own-ship policy.");
