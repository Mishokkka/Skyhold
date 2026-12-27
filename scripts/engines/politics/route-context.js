import { normalizeMarketEconomy } from "../../data/market/economy.js";
import { marketLocationFactors } from "../market/composition.js";
import { hasReachableExternalMarketRoute, holdingMarketAccessLevel } from "../market/logistics.js";

const resolving = new WeakSet();

/** A real external link must satisfy URS, transport modes and trading restrictions. */
export function politicsRouteAvailable(holding, data = {}, { marketAccess = 0 } = {}) {
  if (!holding || resolving.has(holding)) return false;
  const regions = data?.catalog?.eventRegions ?? [];
  if (!regions.length) return false;
  resolving.add(holding);
  try {
    const access = holdingMarketAccessLevel(holding, { politicsMarketAccess: marketAccess }).level;
    const economy = normalizeMarketEconomy(data.catalog?.marketEconomy, { locations: regions });
    return hasReachableExternalMarketRoute({
      holding,
      regions,
      accessLevel: access,
      countries: economy.countries,
      organizations: economy.organizations,
      isGM: holding.visibility === "gm",
      requireHomeMarketEnabled: true,
      regionFactors: (source) => marketLocationFactors(source, economy, regions, { normalizedEconomy: true })
    });
  } finally { resolving.delete(holding); }
}
