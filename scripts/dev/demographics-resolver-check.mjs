import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CANONICAL_BELIEFS, normalizeBelief } from "../generators/resident-rules.js";
import {
  collectFaithSuggestions, combineArrivalWeights, computeCountryDemographics, resolveArrivalOriginPools,
  resolveHoldingCountryContext, resolveRaceFaithDistribution, sampleFamilyDemographics, sampleResidentDemographics
} from "../engines/demographics/resolver.js";

function seeded(seed = 17) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
const unit = (weights) => near(Object.values(weights).reduce((sum, weight) => sum + weight, 0), 1);
const ids = (countries) => countries.map((country) => country.id);

function checkFaiths() {
  const blend = (countrySharePct, countryFaithWeights = { local: 3, shared: 1 }, ownFaithWeights = { own: 1, shared: 1 }) =>
    resolveRaceFaithDistribution({ countryFaithWeights, race: { countrySharePct, ownFaithWeights } });
  for (const [pct, local, own, shared] of [[0, 0, 0.5, 0.5], [50, 0.375, 0.25, 0.375], [60, 0.45, 0.2, 0.35], [100, 0.75, 0, 0.25]]) {
    const result = blend(pct);
    near(result.local ?? 0, local);
    near(result.own ?? 0, own);
    near(result.shared, shared);
    unit(result);
  }
  // Exact user scenario: country 80% Steel / 20% Other; race 60% country, 30% Trimunelia, 10% Critics (75/25 within own 40%).
  const userScenario = resolveRaceFaithDistribution({
    countryFaithWeights: { "Стальная Вера (Ржавый)": 80, "Прочие религии": 20 },
    race: { countrySharePct: 60, ownFaithWeights: { "Тримунэлия": 30, "Критики": 10 } }
  });
  near(userScenario["Стальная Вера (Ржавый)"], 0.48);
  near(userScenario["Прочие религии"], 0.12);
  near(userScenario["Тримунэлия"], 0.3);
  near(userScenario["Критики"], 0.1);
  unit(userScenario);

  assert.deepEqual(blend(-5), blend(0));
  assert.deepEqual(blend(123), blend(100));
  assert.deepEqual(blend(0, { local: 3 }, {}), { local: 1 });
  assert.deepEqual(blend(100, {}, { own: 2 }), { own: 1 });
  assert.deepEqual(blend(50, {}, {}), {});
  const custom = { ["__proto__"]: 1, constructor: 1, toString: 1, "Свободная вера": 1 };
  for (const name of Object.keys(custom)) assert.equal(normalizeBelief(name), name);
  const result = blend(50, { ...custom, invalid: Infinity, negative: -1, bad: NaN }, custom);
  for (const name of Object.keys(custom)) near(result[name], 0.25);
  const profile = computeCountryDemographics({
    country: { population: { faiths: custom, races: { human: 1 } } },
    raceCatalog: [{ id: "human", countrySharePct: 50, ownFaithWeights: custom }]
  });
  assert.deepEqual(profile.overallFaiths, result);
  // New country with custom label, empty cultures/races, and explicit faiths must match sampler fallback ("human").
  const customOnlyFaiths = computeCountryDemographics({
    country: { label: "Новая держава", population: { faiths: { "Своя вера": 1 } } }
  });
  assert.deepEqual(customOnlyFaiths.overallFaiths, { "Своя вера": 1 }, "overallFaiths must match human fallback when country races/cultures are empty");
  assert.equal(normalizeBelief("Скепсис"), "Критики");
}

function checkPools() {
  const countries = ["local", "near", "far", "inactive"].map((id) => ({ id, active: id !== "inactive" }));
  const eventRegions = [
    { value: "port", aliases: ["Harbor"], countryId: "local" },
    { value: "town", countryId: "local", links: [{ to: "remote" }] },
    { value: "road", countryId: "near", marketLinks: [{ regionId: "port" }] },
    { value: "remote", countryId: "far" }
  ];
  const data = { catalog: { eventRegions, marketEconomy: { countries } } };
  const options = { data, holding: { overview: { region: "HARBOR" } } };
  const pools = resolveArrivalOriginPools(options);
  assert.deepEqual(ids(pools.neighborCountries), ["near"]);
  assert.deepEqual(ids(pools.distantCountries), ["far"]);
  assert.deepEqual(pools.origins.map((row) => row.weight), [0.75, 0.2, 0.05]);
  eventRegions[2].marketLinks = [];
  assert.deepEqual(ids(resolveHoldingCountryContext(options).neighborCountries), ["far"]);
  eventRegions[1].links = [];
  near(resolveArrivalOriginPools(options).origins[0].weight, 75 / 80);
  for (const row of eventRegions) row.marketLandmassId = "same";
  near(resolveArrivalOriginPools(options).origins[0].weight, 75 / 95);
  countries[0].arrivals = { localSharePct: 0, neighborSharePct: 0 };
  assert.deepEqual(resolveArrivalOriginPools(options).origins.map((row) => row.weight), [1]);
  assert.deepEqual(resolveArrivalOriginPools().origins, []);

  // Minimal world without countries falls back to holding.overview.region culture profile.
  const regionalFallback = sampleResidentDemographics({ holding: { overview: { region: "Тиробор" } }, random: seeded(42) });
  assert.equal(regionalFallback.countryId, "");
  assert.equal(regionalFallback.originTier, "fallback");
  assert.equal(regionalFallback.culture, "Тиробор");
  assert.ok(regionalFallback.belief);

  // Truly empty world falls back cleanly.
  const minimal = sampleResidentDemographics({ random: seeded() });
  assert.equal(minimal.countryId, "");
  assert.equal(minimal.originTier, "");
  assert.equal(minimal.raceId, "human");
  assert.equal(minimal.belief, "");

  // Sentinel "random" culture in minimal world picks a real culture name, never literal "random".
  const randomFallback = sampleResidentDemographics({ culture: "random", random: seeded(9) });
  assert.notEqual(randomFallback.culture, "random");
  assert.ok(randomFallback.culture.length > 0);
  assert.equal(randomFallback.originTier, "fallback");
}

function checkPack() {
  const file = new URL("../../examples/content-packs/air-islands-trade-network-template.json", import.meta.url);
  const { regions, marketEconomy, races } = JSON.parse(readFileSync(file, "utf8")).content;
  const data = { catalog: { eventRegions: regions, marketEconomy, races } };
  const countries = marketEconomy.countries;
  assert.equal(countries.length, 16);
  assert.equal(regions.length, 68);
  assert.equal(races.length, 9);
  assert.equal(CANONICAL_BELIEFS.length, 10);
  for (const country of countries) {
    const profile = computeCountryDemographics({ data, country });
    for (const weights of [profile.cultures, profile.races, profile.faiths, profile.overallFaiths, ...Object.values(profile.faithsByRace)]) unit(weights);
    assert.equal(Object.keys(profile.faithsByRace).length, 9);
  }
  const fallback = (id) => computeCountryDemographics({ data, country: { label: countries.find((row) => row.id === id).label } });
  const joint = fallback("horslia-ontakva");
  assert.deepEqual(joint.cultures, { "Хорслия": 0.5, "Онтаква": 0.5 });
  unit(joint.races);
  unit(joint.faiths);
  assert.deepEqual(fallback("naerder").cultures, { "Наэрдер": 1 });
  assert.deepEqual(fallback("tiribor").cultures, { "Тиробор": 1 });

  const options = { data, regionId: "SIROSTEN-NIKERY" };
  assert.deepEqual(ids(resolveHoldingCountryContext(options).neighborCountries), ["izuaver", "dihtbeir", "sangren", "boltrask", "sarroyo"]);
  const noRoutes = { catalog: { ...data.catalog, eventRegions: regions.map((row) => ({ ...row, marketLinks: [] })) } };
  assert.ok(ids(resolveHoldingCountryContext({ ...options, data: noRoutes }).neighborCountries).includes("tiribor"));

  // Explicit culture override must match Tiribor demographics rather than holding's Sirosten pool.
  const explicitTiribor = sampleResidentDemographics({ data, holding: { overview: { region: "sirosten-nikery" } }, culture: "Тиробор", random: seeded(3) });
  assert.equal(explicitTiribor.countryId, "tiribor");
  assert.equal(explicitTiribor.culture, "Тиробор");

  // Sentinel "current" culture resolves to holding's pool, never literal "current".
  const currentSample = sampleResidentDemographics({ ...options, culture: "current", random: seeded(7) });
  assert.notEqual(currentSample.culture, "current");
  assert.ok(currentSample.culture.length > 0);

  const family = sampleFamilyDemographics({ ...options, raceId: "dwarf", random: seeded() });
  assert.deepEqual(family, sampleResidentDemographics({ ...options, raceId: "dwarf", random: seeded() }));
  assert.equal(family.sexMode, "neutral");
  assert.ok(family.subrace && family.belief && family.culture && family.countryLabel);

  const random = seeded();
  const residents = Array.from({ length: 100 }, () => sampleResidentDemographics({ ...options, random }));
  for (const key of ["countryId", "raceId", "culture", "belief"]) assert.ok(new Set(residents.map((row) => row[key])).size > 1);

  // Strict GM/player privacy: hidden country & hidden resident faiths must never leak to players.
  const secret = countries.find((row) => row.id === "royu-sageki");
  secret.visibility = "gm";
  secret.population.faiths = { "Тайна страны": 1 };
  secret.arrivals.localSharePct = 100;
  const holding = { people: { list: [{ belief: "Тайна жителя", visibility: "gm" }, { belief: "Открытая вера" }] } };
  const hidden = { data, regionId: "sageki-shikuta", raceId: "human" };
  const hiddenContext = resolveHoldingCountryContext(hidden);
  assert.equal(hiddenContext.localCountry, null);
  assert.deepEqual(hiddenContext.neighborCountries, []);
  assert.deepEqual(hiddenContext.distantCountries, []);
  assert.equal(sampleResidentDemographics({ ...hidden, random }).belief, "");
  assert.equal(sampleResidentDemographics({ ...hidden, random }).culture, "");
  assert.equal(sampleFamilyDemographics({ ...hidden, random, isGM: true }).belief, "Тайна страны");
  for (const isGM of [false, true]) {
    const suggestions = collectFaithSuggestions({ data, holding, isGM });
    assert.deepEqual(suggestions.slice(0, CANONICAL_BELIEFS.length), [...CANONICAL_BELIEFS]);
    assert.ok(suggestions.includes("Открытая вера"));
    assert.equal(suggestions.includes("Тайна страны"), isGM);
    assert.equal(suggestions.includes("Тайна жителя"), isGM);
    const pools = resolveArrivalOriginPools({ ...options, isGM });
    assert.equal(pools.origins.some((row) => row.country === secret), isGM);
    assert.equal(JSON.stringify(pools).includes("Тайна страны"), isGM);
  }
}

function checkArrivalWeights() {
  const baseWeights = { settlers: 2, workers: 4, refugees: 3, specialists: 1, crew: 0 };
  const arrivalWeights = { settlers: 3, workers: 0, refugees: 2, specialists: 5, crew: 9 };
  assert.deepEqual(combineArrivalWeights({ baseWeights, countryArrivals: { arrivalWeights } }),
    { settlers: 6, workers: 0, refugees: 6, specialists: 5, crew: 0 });
  assert.deepEqual(combineArrivalWeights({ baseWeights, countryArrivals: { arrivalWeights: { settlers: 0, workers: 0, refugees: 0, specialists: 0 } } }), baseWeights);

  // Morale multiplies country weights across all 5 archetypes without zeroing out crew/specialists/refugees.
  const kaldvelg = { arrivalWeights: { settlers: 25, workers: 25, refugees: 10, specialists: 10, crew: 30 } };
  const highMorale = combineArrivalWeights({ countryArrivals: kaldvelg, morale: 20 });
  const lowMorale = combineArrivalWeights({ countryArrivals: kaldvelg, morale: -20 });
  assert.ok(highMorale.crew > 0 && highMorale.specialists > 0 && highMorale.refugees > 0,
    "positive morale must preserve non-zero country weights for crew, specialists and refugees");
  assert.ok(highMorale.specialists > lowMorale.specialists, "high morale must boost specialist share relative to low morale");
  assert.ok(lowMorale.refugees > highMorale.refugees, "low morale must boost refugee share relative to high morale");

  // Explicit zero in country arrivalWeights strictly suppresses that archetype even at positive morale.
  const landlocked = { arrivalWeights: { settlers: 40, workers: 40, refugees: 10, specialists: 10, crew: 0 } };
  assert.equal(combineArrivalWeights({ countryArrivals: landlocked, morale: 10 }).crew, 0);
}

export function checkDemographicsResolver() {
  checkFaiths();
  checkPools();
  checkPack();
  checkArrivalWeights();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkDemographicsResolver();
  console.log("Demographics resolver OK");
}
