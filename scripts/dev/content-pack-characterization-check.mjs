import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyContentPackImport, CONTENT_PACK_SCHEMA, contentPackDependencyLabel, normalizeContentPack, planContentPackImport } from "../data/content-packs.js";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { normalizePerson } from "../data/normalizers/resident.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { BUILTIN_RESOURCE_DEFS, normalizeResourceCatalogRow } from "../core/resources.js";
import { ECONOMY_RESOURCE_CATALOG_SIZE } from "../data/resources/resource-base-definitions.js";
import { CANONICAL_RACE_IDS } from "../data/races.js";
import { validateBankCatalog } from "../data/banks.js";
import { eventRequirementFacts } from "../data/random-events.js";
import { CULTURE_NAMES, CULTURE_PROFILES } from "../generators/name-pools.js";
import { ageGroupFromAge, ageThresholdsFor, CANONICAL_BELIEFS, normalizeBelief, raceKeyFromRace } from "../generators/resident-rules.js";
import { generateResidents } from "../generators/resident-generator.js";
import { ResidentDomain } from "../apps/domains/resident-domain.js";
import { composeMarketLocation } from "../engines/market/composition.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function dataFixture() {
  return {
    meta: { ...DEFAULT_SKYHOLD_DATA.meta, revision: 5 },
    catalog: {
      buildings: [{ id: "example-wind-observatory", name: "Старая обсерватория", contentSource: "example.skyhold-companion", contentVersion: 1 }],
      resources: [],
      eventRegions: [{ value: "example-high-winds", label: "Локальный регион", aliases: [] }],
      markets: [],
      combatDoctrines: []
    },
    holdings: [{
      id: "holding-1",
      gm: {
        eventTables: {
          general: { id: "general", title: "Общие", rows: [] },
          external: { id: "external", title: "Внешние", rows: [] }
        }
      },
      log: []
    }]
  };
}

export function checkContentPackCharacterization() {
  const examplePath = path.join(root, "examples/content-packs/skyhold-companion-example.json");
  const example = JSON.parse(readFileSync(examplePath, "utf8"));
  const versionTwo = { ...example, version: 2 };
  const pack = normalizeContentPack(versionTwo);
  assert.equal(pack.schema, CONTENT_PACK_SCHEMA, "example pack must use the canonical schema");
  assert.equal(pack.content.buildings.length, 1, "example pack must include a building");
  assert.equal(pack.content.resources.length, 1, "example pack must include a resource catalog row");
  assert.deepEqual(pack.content.resources[0].materialGroups, ["textile", "organic"]);
  assert.equal(pack.content.events.general[0].effects.length, 1, "event effects must survive pack normalization");
  assert.equal(pack.content.regions[0].contentSource, pack.source, "pack metadata must be projected onto regions");
  assert.equal(Object.hasOwn(pack.content.regions[0], "marketProfile"), false, "retired marketProfile must not survive pack normalization");
  assert.equal(pack.content.regions[0].marketPriceFactor, 1.1, "region price factor must survive pack normalization");
  assert.equal(pack.content.regions[0].marketDeliveryFactor, 1.25, "region delivery factor must survive pack normalization");
  assert.equal(pack.content.marketEconomy.countries[0].offers[0].resourceId, "wood", "country-market offers must survive pack normalization");
  assert.equal(pack.content.marketEconomy.organizations[0].merchant.countryShares[0].sharePct, 35, "merchant presence must survive pack normalization");
  assert.equal(pack.content.doctrines[0].contentVersion, 2, "pack version must become the default entry version");
  assert.throws(() => normalizeContentPack({ schema: "other", id: "bad", source: "bad" }), /Unsupported content pack schema/, "foreign schemas must be rejected");
  {
    const oldBuilding = { ...versionTwo.content.buildings[0] };
    delete oldBuilding.production;
    const data = dataFixture();
    const before = structuredClone(data);
    const cleanPlan = planContentPackImport({ data, rawPack: versionTwo });
    for (const [badBuilding, message] of [[oldBuilding, /production\.version: 2/],
      [{ ...versionTwo.content.buildings[0], serviceProjects: [] }, /устаревшие поля serviceProjects/]]) {
      const rawPack = { ...versionTwo, content: { ...versionTwo.content, buildings: [badBuilding] } };
      assert.throws(() => planContentPackImport({ data, rawPack }), message);
      const oldPlan = { ...cleanPlan, pack: { ...cleanPlan.pack, content: { ...cleanPlan.pack.content, buildings: [badBuilding] } } };
      assert.match(applyContentPackImport({ data, plan: oldPlan }).message, message);
      const changedPlan = structuredClone(cleanPlan);
      changedPlan.changes.find((row) => row.kind === "buildings").incoming = badBuilding;
      assert.equal(applyContentPackImport({ data, plan: changedPlan }).ok, false);
      assert.deepEqual(data, before, "Rejected building imports cannot modify any content");
    }
  }

  const loreTemplatePath = path.join(root, "examples/content-packs/air-islands-trade-network-template.json");
  const loreTemplateRaw = JSON.parse(readFileSync(loreTemplatePath, "utf8"));
  const loreTemplate = normalizeContentPack(loreTemplateRaw);
  assert.equal(loreTemplate.install.replaceMarket, true, "the full 882 pack must explicitly request a clean market installation");
  assert.equal(loreTemplate.install.replaceBanks, true, "the full 882 pack must explicitly request a clean banks installation");
  assert.equal(loreTemplate.content.regions.length, 68, "Air Islands template must include the 68 prepared trade centers");
  assert.equal(loreTemplate.content.banks.length, 6, "Air Islands template must include the 6 canonical lore banks");
  assert.equal(validateBankCatalog(loreTemplate.content.banks), "", "every bundled lore bank must pass editor validation");
  assert.equal(loreTemplate.content.marketEconomy.baseOffers.length, ECONOMY_RESOURCE_CATALOG_SIZE - 1, "every storable canonical good must own one base market offer");
  assert.equal(loreTemplate.content.marketEconomy.specialties.length, 135, "the full pack must carry both universal and lore-specific specialties instead of relying on installed defaults");
  const rawEconomy = loreTemplateRaw.content.marketEconomy;
  const rawOffers = [
    ...(rawEconomy.baseOffers ?? []),
    ...(rawEconomy.countries ?? []).flatMap((row) => row.offers ?? []),
    ...(rawEconomy.specialties ?? []).flatMap((row) => row.offers ?? [])
  ];
  const rawResources = loreTemplateRaw.content.resources;
  const availableTags = new Set((rawEconomy.baseOffers ?? []).flatMap((offer) => [offer.resourceId, ...(offer.tags ?? [])]));
  const bannedTypoSelectors = new Set(["weapons", "brick", "egg", "cartridges", "gunpowder", "ironwood"]);
  for (const specialty of rawEconomy.specialties ?? []) {
    for (const rule of specialty.rules ?? []) {
      assert.ok((rule.targetTags ?? []).some((tag) => tag === "all" || availableTags.has(tag)),
        `${specialty.id}/${rule.id} must target at least one stocked canonical material`);
      for (const tag of rule.targetTags ?? []) {
        assert.equal(bannedTypoSelectors.has(tag), false, `${specialty.id}/${rule.id} must not use broken selector ${tag}`);
      }
    }
  }
  for (const country of rawEconomy.countries ?? []) {
    for (const rule of country.rules ?? []) {
      for (const tag of rule.targetTags ?? []) {
        assert.equal(bannedTypoSelectors.has(tag), false, `${country.id}/${rule.id} must not use broken selector ${tag}`);
      }
    }
  }
  for (const organization of rawEconomy.organizations ?? []) {
    for (const role of ["merchant", "buyer"]) {
      for (const tag of [...(organization[role]?.includeTags ?? []), ...(organization[role]?.excludeTags ?? [])]) {
        assert.equal(bannedTypoSelectors.has(tag), false, `${organization.id}/${role} must not use broken selector ${tag}`);
        assert.ok(availableTags.has(tag), `${organization.id}/${role} tag ${tag} must match a stocked canonical material`);
      }
    }
  }
  assert.equal(
    rawEconomy.specialties.find((row) => row.id === "permit-market")?.rules?.[0]?.mode,
    "adjust",
    "permit-market must use adjust mode instead of inverting outbound demand"
  );
  const dihtbeirCapital = loreTemplate.content.regions.find((row) => row.value === "dihtbeir-domigrad");
  const dihtbeirComposed = composeMarketLocation({
    location: dihtbeirCapital,
    economy: loreTemplate.content.marketEconomy,
    resources: loreTemplate.content.resources,
    locations: loreTemplate.content.regions
  });
  assert.equal(dihtbeirComposed.offers.some((row) => row.resourceId === "crystal-active"), false, "Dihtbeir restrict rule must block crystal-active inbound");
  assert.equal(dihtbeirComposed.outboundOffers.some((row) => row.resourceId === "crystal-active"), false, "Dihtbeir restrict rule must block crystal-active outbound");
  const builtinResources = new Map(BUILTIN_RESOURCE_DEFS
    .map((row) => normalizeResourceCatalogRow(row))
    .map((row) => [row.id, row]));
  assert.equal(loreTemplateRaw.version, 17, "Air Islands 882 world canon rebuild must carry reproducible pack version 17");
  assert.equal(loreTemplate.install.replaceRaces, true, "full Air Islands pack must request a clean race-catalog installation");
  assert.deepEqual(loreTemplate.content.races.map((row) => row.id), [...CANONICAL_RACE_IDS], "Air Islands pack must ship all 9 canonical races");
  assert.equal(loreTemplate.content.races.find((row) => row.id === "dwarf")?.sexMode, "neutral", "dwarfs must declare neutral sexMode (dwarfiditism)");
  assert.equal(loreTemplate.content.races.find((row) => row.id === "mortar")?.sexMode, "neutral", "mortars must declare neutral sexMode");
  assert.ok(loreTemplateRaw.content.regions.every((row) => !Object.hasOwn(row, "marketProfile") && !Object.hasOwn(row, "marketStatus")), "regenerated Air Islands regions must omit retired marketProfile and marketStatus");
  assert.equal(loreTemplate.content.regions.some((row) => row.value === "kald-prize-port"), false, "invented Kaldvelg prize port must remain removed");
  assert.equal(loreTemplate.content.regions.find((row) => row.value === "sirosten-valdera")?.label, "Вальдера", "new Sirosten junction town Valdera must be present");
  const knownCultures = new Set(CULTURE_NAMES);
  const canonicalRaceSet = new Set(CANONICAL_RACE_IDS);
  for (const country of loreTemplate.content.marketEconomy.countries) {
    const cultureKeys = Object.keys(country.population?.cultures ?? {});
    const raceKeys = Object.keys(country.population?.races ?? {});
    const faithKeys = Object.keys(country.population?.faiths ?? {});
    assert.ok(cultureKeys.length > 0, `${country.id} must define population.cultures`);
    assert.ok(cultureKeys.every((name) => knownCultures.has(name)), `${country.id} population.cultures must only reference valid CULTURE_NAMES`);
    assert.ok(raceKeys.length > 0 && raceKeys.every((id) => canonicalRaceSet.has(id)), `${country.id} must define valid canonical population.races`);
    assert.ok(faithKeys.length > 0, `${country.id} must define population.faiths`);
    assert.ok(country.arrivals.localSharePct + country.arrivals.neighborSharePct <= 100, `${country.id} arrivals shares must not exceed 100%`);
  }
  assert.equal(rawEconomy.conditions.length, 17, "Air Islands pack must carry the 17 canonical non-overlapping market conditions");
  assert.equal(rawEconomy.conditions.some((row) => ["bombed-contested", "resource-scarcity"].includes(row.id)), false, "retired conditions must not survive in the regenerated pack");
  assert.ok(rawEconomy.conditions.find((row) => row.id === "blockaded")?.demandFactor > 1.2, "blockaded condition must preserve high import demand");
  assert.ok(rawEconomy.conditions.find((row) => row.id === "sealed-borders")?.demandFactor <= 0.1, "sealed-borders condition must suppress buy-side demand");
  assert.ok(["good-harvest", "poor-harvest", "war-mobilization", "reconstruction"].every((id) => (rawEconomy.conditions.find((row) => row.id === id)?.rules?.length ?? 0) > 0), "targeted campaign conditions must carry selective rules");
  assert.equal(loreTemplate.content.regions.find((row) => row.value === "novand-alberve")?.marketConditionId, "ruined", "Alberve must use canonical ruined instead of retired bombed-contested");
  assert.ok(loreTemplate.content.regions.filter((row) => !row.marketConditionId).length >= 45, "non-exception locations must inherit their country condition instead of duplicating it");
  assert.ok(rawResources.every((row) => row.unit === "ед."), "prepared resources must use only abstract units");
  assert.ok(rawResources.every((row) => Number.isInteger(row.basePriceCopper) && row.basePriceCopper >= 0), "every prepared resource must own an integer canonical price");
  assert.equal(rawResources.length, ECONOMY_RESOURCE_CATALOG_SIZE - 1, "the pack contains all canonical goods and excludes system money");
  for (const resourceId of ["fuel-solid", "copper", "gold", "silver"]) {
    const packed = rawResources.find((row) => row.id === resourceId);
    const builtin = builtinResources.get(resourceId);
    assert.ok(packed && builtin, `${resourceId} must remain available in both the built-in and lore catalogs`);
    assert.equal(packed.basePriceCopper, builtin.basePriceCopper, `${resourceId} must keep the single built-in canonical price when the lore pack is regenerated`);
    assert.equal(packed.loadPoints, builtin.loadPoints, `${resourceId} must keep the single built-in load definition`);
  }
  assert.ok(rawResources.every((row) => Number.isInteger(row.loadPoints) && row.loadPoints >= 0), "every prepared resource must own integer quarter-load points");
  assert.ok(rawResources.every((row) => row.categoryTag === (builtinResources.get(row.id)?.categoryTag ?? String(row.materialGroups?.[0] ?? ""))), "categoryTag must preserve the built-in owner or the first legacy material group");
  assert.ok(rawResources.every((row) => Number.isInteger(row.marketAccessDifficulty) && row.marketAccessDifficulty >= 0), "every prepared resource must retain explicit URS difficulty");
  assert.ok(rawResources.every((row) => typeof row.noAutoConsume === "boolean" && Number.isInteger(row.shelfLifeQd) && row.shelfLifeQd >= 0), "resource consumption and shelf-life fields must be explicit canonical data");
  assert.ok(rawResources.every((row) => typeof row.foodEdible === "boolean" && typeof row.foodType === "string"), "prepared food flags must be explicit instead of inferred from keywords");
  const preparedFoodTypes = new Map([
    ["bread", "grain"], ["food-grain", "grain"], ["food-protein", "protein"], ["food-dairy", "dairy"],
    ["food-fruit", "fruit"], ["food-vegetables", "vegetable"], ["preserved-meat", "protein"], ["aged-cheese", "dairy"], ["dried-fruit", "fruit"],
    ["canned-protein", "protein"], ["canned-fruit", "fruit"], ["canned-vegetables", "vegetable"]
  ]);
  const expectedPreparedFoods = rawResources.filter((row) => preparedFoodTypes.has(row.id)).map((row) => [row.id, preparedFoodTypes.get(row.id)]).sort();
  const actualPreparedFoods = rawResources.filter((row) => row.foodEdible).map((row) => [row.id, row.foodType]).sort();
  assert.deepEqual(actualPreparedFoods, expectedPreparedFoods, "only explicitly prepared ration resources may auto-feed inhabitants");
  assert.equal(rawResources.find((row) => row.id === "eggs")?.foodEdible, false, "raw eggs must require preparation");
  assert.ok(rawResources.filter((row) => row.categoryTag === "alcohol").every((row) => !row.foodEdible), "alcohol must not become a settlement ration");
  assert.ok(rawResources.every((row) => row.contentVersion === loreTemplateRaw.version), "resource entry versions must match the regenerated pack root");
  assert.ok(rawOffers.every((row) => row.unit === "ед."), "every prepared market offer must use the abstract unit");
  assert.ok(rawOffers.every((row) => !/(?:кг|литр|лист|комплект|короб|ящик|шт\.)/iu.test(String(row.priceBasis ?? ""))), "price rationales must not reintroduce physical package sizes");
  const rawBaseOffers = rawEconomy.baseOffers ?? [];
  const rawLayerOffers = [
    ...(rawEconomy.countries ?? []).flatMap((row) => row.offers ?? []),
    ...(rawEconomy.specialties ?? []).flatMap((row) => row.offers ?? [])
  ];
  const legacyOfferFields = (row) => ["basePriceCopper", "priceCopper", "load", "weight", "loadPoints"].some((key) => Object.hasOwn(row, key));
  assert.ok(rawBaseOffers.filter((row) => row.sourceType !== "item").every((row) => !legacyOfferFields(row) && !Object.hasOwn(row, "priceOverrideCopper") && !Object.hasOwn(row, "loadOverridePoints")), "resource-backed base offers must inherit both canonical price and load");
  assert.ok(rawBaseOffers.every((row) => Number.isInteger(row.baseDemand) && row.baseDemand >= 0), "every base offer must persist an independent integer buy-side demand pool");
  assert.ok(rawBaseOffers.every((row) => Number(row.priceFactor) > 0), "base offers must retain an explicit multiplicative price factor");
  assert.ok(rawLayerOffers.every((row) => !legacyOfferFields(row)), "country and specialty offers must not duplicate legacy price or load fields");
  assert.ok(rawLayerOffers.some((row) => Object.hasOwn(row, "priceOverrideCopper")), "country-specific price deviations must remain explicit overrides");
  assert.ok(rawLayerOffers.filter((row) => row.sourceType !== "item").every((row) => !Object.hasOwn(row, "loadOverridePoints")), "resource offer packaging must never override canonical catalog load");
  const canonicalResources = new Map([
    ...BUILTIN_RESOURCE_DEFS.map((row) => normalizeResourceCatalogRow(row)),
    ...rawResources.map((row) => normalizeResourceCatalogRow(row))
  ].map((row) => [row.id, row]));
  for (const offer of rawLayerOffers) {
    if (offer.sourceType === "item") {
      assert.ok(Number.isInteger(offer.priceOverrideCopper) && Number.isInteger(offer.loadOverridePoints), "item offers must retain their own required price and load overrides");
      continue;
    }
    const resource = canonicalResources.get(offer.resourceId);
    assert.ok(resource, `prepared offer ${offer.id} must resolve its canonical resource economics`);
    if (Object.hasOwn(offer, "priceOverrideCopper")) {
      assert.ok(Number.isInteger(offer.priceOverrideCopper) && offer.priceOverrideCopper !== resource.basePriceCopper, `price override ${offer.id} must be an actual deviation from the resource catalog`);
    }
  }
  const preparedSizeIds = new Set(loreTemplate.content.marketEconomy.sizeProfiles.map((row) => row.id));
  assert.ok(loreTemplate.content.regions.every((row) => preparedSizeIds.has(row.marketSizeId)), "every prepared location must use a real market-size profile");
  assert.equal(loreTemplate.content.marketEconomy.countries.length, 16, "Air Islands template must exclude inaccessible Pai Orgul from trade");
  assert.equal(loreTemplate.content.marketEconomy.countries.some((row) => row.id === "pai-orgul"), false, "Pai Orgul must not survive as a purchasable country market");
  assert.ok(loreTemplate.content.marketEconomy.organizations.length >= 20, "Air Islands template must provide a broad editable seller, buyer and carrier layer");
  const novand = loreTemplate.content.marketEconomy.countries.find((row) => row.id === "novand");
  assert.equal(novand.conditionId, "systemic-collapse", "882 Novand collapse must be editable pack data, not engine hardcode");
  const alberve = loreTemplate.content.regions.find((row) => row.value === "novand-alberve");
  const riud = loreTemplate.content.regions.find((row) => row.value === "novand-riud");
  const aulater = loreTemplate.content.regions.find((row) => row.value === "novand-aulater");
  assert.equal(alberve.countryId, "novand");
  assert.equal(riud.countryId, "novand");
  assert.equal(aulater.countryId, "novand");
  assert.ok(riud.marketSpecialtyIds.includes("crystal-shipyard"));
  assert.ok(aulater.marketSpecialtyIds.includes("coastal-fishery"));
  const totalPackRoutes = loreTemplate.content.regions.reduce((sum, row) => sum + row.marketLinks.length, 0);
  assert.equal(totalPackRoutes, 115, "Air Islands v17 must ship all 115 curated trade routes");
  {
    const regionMap = new Map(loreTemplate.content.regions.map((row) => [row.value, row]));
    const adj = new Map(loreTemplate.content.regions.map((row) => [row.value, []]));
    let parallelAirRoutes = 0;
    for (const region of loreTemplate.content.regions) {
      for (const link of region.marketLinks) {
        const target = regionMap.get(link.regionId);
        assert.ok(target, `route ${region.value} -> ${link.regionId} must target an existing location`);
        assert.equal(link.distanceMode, "scaled", `route ${region.value} -> ${link.regionId} must use map-calibrated scaled distance`);
        assert.ok(link.distanceKm > 0, `route ${region.value} -> ${link.regionId} must carry positive distanceKm`);
        for (const mode of link.modes) {
          assert.ok(region.marketTransportModes.includes(mode) && target.marketTransportModes.includes(mode),
            `route ${region.value} -> ${link.regionId} mode ${mode} must be enabled on both endpoints`);
        }
        if (link.routeId === "air") parallelAirRoutes += 1;
        adj.get(region.value).push(target.value);
        adj.get(target.value).push(region.value);
      }
    }
    assert.equal(parallelAirRoutes, 3, "parallel overland + coastal airship route pairs must retain distinct routeIds");
    const visited = new Set([loreTemplate.content.regions[0].value]);
    const queue = [loreTemplate.content.regions[0].value];
    while (queue.length) {
      const current = queue.shift();
      for (const next of adj.get(current) ?? []) {
        if (!visited.has(next)) { visited.add(next); queue.push(next); }
      }
    }
    assert.equal(visited.size, loreTemplate.content.regions.length, "all 68 trade centers must form one connected trade network");
  }
  assert.equal(loreTemplate.content.marketEconomy.organizations.length, 28, "Air Islands v17 must ship all 5 supranational and 23 regional organizations");
  assert.equal(loreTemplate.content.marketEconomy.organizations.find((row) => row.id === "collector-shops")?.visibility, "public", "Collector must be public");
  assert.equal(loreTemplate.content.marketEconomy.organizations.find((row) => row.id === "inferno-caravans")?.visibility, "gm", "Inferno Caravans must stay GM-only");
  assert.equal(loreTemplate.content.marketRouteMap.worldWidth, 5000, "the bundled map must keep its native image width");
  assert.equal(loreTemplate.content.marketRouteMap.calibration.distanceKm, 600, "the printed scale bar must survive pack normalization");
  assert.ok(Math.abs(loreTemplate.content.marketRouteMap.kmPerPixel - (600 / 874)) < 1e-9, "route distances must use the calibrated map scale");
  const sagekiLocations = loreTemplate.content.regions.filter((row) => row.countryId === "royu-sageki");
  assert.ok(sagekiLocations.length > 0 && sagekiLocations.every((row) => !row.marketEnabled), "closed Sageki markets must remain visible but unavailable as editable data");
  const freeTradeLeague = loreTemplate.content.marketEconomy.organizations.find((row) => row.id === "free-trade-league");
  assert.equal(freeTradeLeague.merchant.enabled, true);
  assert.equal(freeTradeLeague.buyer.enabled, true);
  assert.equal(freeTradeLeague.carrier.enabled, true);
  assert.ok(freeTradeLeague.carrier.modes.includes("airship"));
  for (const role of ["merchant", "buyer", "carrier"]) {
    const shareTotals = new Map();
    for (const organization of loreTemplate.content.marketEconomy.organizations) {
      for (const presence of organization[role].countryShares) shareTotals.set(presence.countryId, (shareTotals.get(presence.countryId) ?? 0) + presence.sharePct);
    }
    assert.ok([...shareTotals.values()].every((total) => total <= 82.1), `${role} shares must leave room for independent providers`);
  }
  const libraryPath = path.join(root, "examples/content-packs/air-islands-materials-and-country-markets.json");
  const libraryRaw = JSON.parse(readFileSync(libraryPath, "utf8"));
  const library = normalizeContentPack(libraryRaw);
  for (const pack of [libraryRaw, loreTemplateRaw]) {
    for (const [species, tier, stock] of [["cattle", "specialized", 10], ["horses", "specialized", 8],
      ["pigs", "ordinary", 18], ["sheep", "ordinary", 24], ["goats", "ordinary", 24],
      ["poultry", "common", 48], ["rabbits", "common", 48]]) {
      const offer = pack.content.marketEconomy.baseOffers.find((row) => row.resourceId === `live-${species}`);
      assert.deepEqual([offer.ubiquity, offer.baseStock, offer.baseDemand], [tier, stock, stock], species);
    }
  }
  const sangrenLocation = loreTemplate.content.regions.find((row) => row.countryId === "sangren");
  const sangrenComposed = composeMarketLocation({
    location: sangrenLocation,
    economy: loreTemplate.content.marketEconomy,
    resources: loreTemplate.content.resources,
    locations: loreTemplate.content.regions
  });
  const sangrenHorses = sangrenComposed.offers.find((row) => row.resourceId === "live-horses");
  assert.equal(sangrenHorses?.id, "market-live-horses",
    "country rule tags must not materialize live-horses with a synthetic generated offer");
  assert.ok(sangrenHorses.baseStock > 0 && sangrenHorses.baseStock < 60,
    "Sangren live-horses stock must scale from species baseStock 8, not materialized 36");
  assert.equal(libraryRaw.version, loreTemplateRaw.version, "the materials library and full network must share one generator version");
  assert.deepEqual(libraryRaw.content.resources, loreTemplateRaw.content.resources, "both generated packs must carry the same canonical resource catalog");
  assert.deepEqual(library.content.races.map((row) => row.id), [...CANONICAL_RACE_IDS], "materials library must carry all 9 canonical races");
  assert.equal(library.content.banks.length, 6, "materials library must carry all 6 lore banks");
  assert.equal(library.content.resources.length, ECONOMY_RESOURCE_CATALOG_SIZE - 1, "material library must provide every canonical good and omit system money");
  assert.equal(library.content.marketEconomy.countries.length, 16, "country library must provide one editable character per accessible state");
  assert.equal(new Set(library.content.marketEconomy.countries.map((row) => row.id)).size, 16, "country market characters must have unique state IDs");
  assert.ok(library.content.marketEconomy.countries.every((row) => row.active), "country-market templates must be usable immediately after import");
  const availableResourceIds = new Set([...BUILTIN_RESOURCE_DEFS, ...library.content.resources].map((row) => row.id));
  assert.ok(library.content.marketEconomy.countries.every((country) => country.offers.every((offer) => availableResourceIds.has(offer.resourceId))), "every country offer must resolve to a built-in or importable resource");
  assert.ok(library.content.marketEconomy.countries.every((country) => country.offers.every((offer) => offer.priceBasis && offer.historicalSource && offer.availabilityNotes)), "every prepared offer must retain an auditable price and availability rationale");
  const sequentialData = dataFixture();
  const libraryPlan = planContentPackImport({ data: sequentialData, holdingId: "holding-1", rawPack: JSON.parse(readFileSync(libraryPath, "utf8")) });
  assert.equal(applyContentPackImport({ data: sequentialData, plan: libraryPlan }).ok, true);
  const networkAfterLibrary = planContentPackImport({ data: sequentialData, holdingId: "holding-1", rawPack: JSON.parse(readFileSync(loreTemplatePath, "utf8")) });
  assert.equal(networkAfterLibrary.counts.conflict, 0, "the full network pack must upgrade the smaller materials/countries pack without duplicate-country conflicts");
  assert.ok(networkAfterLibrary.changes.some((row) => row.resetScope === "market" && row.status === "remove"), "full network preview must disclose its clean-install reset");
  assert.ok(networkAfterLibrary.changes.some((row) => row.resetScope === "resources" && row.status === "remove"), "full network preview must disclose its clean material-catalog reset");
  assert.ok(networkAfterLibrary.changes.some((row) => row.kind === "market.countries" && row.status === "add"), "all national profiles must be reinstalled after the reset");
  assert.ok(networkAfterLibrary.changes.some((row) => row.kind === "market.routeMap" && row.status === "add"), "full network must install its calibrated route map");

  const retirementData = dataFixture();
  retirementData.catalog.resources.push({ id: "user-kept-resource", label: "Пользовательский ресурс", unit: "ед." });
  retirementData.catalog.eventRegions.push({ value: "old-location", label: "Старая локация", marketLinks: [{ regionId: "another-old-location", distanceKm: 100, modes: ["caravan"] }] });
  retirementData.catalog.marketRouteMap = { background: "old-map.webp", worldWidth: 800, worldHeight: 600 };
  retirementData.catalog.marketEconomy = { countries: [{ id: "old-country", label: "Старая страна" }], organizations: [{ id: "old-company", label: "Старая компания" }], baseOffers: [{ id: "old-offer", resourceId: "wood" }], specialties: [{ id: "old-specialty", label: "Старая отрасль" }] };
  const retirementPlan = planContentPackImport({ data: retirementData, holdingId: "holding-1", rawPack: JSON.parse(readFileSync(loreTemplatePath, "utf8")) });
  assert.ok(retirementPlan.changes.some((row) => row.resetScope === "market"), "clean install must be represented by a dedicated preview row");
  assert.equal(applyContentPackImport({ data: retirementData, plan: retirementPlan }).ok, true);
  assert.equal(retirementData.catalog.eventRegions.length, 68, "clean install must replace every old location with the prepared set");
  assert.equal(retirementData.catalog.eventRegions.reduce((sum, row) => sum + row.marketLinks.length, 0), 115, "clean install must replace old links with the 115 prepared trade routes");
  assert.equal(retirementData.catalog.marketEconomy.countries.length, 16, "clean install must replace the country layer");
  assert.equal(retirementData.catalog.marketEconomy.organizations.length, 28, "clean install must replace seller, buyer and carrier companies");
  assert.equal(retirementData.catalog.banks.length, 6, "clean install must install all 6 canonical lore banks");
  assert.equal(retirementData.catalog.marketEconomy.baseOffers.length, ECONOMY_RESOURCE_CATALOG_SIZE - 1, "clean install must install one base offer per canonical good");
  assert.equal(retirementData.catalog.marketEconomy.specialties.length, 135, "clean install must install the complete specialty catalog");
  assert.equal(retirementData.catalog.resources.length, ECONOMY_RESOURCE_CATALOG_SIZE - 1, "clean material import must replace the experimental user catalog with the canonical goods");
  assert.ok(!retirementData.catalog.resources.some((row) => row.id === "user-kept-resource"), "the disclosed clean material reset must remove previous user rows");
  assert.ok(retirementData.catalog.resources.every((row) => Number.isInteger(row.marketAccessDifficulty)), "every clean-import material must retain its assigned URS difficulty");
  assert.equal(retirementData.catalog.marketRouteMap.calibration.distanceKm, 600, "route-map singleton must be applied together with the network");
  const importedAulater = retirementData.catalog.eventRegions.find((row) => row.value === "novand-aulater");
  const composedAulater = composeMarketLocation({
    location: importedAulater,
    economy: retirementData.catalog.marketEconomy,
    resources: [...BUILTIN_RESOURCE_DEFS, ...retirementData.catalog.resources],
    locations: retirementData.catalog.eventRegions
  });
  assert.ok(composedAulater.offers.length >= 80, "a town with country and local specialties must expose a broad subset of the canonical assortment");
  assert.equal(new Set(composedAulater.offers.map((row) => row.resourceId)).size, composedAulater.offers.length, "market composition must not duplicate consolidated resources");
  assert.ok(composedAulater.offers.some((row) => row.resourceId === "fuel-liquid"), "fishery tags must operate on the consolidated liquid-fuel stock");

  // Fresh-world Air Islands v17 import must succeed out of the box with zero dependency blockers.
  {
    const freshWorld = normalizeSkyholdData(structuredClone(DEFAULT_SKYHOLD_DATA));
    assert.equal(freshWorld.catalog.eventRegions.length, 0, "fresh world must start without legacy stub regions");
    assert.equal(freshWorld.catalog.marketEconomy.countries.length, 0, "fresh world must start without legacy derived countries");
    assert.equal(freshWorld.catalog.races.length, CANONICAL_RACE_IDS.length, "fresh world must initialize the 9 canonical races");
    assert.equal(freshWorld.catalog.banks.length, 0, "fresh world must start without bundled banks until a world pack is installed");
    assert.equal(freshWorld.holdings[0].overview.region, "", "Laputa must start unplaced until a world pack or home point is configured");
    assert.equal(freshWorld.holdings[0].special.ships.list[0].location.regionId, "", "Magnifique must start with an unplaced home regionId");
    const freshPlan = planContentPackImport({ data: freshWorld, holdingId: freshWorld.holdings[0].id, rawPack: loreTemplateRaw });
    assert.ok(freshPlan.changes.some((row) => row.resetScope === "races" && row.status === "remove"), "full world preview must disclose race catalog replacement");
    assert.ok(freshPlan.changes.some((row) => row.resetScope === "banks" && row.status === "remove"), "full world preview must disclose bank catalog replacement");
    const freshApplied = applyContentPackImport({ data: freshWorld, plan: freshPlan });
    assert.equal(freshApplied.ok, true, `fresh world must install Air Islands cleanly without dependency errors: ${freshApplied.message ?? ""}`);
    const afterLoad = normalizeSkyholdData(freshWorld);
    assert.equal(afterLoad.catalog.eventRegions.length, 68);
    assert.equal(afterLoad.catalog.marketEconomy.countries.length, 16);
    assert.equal(afterLoad.catalog.races.length, 9);
    assert.equal(afterLoad.catalog.banks.length, 6);

    // Replacing banks while an active loan/deposit references an existing bank must be blocked safely,
    // while already paid loans and closed deposits must NOT permanently block bank removal.
    const withLoan = structuredClone(afterLoad);
    withLoan.holdings[0].special.banking = { loans: [{ id: "loan-1", bankId: "stl-cash-house", status: "active" }], relationships: {} };
    const wipeBanksPack = {
      schema: CONTENT_PACK_SCHEMA,
      formatVersion: 1,
      id: "wipe-banks-test",
      source: "wipe-banks-test",
      version: 1,
      install: { replaceBanks: true },
      content: { banks: [] }
    };
    const wipeBanksPlan = planContentPackImport({ data: withLoan, holdingId: withLoan.holdings[0].id, rawPack: wipeBanksPack });
    const wipeBanksApplied = applyContentPackImport({ data: withLoan, plan: wipeBanksPlan });
    assert.equal(wipeBanksApplied.ok, false, "replaceBanks must block removing a bank referenced by an active loan");
    assert.ok(wipeBanksApplied.dependencies?.some((dep) => dep.kind === "bank" && dep.id === "stl-cash-house"));

    const withClosedContracts = structuredClone(afterLoad);
    withClosedContracts.holdings[0].special.banking = {
      loans: [{ id: "loan-paid", bankId: "stl-cash-house", status: "paid" }],
      deposits: [{ id: "dep-closed", bankId: "house-campanella", status: "closed" }],
      relationships: {}
    };
    const wipeClosedPlan = planContentPackImport({ data: withClosedContracts, holdingId: withClosedContracts.holdings[0].id, rawPack: wipeBanksPack });
    const wipeClosedApplied = applyContentPackImport({ data: withClosedContracts, plan: wipeClosedPlan });
    assert.equal(wipeClosedApplied.ok, true, "paid loans and closed deposits must not permanently block bank removal");
    assert.equal(withClosedContracts.catalog.banks.length, 0);

    // replaceMarket: true without replaceBanks must NOT suppress independent bank retirements.
    const withRetireBank = structuredClone(afterLoad);
    const retireBankWithMarketReset = {
      schema: CONTENT_PACK_SCHEMA,
      formatVersion: 1,
      id: "market-reset-retire-bank",
      source: "market-reset-retire-bank",
      version: 1,
      install: { replaceMarket: true, replaceBanks: false },
      content: {
        regions: [{ value: "sirosten-nikery", label: "Никерий", countryId: "sirosten" }],
        marketEconomy: {
          countries: [{ id: "sirosten", label: "Сиростьен", conditionId: "stable" }],
          conditions: [{ id: "stable", label: "Стабильно" }],
          sizeProfiles: [{ id: "town", label: "Город" }],
          baseOffers: [],
          specialties: [],
          organizations: []
        },
        retire: [{ kind: "banks", id: "small-change-sarroyo", sources: ["fbl-skyhold.air-islands-trade-template"] }]
      }
    };
    const retireBankPlan = planContentPackImport({ data: withRetireBank, holdingId: withRetireBank.holdings[0].id, rawPack: retireBankWithMarketReset });
    assert.ok(retireBankPlan.changes.some((row) => row.retire && row.kind === "banks" && row.id === "small-change-sarroyo" && row.status === "remove"),
      "replaceMarket must not suppress independent bank retirement entries");
    assert.equal(applyContentPackImport({ data: withRetireBank, plan: retireBankPlan }).ok, true);
    assert.equal(withRetireBank.catalog.banks.some((row) => row.id === "small-change-sarroyo"), false, "retired bank must be removed even when replaceMarket is true");
    assert.equal(afterLoad.holdings[0].overview.region, "", "installing Air Islands must not silently relocate Laputa to eventRegions[0]");
    const novandHolding = { ...afterLoad.holdings[0], overview: { ...afterLoad.holdings[0].overview, region: "novand-alberve" } };
    const facts = eventRequirementFacts(novandHolding, { regionOptions: afterLoad.catalog.eventRegions });
    assert.equal(facts.regions.has("novand-alberve"), true, "location-level event facts must include the holding's city ID");
    assert.equal(facts.regions.has("novand"), true, "location-level event facts must also include the holding's countryId for country-level events");

    // Replacing market with a market-only pack (no demographics) must preserve custom country population & arrivals.
    const targetCountry = afterLoad.catalog.marketEconomy.countries.find((row) => row.id === "sirosten");
    targetCountry.population = { cultures: { "Сиростьен": 99 }, races: { human: 95, elf: 5 }, faiths: { "Ржавый": 100 } };
    targetCountry.arrivals = { localSharePct: 60, neighborSharePct: 30, arrivalWeights: { settlers: 10, workers: 50, refugees: 5, specialists: 25, crew: 10 } };
    const marketOnlyPack = {
      schema: CONTENT_PACK_SCHEMA,
      formatVersion: 1,
      id: "market-only-replace",
      source: "market-only",
      version: 1,
      install: { replaceMarket: true },
      content: {
        regions: [{ value: "sirosten-nikery", label: "Никерий", countryId: "sirosten" }],
        marketEconomy: {
          countries: [{ id: "sirosten", label: "Сиростьен", conditionId: "stable" }],
          conditions: [{ id: "stable", label: "Стабильно" }],
          sizeProfiles: [{ id: "town", label: "Город" }],
          baseOffers: [],
          specialties: [],
          organizations: []
        }
      }
    };
    const marketOnlyPlan = planContentPackImport({ data: afterLoad, holdingId: afterLoad.holdings[0].id, rawPack: marketOnlyPack });
    const marketOnlyApplied = applyContentPackImport({ data: afterLoad, plan: marketOnlyPlan });
    assert.equal(marketOnlyApplied.ok, true);
    const preservedCountry = afterLoad.catalog.marketEconomy.countries.find((row) => row.id === "sirosten");
    assert.deepEqual(preservedCountry.population, { cultures: { "Сиростьен": 99 }, races: { human: 95, elf: 5 }, faiths: { "Ржавый": 100 } }, "replaceMarket without demographics must preserve custom country.population");
    assert.deepEqual(preservedCountry.arrivals, { localSharePct: 60, neighborSharePct: 30, arrivalWeights: { settlers: 10, workers: 50, refugees: 5, specialists: 25, crew: 10 } }, "replaceMarket without demographics must preserve custom country.arrivals");

    // Partial demographics packs must preserve omitted population/arrivals independently, and stable cannot be removed via replaceMarket or retire.
    const popOnlyPack = {
      ...marketOnlyPack,
      id: "pop-only-replace",
      content: {
        ...marketOnlyPack.content,
        marketEconomy: {
          ...marketOnlyPack.content.marketEconomy,
          conditions: [],
          countries: [{ id: "sirosten", label: "Сиростьен", conditionId: "stable", population: { cultures: { "Изуавер": 100 }, races: { human: 100 }, faiths: { "Скепсис": 100 } } }]
        }
      }
    };
    const popOnlyPlan = planContentPackImport({ data: afterLoad, holdingId: afterLoad.holdings[0].id, rawPack: popOnlyPack });
    assert.equal(applyContentPackImport({ data: afterLoad, plan: popOnlyPlan }).ok, true);
    const afterPopOnly = afterLoad.catalog.marketEconomy.countries.find((row) => row.id === "sirosten");
    assert.deepEqual(afterPopOnly.population, { cultures: { "Изуавер": 100 }, races: { human: 100 }, faiths: { "Скепсис": 100 } }, "population-only pack must update population");
    assert.deepEqual(afterPopOnly.arrivals, { localSharePct: 60, neighborSharePct: 30, arrivalWeights: { settlers: 10, workers: 50, refugees: 5, specialists: 25, crew: 10 } }, "population-only pack must independently preserve custom country.arrivals");
    assert.equal(afterLoad.catalog.marketEconomy.conditions.some((row) => row.id === "stable" && row.active), true, "replaceMarket omitting stable must still preserve active canonical stable");

    const arrivalsOnlyPack = {
      ...marketOnlyPack,
      id: "arrivals-only-replace",
      install: { replaceMarket: false },
      content: {
        retire: [{ kind: "market.conditions", id: "stable" }],
        marketEconomy: {
          countries: [{ id: "sirosten", label: "Сиростьен", conditionId: "stable", contentSource: "market-only", contentVersion: 2, arrivals: { localSharePct: 50, neighborSharePct: 40, arrivalWeights: { settlers: 20, workers: 20, refugees: 20, specialists: 20, crew: 20 } } }]
        }
      }
    };
    const arrivalsOnlyPlan = planContentPackImport({ data: afterLoad, holdingId: afterLoad.holdings[0].id, rawPack: arrivalsOnlyPack });
    assert.equal(arrivalsOnlyPlan.changes.some((row) => row.retire && row.id === "stable"), false, "canonical stable must never be retirable by a content pack");
    assert.equal(applyContentPackImport({ data: afterLoad, plan: arrivalsOnlyPlan }).ok, true);
    const afterArrivalsOnly = afterLoad.catalog.marketEconomy.countries.find((row) => row.id === "sirosten");
    assert.deepEqual(afterArrivalsOnly.population, { cultures: { "Изуавер": 100 }, races: { human: 100 }, faiths: { "Скепсис": 100 } }, "arrivals-only update must independently preserve existing country.population");
    assert.equal(afterArrivalsOnly.arrivals.localSharePct, 50, "arrivals-only update must apply new arrivals");
    assert.equal(afterLoad.catalog.marketEconomy.conditions.some((row) => row.id === "stable" && row.active), true, "canonical stable must survive pack retirement attempts");

    // Partial replaceRaces pack must still immediately leave all 6 canonical races normalized in catalog.races.
    const partialRacesPack = {
      schema: CONTENT_PACK_SCHEMA,
      formatVersion: 1,
      id: "partial-races-replace",
      source: "partial-races",
      version: 1,
      install: { replaceRaces: true },
      content: { races: [{ id: "elf", label: "Светлый эльф", countrySharePct: 40, ownFaithWeights: { "Тримунэлия": 100 } }] }
    };
    const partialRacesPlan = planContentPackImport({ data: afterLoad, holdingId: afterLoad.holdings[0].id, rawPack: partialRacesPack });
    assert.equal(applyContentPackImport({ data: afterLoad, plan: partialRacesPlan }).ok, true);
    assert.deepEqual(afterLoad.catalog.races.map((row) => row.id), [...CANONICAL_RACE_IDS], "partial replaceRaces must immediately normalize all 9 canonical races");
    assert.equal(afterLoad.catalog.races.find((row) => row.id === "elf")?.countrySharePct, 40);
  }

  // World canon v17 resident rules, neutral sex, canonical religions, and Seiku name pools.
  {
    assert.equal(raceKeyFromRace("Полуэльф"), "halfElf", "halfElf must match before elf");
    assert.equal(raceKeyFromRace("Эльф", "Сенхедир"), "elf");
    assert.equal(raceKeyFromRace("Полурослик"), "halfling");
    assert.equal(raceKeyFromRace("Мортар"), "mortar");
    assert.equal(ageThresholdsFor("halfElf").max, 85);
    assert.equal(ageThresholdsFor("dwarf").max, 140);
    assert.equal(ageThresholdsFor("mortar").old, 120);
    assert.equal(ageGroupFromAge(10, "Мортар"), "Вз", "mortars never fall into child/young age groups");
    assert.equal(ageGroupFromAge(150, "Мортар"), "Ст");
    assert.equal(normalizeBelief("Стальная Вера (Ржавый)"), "Стальная Вера (Ржавый)");
    assert.equal(normalizeBelief("Стальная Вера (Младой)"), "Стальная Вера (Младой)");
    assert.equal(normalizeBelief("Ржавый"), "Стальная Вера (Ржавый)");
    assert.equal(normalizeBelief("Младой"), "Стальная Вера (Младой)");
    assert.equal(normalizeBelief("Багровая Щука (Янтарная)"), "Багровая Щука (Янтарная)");
    assert.equal(normalizeBelief("Багровая Щука (Андриаты)"), "Багровая Щука (Андриаты)");
    assert.equal(normalizeBelief("Скепсис"), "Критики");
    assert.equal(normalizeBelief("Прочие религии"), "Прочие религии");
    assert.equal(normalizeBelief("Замуд"), "Замуд");
    assert.equal(normalizeBelief("Отступники Андриатов"), "Отступники Андриатов", "custom belief must not be rewritten by substring match");
    assert.equal(normalizeBelief("Противники Тримунэлии"), "Противники Тримунэлии", "custom belief must not be rewritten by substring match");
    assert.equal(normalizeBelief("Реформированное Фаэлиранство"), "Реформированное Фаэлиранство", "custom belief must not be rewritten by substring match");
    assert.equal(normalizeBelief("Народные святыни"), "Народные святыни", "historical distinct belief labels must survive normalization intact");
    assert.equal(normalizeBelief("Культ предков"), "Культ предков", "historical distinct belief labels must survive normalization intact");
    assert.equal(normalizeBelief("constructor"), "constructor", "Object.prototype property names must not match belief aliases");
    assert.equal(normalizeBelief("__proto__"), "__proto__", "__proto__ must not match belief aliases");
    const savedHalfElf = { id: "saved-half-elf", race: "Полуэльф", age: 120 };
    normalizePerson(savedHalfElf);
    assert.equal(savedHalfElf.age, 120, "normalizePerson must not silently truncate saved half-elf ages on read");
    assert.equal(savedHalfElf.ageGroup, "Ст", "saved 120-year-old half-elf must resolve to elder group");
    const beliefSelectOptions = ResidentDomain._beliefOptions("Своя секта");
    for (const belief of CANONICAL_BELIEFS) {
      assert.ok(beliefSelectOptions.some((opt) => opt.value === belief), `resident editor must offer canonical belief ${belief}`);
    }
    assert.ok(beliefSelectOptions.some((opt) => opt.value === "Своя секта" && opt.selected), "resident editor must preserve custom selected belief");
    assert.ok(CULTURE_PROFILES["Ройу Сагеки"].surnames.includes("Мацукари"), "Royu Sageki must use Japanese names/surnames");
    assert.ok(CULTURE_PROFILES["Сарройо"].surnames.includes("Ван"), "Sarroyo must use Chinese names/surnames");
    const withSeededRandom = (seed, fn) => {
      let state = seed >>> 0;
      const original = Math.random;
      Math.random = () => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state / 0x100000000;
      };
      try { return fn(); }
      finally { Math.random = original; }
    };
    withSeededRandom(0x51a7c0de, () => {
      const tiriborSample = [];
      for (let i = 0; i < 6; i += 1) tiriborSample.push(...generateResidents({ quantity: 20, culture: "Тиробор" }));
      const dwarfs = tiriborSample.filter((person) => person.race === "Дварф");
      assert.ok(dwarfs.length > 0, "Tiribor generation must produce dwarfs");
      assert.ok(dwarfs.every((person) => person.sex === "Н"), "generated dwarfs must use neutral sex Н");
      // Verify ageMode: "adults" never produces old (Ст) or child (Ре) mortars.
      const savedWeights = CULTURE_PROFILES["Флеченранд"].raceWeights;
      try {
        CULTURE_PROFILES["Флеченранд"].raceWeights = { mortar: 100 };
        const adultMortars = generateResidents({ quantity: 20, culture: "Флеченранд", ageMode: "adults" });
        assert.ok(adultMortars.every((person) => person.race === "Мортар" && person.sex === "Н" && person.ageGroup === "Вз"),
          "ageMode 'adults' must produce only adult (Вз) neutral-sex mortars");
      } finally {
        CULTURE_PROFILES["Флеченранд"].raceWeights = savedWeights;
      }
    });
  }

  const data = dataFixture();
  const plan = planContentPackImport({ data, holdingId: "holding-1", rawPack: versionTwo });
  assert.equal(plan.counts.update, 1, "newer entry from the same source must be an update");
  assert.equal(plan.counts.conflict, 1, "an installed row without source metadata must require an explicit conflict choice");
  assert.equal(plan.counts.add, 5, "new resource, event, country, organization and doctrine must be additions");
  assert.equal(plan.baseRevision, 5, "import preview must capture the current revision");

  const applied = applyContentPackImport({ data, plan, resolutions: {} });
  assert.equal(applied.ok, true, "current preview must apply");
  assert.equal(applied.count, 6, "safe default must apply additions and updates while preserving conflicts");
  assert.equal(data.catalog.eventRegions[0].label, "Локальный регион", "safe conflict default must preserve the installed row");
  assert.equal(data.catalog.buildings[0].contentVersion, 2, "same-source newer building must replace the old version");
  assert.equal(data.catalog.resources[0].id, "example-cloud-fiber", "resource content must be stored in the world catalog");
  assert.ok(data.holdings[0].gm.eventTables.general.rows.some((row) => row.id === "example-favorable-wind"), "event content must target the selected holding");
  assert.equal(data.catalog.combatDoctrines[0].id, "example-wind-screen", "doctrine content must be stored in the catalog");
  assert.equal(data.catalog.markets.length, 0, "legacy provider markets must never be restored by content packs");
  assert.equal(data.catalog.marketEconomy.countries[0].id, "example-high-winds", "country-market content must be stored in the layered economy");
  assert.equal(data.catalog.marketEconomy.organizations[0].id, "example-wind-guild", "provider organizations must be stored independently from locations");
  const renormalized = normalizeSkyholdData(data);
  assert.equal(renormalized.catalog.resources[0].contentSource, pack.source, "resource pack provenance must survive full world normalization");
  assert.equal(renormalized.catalog.markets.length, 0, "full normalization must keep the retired legacy market catalog empty");
  assert.equal(renormalized.catalog.marketEconomy.countries[0].contentSource, pack.source, "country-market pack provenance must survive full world normalization");

  const staleData = dataFixture();
  const stalePlan = planContentPackImport({ data: staleData, holdingId: "holding-1", rawPack: versionTwo });
  staleData.meta.revision += 1;
  assert.equal(applyContentPackImport({ data: staleData, plan: stalePlan }).stale, true, "import apply must reject a stale preview");

  const replaceData = dataFixture();
  const replacePlan = planContentPackImport({ data: replaceData, holdingId: "holding-1", rawPack: versionTwo });
  const regionConflict = replacePlan.changes.find((row) => row.kind === "regions");
  const replaced = applyContentPackImport({ data: replaceData, plan: replacePlan, resolutions: { [regionConflict.key]: "incoming" } });
  assert.equal(replaced.ok, true, "explicit incoming conflict choice must apply");
  assert.equal(replaceData.catalog.eventRegions[0].contentSource, pack.source, "resolved conflict must retain source metadata for future upgrades");
  assert.equal(replaceData.catalog.eventRegions[0].marketDeliveryFactor, 1.25, "resolved region conflict must retain market metadata");

  const poultryData = dataFixture();
  const poultryPack = {
    schema: CONTENT_PACK_SCHEMA,
    formatVersion: 1,
    id: "poultry-cohort-idempotency",
    source: "poultry-pack",
    version: 1,
    content: {
      buildings: [{
        id: "poultry-coop",
        name: "Птичник",
        labor: { version: 2, capacityQd: 10 },
        production: {
          version: 2,
          operations: [{
            id: "coop",
            kind: "livestock",
            speciesId: "poultry",
            herd: {
              adults: 2,
              young: ["a", "a+", "a+0", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"].map((id) => ({ id, qty: 1, ageQd: 0 }))
            }
          }]
        }
      }]
    }
  };
  const poultryPlan = planContentPackImport({ data: poultryData, holdingId: "holding-1", rawPack: poultryPack });
  const poultryApplied = applyContentPackImport({ data: poultryData, plan: poultryPlan });
  assert.equal(poultryApplied.ok, true, "idempotent livestock cohort normalization must allow Preview -> Apply without hash drift");

  // CodeRabbit PR #39 R2 regression: enforce 500-row limits for buildings and resources before validation/apply (no silent truncation)
  const makeBuildingRow = (index, extra = {}) => ({
    id: `pack-bld-${index}`,
    name: `Постройка ${index}`,
    labor: { version: 2, capacityQd: 0 },
    production: { version: 2, operations: [] },
    ...extra
  });
  const makeResourceRow = (index) => ({ id: `pack-res-${index}`, label: `Ресурс ${index}`, category: "materials", unitLoad: 1, basePriceCopper: 1 });
  const limitPackBase = { schema: CONTENT_PACK_SCHEMA, formatVersion: 1, id: "limit-check", source: "limit-pack", version: 1 };

  const ok500Buildings = { ...limitPackBase, content: { buildings: Array.from({ length: 500 }, (_, i) => makeBuildingRow(i)) } };
  assert.equal(planContentPackImport({ data: dataFixture(), holdingId: "holding-1", rawPack: ok500Buildings }).counts.add, 500, "exactly 500 buildings must be accepted");

  const over500Buildings = {
    ...limitPackBase,
    content: {
      buildings: Array.from({ length: 501 }, (_, i) => makeBuildingRow(i, i === 0 ? { requiredBuildingIds: ["pack-bld-500"] } : {}))
    }
  };
  assert.throws(() => planContentPackImport({ data: dataFixture(), holdingId: "holding-1", rawPack: over500Buildings }), /maximum of 500 buildings/i, "501 buildings must fail explicitly at Preview instead of truncating");

  const ok500Resources = { ...limitPackBase, content: { resources: Array.from({ length: 500 }, (_, i) => makeResourceRow(i)) } };
  assert.equal(planContentPackImport({ data: dataFixture(), holdingId: "holding-1", rawPack: ok500Resources }).counts.add, 500, "exactly 500 resources without buildings must be accepted");

  const over500ResourcesOnly = { ...limitPackBase, content: { resources: Array.from({ length: 501 }, (_, i) => makeResourceRow(i)) } };
  assert.throws(() => planContentPackImport({ data: dataFixture(), holdingId: "holding-1", rawPack: over500ResourcesOnly }), /maximum of 500 resources/i, "501 resources without buildings must fail explicitly at Preview");

  const over500ResourcesWithRef = {
    ...limitPackBase,
    content: {
      resources: Array.from({ length: 501 }, (_, i) => makeResourceRow(i)),
      buildings: [makeBuildingRow(0, {
        production: {
          version: 2,
          operations: [{ id: "op", kind: "craft", recipe: { inputs: [], fuel: [], outputs: [{ resourceId: "pack-res-500", qty: 1 }], workQdTotal: 1 } }]
        }
      })]
    }
  };
  assert.throws(() => planContentPackImport({ data: dataFixture(), holdingId: "holding-1", rawPack: over500ResourcesWithRef }), /maximum of 500 resources/i, "501 resources referenced by a building must fail explicitly at Preview");

  const applyGuardData = dataFixture();
  const applyGuardBefore = JSON.stringify(applyGuardData);
  const forgedApply = applyContentPackImport({
    data: applyGuardData,
    plan: { baseRevision: applyGuardData.meta.revision, holdingId: "holding-1", pack: over500Buildings, changes: [] }
  });
  assert.equal(forgedApply.ok, false, "Apply must also reject an independently supplied oversized pack");
  assert.equal(JSON.stringify(applyGuardData), applyGuardBefore, "rejected oversized Apply must not mutate world data");

  // CodeRabbit PR #39 R3 regression: string "false" for install.replaceResources must match normalizer semantics (=== true)
  const strFalseData = dataFixture();
  strFalseData.catalog.resources.push({ id: "installed-custom-ore", label: "Руда", category: "materials", unitLoad: 1, basePriceCopper: 3 });
  const strFalsePack = {
    ...limitPackBase,
    id: "replace-resources-string-false",
    install: { replaceResources: "false" },
    content: {
      buildings: [makeBuildingRow(0, {
        production: {
          version: 2,
          operations: [{ id: "smelt", kind: "craft", recipe: { inputs: [{ resourceId: "installed-custom-ore", qty: 1 }], fuel: [], outputs: [{ resourceId: "wood", qty: 1 }], workQdTotal: 1 } }]
        }
      })]
    }
  };
  assert.equal(planContentPackImport({ data: strFalseData, holdingId: "holding-1", rawPack: strFalsePack }).counts.add, 1,
    "non-boolean replaceResources='false' must preserve existing world resources during Preview validation");

  const importer = readFileSync(path.join(root, "scripts/apps/editors/content-pack-importer.js"), "utf8");
  const template = readFileSync(path.join(root, "templates/content-pack-importer.hbs"), "utf8");
  assert.match(importer, /planContentPackImport\(/, "importer must build a preview before apply");
  assert.match(importer, /applyContentPackImport\(/, "importer must use the canonical apply operation");
  assert.match(importer, /result\?\.stale/, "importer must refresh a stale plan instead of forcing it");
  assert.match(importer, /Неподдерживаемая схема набора данных/, "importer UI must localize unsupported content pack schema errors");
  assert.match(template, /data-content-pack-resolution/, "conflicts must have an explicit per-row resolution control");
  assert.match(template, /Очистятся каталоги:/, "clean-install preview must explain which catalogs reset and what stays untouched");
  assert.match(template, /type="file"[^>]+accept="application\/json,\.json"/, "content pack UI must accept local JSON files");
  assert.equal(
    contentPackDependencyLabel({ holdings: [{ name: "Крепость" }] }, "holdings.0.overview.region"),
    "«Крепость» → Обзор → Регион",
    "clean-install region blocker must format readable holding and field guidance"
  );
  const labelFixture = {
    holdings: [{
      name: "Крепость",
      gm: {
        eventTables: {
          general: { rows: [{
            title: "Торговый караван",
            requirements: { rules: [{ type: "region", value: "old-region" }] },
            boosts: { rules: [{ type: "season", value: "winter" }, { type: "morale", value: 1 }, { type: "region", value: "old-region" }] }
          }] },
          external: { rows: [{ title: "Посол" }] }
        }
      }
    }],
    catalog: {
      eventRegions: [{ label: "Столица" }],
      marketEconomy: { countries: [{ name: "Королевство" }] }
    }
  };
  assert.equal(
    contentPackDependencyLabel(labelFixture, "holdings.0.gm.eventTables.general.rows.0.regions"),
    "«Крепость» → Общие события → «Торговый караван» → Регионы"
  );
  assert.equal(
    contentPackDependencyLabel(labelFixture, "holdings.0.gm.eventTables.general.rows.0.boosts.rules.2.value"),
    "«Крепость» → Общие события → «Торговый караван» → Повышение шанса (регион)"
  );
  assert.equal(
    contentPackDependencyLabel(labelFixture, "holdings.0.gm.eventTables.general.rows.0.requirements.rules.0.value"),
    "«Крепость» → Общие события → «Торговый караван» → Условие (регион)"
  );
  assert.equal(
    contentPackDependencyLabel(labelFixture, "holdings.0.gm.eventTables.general.rows.0.effects.0.resourceId"),
    "«Крепость» → Общие события → «Торговый караван» → Эффект #1 → Материал"
  );
  assert.equal(
    contentPackDependencyLabel(labelFixture, "holdings.0.gm.eventTables.external.rows.0.region"),
    "«Крепость» → Внешние события → «Посол» → Регион"
  );
  assert.equal(
    contentPackDependencyLabel(labelFixture, "catalog.eventRegions.0.countryId"),
    "Каталог регионов → «Столица» → Государство"
  );
  assert.equal(
    contentPackDependencyLabel(labelFixture, "catalog.marketEconomy.countries.0.specialtyIds"),
    "Экономика рынков → Государства → «Королевство» → specialtyIds"
  );
  assert.equal(
    contentPackDependencyLabel(labelFixture, "unknown.raw.path"),
    "unknown.raw.path",
    "unknown paths preserve raw diagnostic text"
  );
  assert.match(importer, /WindowFrameMixin/, "content pack importer must use WindowFrameMixin to stay above the manager");
  assert.match(importer, /focusApplicationContent\(/, "content pack importer must focus and raise its frame on open");
  assert.match(readFileSync(path.join(root, "scripts/data/content-packs.js"), "utf8"),
    /contentPackDependencyLabel\(draft,\s*row\.path\)/,
    "dependency labels must resolve indices against draft rather than pre-edit data");
}

async function checkImporterErrors() {
  globalThis.foundry = { applications: { api: { ApplicationV2: class {}, HandlebarsApplicationMixin: (Base) => Base } } };
  globalThis.game = { user: { isGM: true } };
  const { SkyholdContentPackImporter } = await import("../apps/editors/content-pack-importer.js");
  const importer = new SkyholdContentPackImporter();
  importer.requestRender = () => {};
  const buildingError = "FBL Skyhold | Invalid building id: Unsupported content pack schema-123";
  const originalError = console.error;
  try {
    console.error = () => {};
    for (const [message, expected] of [
      ["FBL Skyhold | Unsupported content pack schema: other", "Неподдерживаемая схема набора данных. Выберите файл набора для этой версии модуля."],
      [buildingError, buildingError]
    ]) {
      importer._preparePlan = () => { throw new Error(message); };
      await importer._onFileChange({ currentTarget: { files: [{ text: async () => "{}" }] } });
      assert.equal(importer.error, expected);
    }
  } finally {
    console.error = originalError;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkContentPackCharacterization();
  await checkImporterErrors();
  console.log(`FBL Skyhold content packs: clean world reset, ${ECONOMY_RESOURCE_CATALOG_SIZE - 1} canonical goods, 9 races, calibrated map with 115 routes, 16 countries, 68 locations, 28 organizations and 6 banks passed.`);
}
