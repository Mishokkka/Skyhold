import { allResourceDefs } from "../../core/resources.js";
import { normalizeMarketEconomy } from "../../data/market/economy.js";
import { marketRegionForValue } from "../../data/market/region-market.js";
import { effectiveMarketLocations, marketLocationFactors } from "../../engines/market/composition.js";
import {
  findHoldingRegion,
  holdingMarketAccessLevel,
  marketDirectionalFactors,
  marketRegionAccessCostMap
} from "../../engines/market/logistics.js";
import { prepareMarketOutboundQuote, prepareMarketQuote } from "../../engines/market/pricing.js";
import { allocateQuoteToMerchantProviders } from "../../engines/market/providers.js";
import { overlayMarketQuoteStock } from "../../engines/market/stock.js";
import { prepareMarketOutboundContext } from "./outbound-context.js";

export function availableAuthorityMarkets(data, {
  holding,
  isGM = false,
  economy: preparedEconomy = null,
  resources: preparedResources = null,
  offerLocationIds = null
} = {}) {
  const locations = data?.catalog?.eventRegions ?? [];
  const resources = preparedResources ?? allResourceDefs({ catalogRows: data?.catalog?.resources });
  const economy = preparedEconomy ?? normalizeMarketEconomy(data?.catalog?.marketEconomy, { locations });
  if (!holding) return [];
  const access = holdingMarketAccessLevel(holding);
  const accessByRegion = marketRegionAccessCostMap({
    holding,
    regions: locations,
    dependencies: { regionResolver: marketRegionForValue }
  });
  const reachableLocations = locations.filter((location) => {
    const routeAccessCost = accessByRegion.get(String(location?.value ?? ""));
    return Number.isFinite(routeAccessCost) && routeAccessCost <= access.level;
  });
  return effectiveMarketLocations({
    economy,
    locations: reachableLocations,
    resources,
    isGM,
    normalizedEconomy: true,
    offerLocationIds
  }).map((market) => {
    const routeAccessCost = accessByRegion.get(String(market.regionId ?? ""));
    return {
      ...market,
      routeAccessCost: Number.isFinite(routeAccessCost) ? routeAccessCost : null,
      offers: market.offers.filter((offer) => offer.active && (isGM || offer.visibility !== "gm"))
    };
  }).filter((market) => market.routeAccessCost !== null && market.routeAccessCost <= access.level);
}

export function authorityMarketQuote({
  holding,
  data,
  market,
  isGM = false,
  economy: preparedEconomy = null,
  resources: preparedResources = null,
  discoverTransport = false
} = {}) {
  if (!market) return null;
  const locations = data?.catalog?.eventRegions ?? [];
  const economy = preparedEconomy ?? normalizeMarketEconomy(data?.catalog?.marketEconomy, { locations });
  const resources = preparedResources ?? allResourceDefs({ catalogRows: data?.catalog?.resources });
  const routeAccessCost = market.routeAccessCost
    ?? marketRegionAccessCostMap({ holding, regions: locations, dependencies: { regionResolver: marketRegionForValue } }).get(String(market.regionId));
  const access = holdingMarketAccessLevel(holding);
  const homeRegion = findHoldingRegion(holding, locations, marketRegionForValue);
  const originRegion = marketRegionForValue(market.regionId, locations)
    ?? locations.find((row) => String(row?.value ?? "") === String(market.regionId ?? ""))
    ?? null;
  const originFactors = marketLocationFactors(originRegion, economy, locations, { normalizedEconomy: true });
  const homeFactors = marketLocationFactors(homeRegion, economy, locations, { normalizedEconomy: true });
  const sameRegion = Boolean(homeRegion?.value && originRegion?.value && String(homeRegion.value) === String(originRegion.value));
  const originDirectional = marketDirectionalFactors(originFactors);
  const homeDirectional = marketDirectionalFactors({ ...homeFactors, taxRate: homeFactors.taxRate ?? homeRegion?.marketTaxRate });
  const logistics = {
    ok: true,
    sameRegion,
    accessLevel: access.level,
    routeAccessCost: routeAccessCost ?? 0,
    routeAccessLevel: routeAccessCost ?? 0,
    priceFactor: originDirectional.priceFactor,
    outboundPriceFactor: originDirectional.buyPriceFactor,
    demandFactor: originDirectional.demandFactor,
    stockFactor: originDirectional.stockFactor,
    deliveryFactor: originDirectional.deliveryFactor,
    importTaxRate: homeDirectional.taxRate,
    exportTaxRate: originDirectional.exportTaxRate,
    taxRate: homeDirectional.taxRate + originDirectional.exportTaxRate
  };
  // Discovery uses the regional lower bound: an own vessel may take a
  // lower-access path than a hired carrier. Transport V2 validates the full chain.
  const quote = overlayMarketQuoteStock({
    holding,
    quote: prepareMarketQuote({
      holding,
      market,
      resources,
      location: market.locationProfile,
      logistics,
      offerAccessCost: discoverTransport ? routeAccessCost : null
    })
  });
  const allocated = allocateQuoteToMerchantProviders({
    offers: quote.offers,
    organizations: economy.organizations,
    countryId: market.countryId,
    quoteKey: quote.quoteKey,
    isGM
  });
  const outboundQuote = prepareMarketOutboundQuote({
    holding,
    market,
    resources,
    location: market.locationProfile,
    logistics: { ...logistics, routeAccessLevel: routeAccessCost ?? logistics.routeAccessLevel },
    inboundOffers: allocated.priceOffers
  });
  return {
    ...quote,
    countryId: String(market.countryId ?? ""),
    outboundOffers: outboundQuote.offers,
    offers: allocated.offers,
    merchantProviders: allocated.providers
  };
}

export function prepareMarketAuthorityContext({
  data,
  holding,
  marketId = "",
  outboundQuantities = {},
  outboundInsuranceEnabled = true,
  isGM = false
} = {}) {
  const locations = data?.catalog?.eventRegions ?? [];
  const economy = normalizeMarketEconomy(data?.catalog?.marketEconomy, { locations });
  const resources = allResourceDefs({ catalogRows: data?.catalog?.resources });
  const markets = availableAuthorityMarkets(data, { holding, isGM, economy, resources });
  const market = markets.find((row) => row.id === String(marketId ?? "")) ?? null;
  if (!holding || !market) {
    return { markets, market: null, quote: null, outbound: null, economy, resources };
  }
  const quote = authorityMarketQuote({ holding, data, market, isGM, economy, resources, discoverTransport: true });
  const organizations = (economy.organizations ?? []).filter((organization) => isGM || organization?.visibility !== "gm");
  const outbound = prepareMarketOutboundContext({
    holding,
    quote,
    resourceDefinitions: resources,
    organizations,
    quantities: outboundQuantities,
    insuranceEnabled: outboundInsuranceEnabled,
    isGM
  });
  return { markets, market, quote, outbound, economy, resources };
}
