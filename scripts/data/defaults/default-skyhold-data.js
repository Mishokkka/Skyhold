import { DEFAULT_BUILDING_TEMPLATES, TEMPLATE_CATALOG_VERSION } from "../building-templates.js";
import { DEFAULT_EVENT_REGION_OPTIONS } from "../random-events.js";
import { LAPUTA_IMPORT, MAGNIFIC_PRESET, RESTORATION_SETTLEMENT_PRESET } from "../v74/presets.js";
import { SKYHOLD_SCHEMA_VERSION } from "../schema-version.js";
import { DEFAULT_MARKET_ROUTE_MAP } from "../market/route-map.js";
import { createDefaultMarketEconomy } from "../market/economy.js";
import { clone } from "../utils.js";

export const DEFAULT_SKYHOLD_DATA = {
  meta: {
    schemaVersion: SKYHOLD_SCHEMA_VERSION,
    templateCatalogVersion: TEMPLATE_CATALOG_VERSION,
    buildingCatalogMigration: null,
    sharedMarkets: {
      enabled: true,
      version: 1,
      clockTenday: 0,
      demand: {},
      stock: {}
    },
    lastUpdated: null,
    revision: 0,
    storageCommit: null
  },
  holdings: [
    clone(LAPUTA_IMPORT.holding),
    clone(RESTORATION_SETTLEMENT_PRESET),
    clone(MAGNIFIC_PRESET)
  ],
  catalog: {
    buildings: DEFAULT_BUILDING_TEMPLATES,
    deletedBuildingTemplateIds: [],
    resources: [],
    markets: [],
    marketEconomy: createDefaultMarketEconomy(DEFAULT_EVENT_REGION_OPTIONS),
    marketRouteMap: DEFAULT_MARKET_ROUTE_MAP,
    eventRegions: DEFAULT_EVENT_REGION_OPTIONS,
    combatDoctrines: []
  }
};
