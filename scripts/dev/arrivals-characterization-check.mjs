import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { mergeHoldingDefaults, normalizeSkyholdData } from "../data/normalizers.js";
import { projectArrivalsForUser } from "../data/arrivals-state.js";
import { readableHeaderHolding, readableWorkHolding } from "../data/access-guard.js";
import { buildPlayerPatch, validatePlayerPatch } from "../data/player-write-guard.js";
import { createArrivalsSocketApi } from "../data/arrivals-socket.js";
import { populationReputationBonus } from "../engines/settlement/reputation.js";
import {
  appendArrivalGroups,
  computeArrivalChance,
  expireStaleArrivals,
  generateHiringAgencyArrivals,
  holdingHasOpenArrivalRoute,
  holdingHousingAvailability,
  MAX_REPUTATION_GROUPS_PER_PERIOD,
  rollReputationArrivals
} from "../engines/arrivals/engine.js";
import { normalizeBuilding } from "../data/normalizers/building.js";
import { instanceEditCommand } from "../apps/domains/building-commands/instance-edit.js";
import { describeInstanceFields } from "../apps/domains/building/edit-fields-v74.js";
import { BUILDING_FIELD_POLICY } from "../apps/domains/building-commands/field-policy.js";
import { normalizeEventRegionOptions } from "../data/random-events.js";
import { prepareSequentialTendays } from "../engines/tenday/sequential.js";
import { COMMAND_ERROR } from "../data/command-result.js";
import { buildArrivalsBoardContext, handleArrivalsBoardAction, parseArrivalMemberRows, syncPendingArrivalRetry } from "../apps/arrivals-board.js";
import { executeArrivalOperation } from "../apps/arrival-operation-executor.js";
import { prepareTendayRandomEvents } from "../apps/domains/events/gm-events.js";
import { BuildingProductionDomain } from "../apps/domains/building/production-domain.js";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function makeFakeMember(name, background = "крестьянин", extra = {}) {
  return {
    id: `gen-${name.toLowerCase().replace(/[^a-zа-я0-9]+/gi, "-")}`,
    name,
    sex: "М",
    race: "Человек",
    age: 26,
    ageGroup: "Вз",
    background,
    ...extra
  };
}

function makeStore(initialData) {
  let state = normalizeSkyholdData(clone(initialData));
  const SKIP = Symbol("skip");
  return {
    get: () => state,
    skipTransaction: (value) => ({ [SKIP]: true, value }),
    async updateHolding(holdingId, updater) {
      const draft = clone(state);
      const holding = draft.holdings.find((row) => row.id === holdingId);
      if (!holding) return null;
      const out = await updater(holding, draft);
      if (out && out[SKIP]) return out.value;
      draft.meta.revision = Number(draft.meta.revision || 0) + 1;
      state = normalizeSkyholdData(draft);
      return out;
    }
  };
}

function checkRegionalArrivals(holding) {
  const country = { id: "bay", label: "Бухта", population: {
    cultures: { Север: 1, Юг: 1 }, races: { human: 1, elf: 1 }, faiths: { Море: 1, Небо: 1 }
  }, arrivals: { localSharePct: 100, neighborSharePct: 0, arrivalWeights: { crew: 1, specialists: 0 } } };
  const data = { catalog: { eventRegions: [{ value: holding.overview.region, countryId: country.id }],
    marketEconomy: { countries: [country] }, races: ["human", "elf"].map((id) => ({ id,
      subraces: { Риф: 1, Мыс: 1 }, countrySharePct: 100 })) } };
  const roll = (options = {}) => rollReputationArrivals(holding, { data, successes: 1, morale: 30, d100: () => 99, ...options });
  const profile = ({ arrival }) => [makeFakeMember("Имя Фамилия", arrival)];
  const archetype = (options) => roll({ generateMembers: profile, ...options }).groups[0].members[0].background;
  assert.equal(archetype({ random: () => 0 }), "crew");
  assert.equal(archetype({ random: () => 0.8, d100: () => 1 }), "specialists");
  country.arrivals.arrivalWeights = { settlers: 1, refugees: 1 };
  assert.equal(archetype({ random: () => 0.6 }), "settlers");
  assert.equal(archetype({ morale: -5, d100: () => 1, random: () => 0.6 }), "refugees");
  const hire = (hiringProfile, options) => generateHiringAgencyArrivals(holding, { hiringProfile }, { data, ...options });
  const hired = (key) => hire(key, { random: () => 0.7, generateMembers: profile }).groups[0].members[0].background;
  country.arrivals.arrivalWeights = { refugees: 100, crew: 1 };
  for (const key of ["workers", "settlers", "specialists", "crew"]) assert.equal(hired(key), key);
  assert.equal(hired("any"), "crew");
  country.arrivals.arrivalWeights = { refugees: 1 };
  const emptyHire = hire("any", { random: () => 0.7, generateMembers: profile });
  assert.equal(emptyHire.groups.length, 0, "Hiring Agency 'any' must not fabricate zeroed types when country only allows refugees");
  assert.equal(emptyHire.emptyRegionPool, true);
  assert.equal(hired("workers"), "workers", "explicit Hiring Agency profile keeps priority even when country only allows refugees");
  const stream = (...prefix) => {
    let seed = 41;
    return () => prefix.shift() ?? ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 2 ** 32);
  };
  const family = roll({ random: stream(0.1), d100: () => 1 }).groups[0];
  assert.match(family.members[0].notes, /Беженцы/);
  for (const group of [family, hire("settlers", { random: stream(0.7, 0.1) }).groups[0]]) {
    assert.equal(group.kind, "family");
    assert.ok(group.members.length > 1);
    const fields = (person) => [person.culture, person.race, person.subrace, person.belief, person.name.split(" ").at(-1)];
    for (const person of group.members) assert.deepEqual(fields(person), fields(group.members[0]));
  }
  country.arrivals.arrivalWeights = { workers: 1, settlers: 0, refugees: 0 };
  const cancelledFamily = roll({ random: stream(0.1), d100: () => 1, generateMembers: profile });
  assert.equal(cancelledFamily.groups[0].kind, "solo", "family upgrade must cancel rather than bypass zeroed settlers/refugees");
  assert.equal(cancelledFamily.outcomes[0].upgraded, "");
  assert.equal(cancelledFamily.groups[0].members[0].background, "workers");
  assert.equal(archetype({ random: () => 0.8, d100: () => 1 }), "specialists", "specialist bonus keeps priority over zeroed country specialists");
  country.arrivals.arrivalWeights = { settlers: 0, workers: 0, refugees: 0, specialists: 0, crew: 0 };
  assert.equal(hired("any"), "settlers", "completely unconfigured all-zero weights fall back to default Hiring Agency pool");
  assert.equal(roll({ random: stream(0.1), d100: () => 1 }).groups[0].kind, "family", "all-zero unconfigured table allows default family fallback");
  const renamedMemberParse = parseArrivalMemberRows(
    [{ memberId: "m-dwarf", name: "Торин", age: "95", race: "Камнерождённый", background: "рудокоп", traitsText: "" }],
    [{ id: "m-dwarf", name: "Торин", age: 70, race: "Камнерождённый", raceId: "dwarf", subrace: "-" }]
  );
  assert.equal(renamedMemberParse.ok, true, "Arrivals Board editor must honor canonical raceId maxAge for renamed races");
  const sidyRaces = [{ id: "elf", label: "Сиды" }];
  const humanToSidy = parseArrivalMemberRows(
    [{ memberId: "m-human", name: "Лира", age: "150", race: "Сиды", background: "охотник", traitsText: "" }],
    [{ id: "m-human", name: "Лира", age: 40, race: "Человек", raceId: "human", subrace: "Горец" }],
    { racesCatalog: sidyRaces }
  );
  assert.equal(humanToSidy.ok, true, "switching human to renamed elf 'Сиды' must unlock elf maxAge 200");
  assert.equal(humanToSidy.members[0].raceId, "elf");
  assert.equal(humanToSidy.members[0].subrace, "-");
  const sidyToHumanTooOld = parseArrivalMemberRows(
    [{ memberId: "m-elf", name: "Лира", age: "150", race: "Человек", background: "охотник", traitsText: "" }],
    [{ id: "m-elf", name: "Лира", age: 150, race: "Сиды", raceId: "elf", subrace: "-" }],
    { racesCatalog: sidyRaces }
  );
  assert.equal(sidyToHumanTooOld.ok, false, "switching renamed elf back to human must enforce human maxAge 70");
  const sidyToHumanValid = parseArrivalMemberRows(
    [{ memberId: "m-elf", name: "Лира", age: "55", race: "Человек", background: "охотник", traitsText: "" }],
    [{ id: "m-elf", name: "Лира", age: 150, race: "Сиды", raceId: "elf", subrace: "-" }],
    { racesCatalog: sidyRaces }
  );
  assert.equal(sidyToHumanValid.ok, true);
  assert.equal(sidyToHumanValid.members[0].raceId, "human");
  country.arrivals.arrivalWeights = { refugees: 1 };
  const party = roll({ successes: 6, random: stream() }).groups.find((group) => group.kind === "party");
  assert.ok(new Set(party.members.map((person) => [person.culture, person.race, person.subrace, person.belief].join())).size > 1);
  country.visibility = "gm";
  for (const result of [roll({ random: stream() }), hire("any", { random: stream() })]) {
    assert.ok(result.groups.length);
    for (const member of result.groups.flatMap((group) => group.members)) assert.ok(!["Север", "Юг"].includes(member.culture));
  }
}

export async function checkArrivalsCharacterization() {
  // 1. Pure formula: 66% + 2*morale - 30% (if no free beds); excess > 100% triggers bonus roll.
  assert.deepEqual(computeArrivalChance({ morale: 0, freeBeds: 5, routeOpen: true }), {
    blocked: false, morale: 0, freeBeds: 5, noBedsPenalty: 0, rawChance: 66, effectiveChance: 66, excessChance: 0
  });
  assert.deepEqual(computeArrivalChance({ morale: 30, freeBeds: 5, routeOpen: true }), {
    blocked: false, morale: 30, freeBeds: 5, noBedsPenalty: 0, rawChance: 126, effectiveChance: 100, excessChance: 26
  });
  assert.deepEqual(computeArrivalChance({ morale: -30, freeBeds: 5, routeOpen: true }), {
    blocked: false, morale: -30, freeBeds: 5, noBedsPenalty: 0, rawChance: 6, effectiveChance: 6, excessChance: 0
  });
  assert.deepEqual(computeArrivalChance({ morale: 0, freeBeds: 0, routeOpen: true }), {
    blocked: false, morale: 0, freeBeds: 0, noBedsPenalty: 30, rawChance: 36, effectiveChance: 36, excessChance: 0
  });
  assert.deepEqual(computeArrivalChance({ morale: -30, freeBeds: 0, routeOpen: true }), {
    blocked: false, morale: -30, freeBeds: 0, noBedsPenalty: 30, rawChance: -24, effectiveChance: 0, excessChance: 0
  });
  assert.deepEqual(computeArrivalChance({ morale: 30, freeBeds: 10, routeOpen: false }), {
    blocked: true, morale: 30, freeBeds: 10, noBedsPenalty: 0, rawChance: 0, effectiveChance: 0, excessChance: 0
  });

  // 2. Housing availability & route connectivity checks.
  const holding = mergeHoldingDefaults({
    id: "hold-1",
    name: "Лапута",
    visibility: "public",
    overview: { region: "laputa-sky" },
    buildings: {
      list: [
        { id: "house-1", name: "Дом 1", constructionStatus: "built", lifecycle: "active", condition: "intact", housing: { capacity: 10 } },
        { id: "house-moth", name: "Законсервирован", constructionStatus: "built", lifecycle: "active", condition: "intact", housing: { capacity: 20 } },
        { id: "house-ruin", name: "Руины", constructionStatus: "built", lifecycle: "active", condition: "destroyed", housing: { capacity: 20 } }
      ]
    },
    finance: { buildingStates: { "house-moth": { mothballed: true } } },
    people: {
      list: [
        { id: "p1", name: "Алёша", dead: false },
        { id: "p2", name: "Борис", dead: false },
        { id: "p3", name: "Погибший", dead: true },
        { id: "sailor", name: "Матрос", dead: false, shipAssignment: { shipId: "ship-1", away: true } }
      ]
    },
    special: { ships: { list: [{ id: "ship-1", navigationMode: "world", status: "away" }] } }
  });
  assert.deepEqual(holdingHousingAvailability(holding), { totalBeds: 10, occupiedBeds: 2, freeBeds: 8 },
    "housing availability counts only operational non-mothballed buildings and in-population living residents");

  const isolatedGraph = [
    { value: "laputa-sky", label: "Лапута", links: [] },
    { value: "port-a", label: "Порт А", links: [{ to: "port-b", distanceKm: 120 }] },
    { value: "port-b", label: "Порт Б", links: [{ to: "port-a", distanceKm: 120 }] }
  ];
  assert.equal(holdingHasOpenArrivalRoute(holding, []).open, true, "simple worlds without route graph allow arrivals");
  assert.equal(holdingHasOpenArrivalRoute(holding, isolatedGraph).open, false, "isolated region in configured graph blocks natural arrivals");
  holding.gm.arrivalsAllowWithoutRoutes = true;
  assert.equal(holdingHasOpenArrivalRoute(holding, isolatedGraph).open, true, "GM override enables arrivals without routes");
  holding.gm.arrivalsIsolated = true;
  assert.equal(holdingHasOpenArrivalRoute(holding, isolatedGraph).open, false, "arrivalsIsolated takes precedence over arrivalsAllowWithoutRoutes");
  holding.gm.arrivalsIsolated = false;
  holding.gm.arrivalsAllowWithoutRoutes = false;
  isolatedGraph[0].links = [{ to: "port-a", distanceKm: 180 }];
  assert.equal(holdingHasOpenArrivalRoute(holding, isolatedGraph).open, true, "linked region allows arrivals");

  for (const [outgoing, incoming, open] of [[[], [], false], [["port"], [], true], [[], ["home"], true], [["missing"], [], false]]) {
    const catalog = normalizeEventRegionOptions([
      { value: "home", label: "Город", aliases: ["Столица"], marketLinks: outgoing },
      { value: "port", label: "Порт", marketLinks: incoming },
      { value: "island", label: "Остров", marketLinks: ["port"] }
    ]);
    for (const region of ["HOME", "город", "СТОЛИЦА"]) {
      assert.equal(holdingHasOpenArrivalRoute({ overview: { region } }, catalog).open, open, region);
    }
  }

  // 3. Roll engine: guaranteed arrival + family upgrade on excess > 100%, consolidation <= 3 group cards, expiry.
  checkRegionalArrivals(holding);
  let genSeq = 0;
  const deterministicGenerator = ({ quantity, arrival }) => Array.from({ length: quantity }, (_, idx) => {
    genSeq += 1;
    return makeFakeMember(`Имя${genSeq} Келлер${idx}`, arrival === "specialists" ? "инженер" : "плотник");
  });
  // Morale +30, freeBeds 8 -> rawChance 126 (100% guaranteed + 26% bonus).
  // 5 successes -> family upgrade on first (bonusRoll 10 <= 26, random 0.1 < 0.5 -> family),
  // specialist upgrade on second (bonusRoll 15 <= 26, random 0.8 >= 0.5 -> specialist),
  // remaining 3 solo arrivals -> consolidated into at most MAX_REPUTATION_GROUPS_PER_PERIOD (3) cards.
  const d100Queue = [10, 15, 90, 90, 90];
  const randQueue = [0.1, 0.2, 0.8, 0.2, 0.2, 0.2, 0.2, 0.2];
  const rolled = rollReputationArrivals(holding, {
    successes: 5,
    morale: 30,
    regionOptions: isolatedGraph,
    currentQd: 40,
    periodKey: "p-1",
    d100: () => d100Queue.shift() ?? 90,
    random: () => randQueue.shift() ?? 0.4,
    generateMembers: deterministicGenerator
  });
  assert.equal(rolled.outcomes.filter((row) => row.arrived).length, 5, "no legacy 1-newcomer cap: all 5 successes arrive");
  assert.equal(rolled.groups.length, MAX_REPUTATION_GROUPS_PER_PERIOD, "anti-fatigue cap consolidates excess solos into <= 3 group cards");
  assert.equal(rolled.groups[0].kind, "family");
  assert.equal(rolled.groups[0].indivisible, true, "families are indivisible");
  assert.equal(rolled.groups[0].members.length, 2);
  assert.ok(rolled.groups[0].members.every((member) => member.name.endsWith("Келлер0")), "family members share surname");
  assert.equal(rolled.groups[1].rollMeta.upgraded, "specialist");
  assert.equal(rolled.groups[1].members[0].background, "инженер");
  assert.equal(rolled.groups[2].kind, "party", "excess solo arrivals merge into an indivisible party");
  assert.equal(rolled.groups[2].indivisible, true);
  assert.equal(rolled.groups[2].members.length, 3);
  assert.equal(rolled.outcomes[2].groupId, rolled.groups[2].id);
  assert.equal(rolled.outcomes[3].groupId, rolled.groups[2].id, "merged outcome points to its exact target party group");
  assert.equal(rolled.outcomes[4].groupId, rolled.groups[2].id);
  assert.equal(rolled.groups.every((group) => group.status === "draft"), true, "rolled groups start in GM draft");
  assert.equal(rolled.groups[0].expiresAtQd, 80, "default TTL is 1 tenday (40 QD)");

  // Low-bed housing warning
  const crowdedHolding = clone(holding);
  crowdedHolding.buildings.list = [];
  const crowdedRoll = rollReputationArrivals(crowdedHolding, {
    successes: 1,
    morale: 20, // 66 + 40 - 30 = 76%
    currentQd: 40,
    d100: () => 50,
    random: () => 0.4,
    generateMembers: deterministicGenerator
  });
  assert.equal(crowdedRoll.odds.noBedsPenalty, 30);
  assert.equal(crowdedRoll.odds.effectiveChance, 76);
  assert.equal(crowdedRoll.groups.length, 1);
  assert.match(crowdedRoll.groups[0].housingNote, /Свободных мест жилья нет/);

  // Expiration moves stale draft/open groups into arrivalArchive
  appendArrivalGroups(holding, rolled.groups);
  holding.people.arrivals[0].status = "open";
  const expired = expireStaleArrivals(holding, 80);
  assert.equal(expired.expiredGroups.length, 3);
  assert.equal(expired.openExpiredCount, 1);
  assert.equal(holding.people.arrivals.length, 0);
  assert.equal(holding.people.arrivalArchive.length, 3);
  assert.equal(holding.people.arrivalArchive[0].status, "expired");

  // 4. Hidden GM resident & ship-bound crew privacy/consistency in population reputation:
  // GM-only residents, away-ship crew (even without shipAssignment), and home ship crew working only
  // in hidden GM buildings never inflate or diverge the settlement's population reputation tier.
  const repHolding = mergeHoldingDefaults({
    id: "rep-hold",
    visibility: "public",
    buildings: {
      list: [{ id: "secret-lab", name: "Тайная лавка", visibility: "gm", constructionStatus: "built", lifecycle: "active", condition: "intact" }]
    },
    special: {
      ships: {
        list: [
          { id: "ship-mag", navigationMode: "world", status: "home", crewResidentIds: ["sailor-rest", "sailor-hidden-work"] },
          { id: "ship-far", navigationMode: "world", status: "away", crewResidentIds: ["sailor-away", "sailor-away-no-marker"] }
        ]
      }
    },
    people: {
      list: [
        ...Array.from({ length: 24 }, (_, i) => ({ id: `pub-${i}`, name: `Публичный ${i}`, visibility: "public" })),
        { id: "gm-spy", name: "Скрытый агент", visibility: "gm" },
        { id: "sailor-rest", name: "Отдыхающий матрос", visibility: "public", shipAssignment: { shipId: "ship-mag", away: false } },
        { id: "sailor-hidden-work", name: "Матрос в тайном здании", visibility: "public",
          shipAssignment: { shipId: "ship-mag", away: false },
          workAllocations: [{ id: "hw1", sourceId: "secret-lab", functionId: "service:secret", normalQd: 4, overtimeQd: 0 }] },
        { id: "sailor-away", name: "Матрос в рейсе", visibility: "public", shipAssignment: { shipId: "ship-far", away: true } },
        { id: "sailor-away-no-marker", name: "Матрос без отметки рейса", visibility: "public" }
      ]
    }
  });
  assert.equal(populationReputationBonus(repHolding).bonus, 0, "GM-only, away-ship, and hidden-work ship crew must not push population tier to +1");
  assert.equal(populationReputationBonus(readableHeaderHolding(repHolding, { id: "pl", isGM: false })).bonus, 0,
    "player header projection matches GM on excluding hidden and ship-bound residents");

  // Two ordinary solos within the 3-card budget stay two separate solo cards (never forced into an indivisible party)
  const twoSolos = rollReputationArrivals(holding, { successes: 2, morale: 17, d100: () => 50,
    random: () => 0.4, generateMembers: deterministicGenerator });
  assert.equal(twoSolos.groups.length, 2, "two ordinary solos below cap must remain 2 independent solo cards");
  assert.equal(twoSolos.groups.every((group) => group.kind === "solo" && group.indivisible === false), true);

  // Late specialist at 4th success gets priority over 3 ordinary solos; only the excess 3rd solo merges into a 2-person party
  const lateBonus = [90, 90, 90, 10];
  const prioritized = rollReputationArrivals(holding, { successes: 4, morale: 30, d100: () => lateBonus.shift(),
    random: () => 0.8, generateMembers: deterministicGenerator });
  assert.equal(prioritized.groups.length, 3);
  assert.equal(prioritized.groups[0].rollMeta.upgraded, "specialist");
  assert.deepEqual(prioritized.groups.map((group) => group.members.length), [1, 2, 1]);
  assert.equal(prioritized.outcomes.filter((row) => row.arrived).length, 4);
  const overflowRoll = rollReputationArrivals(holding, {
    successes: 10,
    morale: 17, // rawChance = 100%, excess = 0% (all solo)
    regionOptions: isolatedGraph,
    currentQd: 40,
    d100: () => 50,
    random: () => 0.4,
    generateMembers: deterministicGenerator
  });
  assert.equal(overflowRoll.groups.length, MAX_REPUTATION_GROUPS_PER_PERIOD);
  assert.ok(overflowRoll.groups.every((group) => group.members.length <= 3), "parties stay capped at 3 members");
  assert.equal(overflowRoll.outcomes[9].arrived, false, "10th solo beyond 3x3 capacity is explicitly marked not arrived");
  assert.equal(overflowRoll.outcomes[9].groupId, "");
  assert.match(overflowRoll.outcomes[9].blockedReason, /предел заявок/);

  // appendArrivalGroups preserves existing pending groups when queue reaches MAX_ARRIVAL_GROUPS (40)
  const fullQueueHolding = mergeHoldingDefaults({
    id: "full-q",
    people: {
      arrivals: Array.from({ length: 40 }, (_, i) => ({
        id: `existing-${i}`,
        title: `Ожидающий ${i}`,
        status: "open",
        members: [makeFakeMember(`Гость ${i}`)]
      }))
    }
  });
  const appendRes = appendArrivalGroups(fullQueueHolding, [{
    id: "overflow-new",
    title: "Лишний",
    status: "draft",
    members: [makeFakeMember("Лишний гость")]
  }]);
  assert.equal(appendRes.added.length, 0);
  assert.deepEqual(appendRes.droppedIds, ["overflow-new"]);
  assert.equal(fullQueueHolding.people.arrivals[0].id, "existing-0", "full queue must never evict existing pending groups");

  // 5. Step 2: Authoritative executor, privacy projection, player-write-guard, replay, and indivisible admission.
  const baseData = normalizeSkyholdData(clone(DEFAULT_SKYHOLD_DATA));
  baseData.holdings[0].visibility = "public";
  baseData.holdings[0].gm.playersCanEditResidents = true;
  baseData.holdings[0].gm.calendaria = { ...(baseData.holdings[0].gm.calendaria ?? {}), lastQd: 40 };
  const store = makeStore(baseData);
  const gmUser = { id: "gm-1", isGM: true, active: true };
  const player1 = { id: "player-1", isGM: false, active: true };
  const player2 = { id: "player-2", isGM: false, active: true };
  const users = new Map([[gmUser.id, gmUser], [player1.id, player1], [player2.id, player2]]);
  const getUser = (id) => (id ? users.get(id) : gmUser);
  const exec = (raw, { userId = gmUser.id, remote = false } = {}) => executeArrivalOperation(raw, { store, getUser, userId, remote });

  // Direct player patch to people.arrivals / arrivalArchive is rejected even when playersCanEditResidents=true
  const directDraft = clone(store.get());
  directDraft.holdings[0].people.arrivals = [{ id: "hacked", title: "Hack", members: [makeFakeMember("Хакер")] }];
  assert.equal(validatePlayerPatch(store.get(), buildPlayerPatch(store.get(), directDraft), player1.id).ok, false,
    "players cannot mutate people.arrivals via generic patch");

  // GM adds a custom indivisible story family in draft with a secret
  const addCmd = {
    operationId: "arr-add-1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "add-custom",
    payload: {
      kind: "family",
      indivisible: true,
      title: "Семья беглых мастеров",
      publicHook: "Прилетели на попутном барке и просят работы.",
      gmSecret: "Скрываются от Гильдии Локтя.",
      members: [
        makeFakeMember("Виктор Громов", "плотник"),
        makeFakeMember("Анна Громова", "пекарь"),
        makeFakeMember("Митя Громов", "", { age: 9, ageGroup: "Ре" })
      ]
    }
  };
  const added = await exec(addCmd);
  assert.equal(added.ok, true);
  assert.equal(added.status, "draft");
  const familyGroupId = added.groupId;

  // Replay of exact add-custom does not duplicate the group
  const addReplay = await exec(addCmd);
  assert.equal(addReplay.ok, true);
  assert.equal(addReplay.replay, true);
  assert.equal(store.get().holdings[0].people.arrivals.length, 1);

  // Reused operationId with changed payload is rejected as conflict
  const addConflict = await exec({ ...addCmd, payload: { ...addCmd.payload, title: "Подмена" } });
  assert.equal(addConflict.ok, false);
  assert.equal(addConflict.conflict, true);

  // Explicit duplicate group id & >128-char ID are rejected cleanly
  const dupId = await exec({
    operationId: "arr-dup-id",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "add-custom",
    payload: { id: familyGroupId, title: "Дубль", members: [makeFakeMember("Дубликат")] }
  });
  assert.equal(dupId.ok, false);
  assert.equal(dupId.invalid, true);
  const longId = await exec({
    operationId: "arr-long-id",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "add-custom",
    payload: { id: "a".repeat(129), title: "Слишком длинный ID", members: [makeFakeMember("Длинный")] }
  });
  assert.equal(longId.ok, false);
  assert.equal(longId.invalid, true);

  // Oversized UTF-8 Cyrillic GM payload (>32000 UTF-8 bytes even if <32000 UTF-16 code units) is rejected
  const utf8Oversized = await exec({
    operationId: "arr-utf8-big",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "add-custom",
    payload: { title: "Кириллица", members: [makeFakeMember("Анна", "пекарь", { notes: "я".repeat(17000) })] }
  });
  assert.equal(utf8Oversized.ok, false);
  assert.equal(utf8Oversized.invalid, true);

  // Editing group with 7 members is rejected without silently truncating
  const tooManyEdit = await exec({
    operationId: "arr-edit-7",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "edit",
    payload: { groupId: familyGroupId, members: Array.from({ length: 7 }, (_, i) => makeFakeMember(`Участник ${i}`)) }
  });
  assert.equal(tooManyEdit.ok, false);
  assert.equal(tooManyEdit.invalid, true);
  assert.equal(store.get().holdings[0].people.arrivals[0].members.length, 3, "failed oversized edit leaves group intact");

  // Privacy: player cannot see draft group or gmSecret, and cannot probe/vote on draft
  assert.equal(projectArrivalsForUser(store.get().holdings[0], player1).groups.length, 0, "players do not see draft groups");
  assert.equal(readableWorkHolding(store.get().holdings[0], player1).people.arrivals.length, 0, "readableWorkHolding strips draft groups");
  assert.equal(projectArrivalsForUser(store.get().holdings[0], gmUser).groups[0].gmSecret, "Скрываются от Гильдии Локтя.");
  const voteDraft = await exec({
    operationId: "arr-vote-draft",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "accept" }
  }, { userId: player1.id, remote: true });
  const voteMissing = await exec({
    operationId: "arr-vote-missing",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: "does-not-exist", choice: "accept" }
  }, { userId: player1.id, remote: true });
  assert.equal(voteDraft.ok, false);
  assert.equal(voteDraft.reason, voteMissing.reason, "voting on draft returns same opaque reason as missing group");

  // Player cannot publish, edit, decide, dismiss, or spoof remote GM
  for (const forbiddenAction of ["publish", "edit", "add-custom", "decide", "dismiss", "expire"]) {
    const res = await exec({
      operationId: `arr-forb-${forbiddenAction}`,
      holdingId: store.get().holdings[0].id,
      expectedRevision: store.get().meta.revision,
      action: forbiddenAction,
      payload: { groupId: familyGroupId }
    }, { userId: player1.id, remote: true });
    assert.equal(res.ok, false, `player must not execute ${forbiddenAction}`);
    assert.equal(res.forbidden, true);
  }
  const spoofGm = await exec({
    operationId: "arr-spoof-gm",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "publish",
    payload: { groupId: familyGroupId }
  }, { userId: gmUser.id, remote: true });
  assert.equal(spoofGm.ok, false);
  assert.equal(spoofGm.forbidden, true, "remote GM spoofing must be rejected");

  // Oversized player vote payload is rejected
  const hugeVote = await exec({
    operationId: "arr-huge-vote",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "accept", junk: "x".repeat(600) }
  }, { userId: player1.id, remote: true });
  assert.equal(hugeVote.ok, false);
  assert.equal(hugeVote.invalid, true);

  // GM edits draft and publishes it for players
  const edited = await exec({
    operationId: "arr-edit-1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "edit",
    payload: { groupId: familyGroupId, publicHook: "Просят кров и обещают починить мельницу." }
  });
  assert.equal(edited.ok, true);
  const published = await exec({
    operationId: "arr-pub-1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "publish",
    payload: { groupId: familyGroupId, openForPlayers: true }
  });
  assert.equal(published.ok, true);
  assert.deepEqual(published.publishedIds, [familyGroupId]);

  // Player sees published group WITHOUT gmSecret or rollMeta
  const playerView = projectArrivalsForUser(store.get().holdings[0], player1);
  assert.equal(playerView.openCount, 1);
  assert.equal(playerView.groups[0].title, "Семья беглых мастеров");
  assert.equal(playerView.groups[0].gmSecret, undefined, "gmSecret must never be exposed to players");
  assert.equal(playerView.groups[0].rollMeta, undefined);
  assert.equal(readableWorkHolding(store.get().holdings[0], player1).people.arrivals[0].gmSecret, undefined);

  // Players vote on open group; stale revision rejected; another user cannot replay player1's operationId
  const vote1Cmd = {
    operationId: "arr-vote-p1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "accept" }
  };
  const v1 = await exec(vote1Cmd, { userId: player1.id, remote: true });
  assert.equal(v1.ok, true);
  assert.equal(v1.voteSummary.accept, 1);
  const v1Replay = await exec(vote1Cmd, { userId: player1.id, remote: true });
  assert.equal(v1Replay.replay, true);
  const v1OtherUser = await exec(vote1Cmd, { userId: player2.id, remote: true });
  assert.equal(v1OtherUser.ok, false);
  assert.equal(v1OtherUser.conflict, true, "another user cannot replay player1's operationId");

  const staleVote = await exec({
    operationId: "arr-vote-stale",
    holdingId: store.get().holdings[0].id,
    expectedRevision: 0,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "reject" }
  }, { userId: player2.id, remote: true });
  assert.equal(staleVote.ok, false);
  assert.equal(staleVote.conflict, true);

  const v2 = await exec({
    operationId: "arr-vote-p2",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "vote",
    payload: { groupId: familyGroupId, choice: "reject" }
  }, { userId: player2.id, remote: true });
  assert.equal(v2.ok, true);
  assert.deepEqual({ accept: v2.voteSummary.accept, reject: v2.voteSummary.reject }, { accept: 1, reject: 1 });

  // GM accepts the indivisible family: all 3 members admitted atomically, group archived as accepted
  const residentsBefore = store.get().holdings[0].people.list.length;
  const accepted = await exec({
    operationId: "arr-decide-1",
    holdingId: store.get().holdings[0].id,
    expectedRevision: store.get().meta.revision,
    action: "decide",
    payload: { groupId: familyGroupId, decision: "accept", note: "Приняты большинством голосов." }
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.addedResidentIds.length, 3, "indivisible 3-person family is admitted together");
  assert.equal(store.get().holdings[0].people.list.length, residentsBefore + 3);
  assert.equal(store.get().holdings[0].people.arrivals.length, 0);
  assert.equal(store.get().holdings[0].people.arrivalArchive.length, 1);
  assert.equal(store.get().holdings[0].people.arrivalArchive[0].status, "accepted");
  assert.match(store.get().holdings[0].people.list.at(-1).notes, /Прибыли вместе: Семья беглых мастеров/);
  assert.equal(projectArrivalsForUser(store.get().holdings[0], player1).archive.length, 0, "arrivalArchive stays GM-only");

  // 6. Socket transport check: player vote round-trip + GM broadcast notice filtering
  const previousGame = globalThis.game;
  try {
    const gmAdd2 = await exec({
      operationId: "arr-add-2",
      holdingId: store.get().holdings[0].id,
      expectedRevision: store.get().meta.revision,
      action: "add-custom",
      payload: {
        publish: true,
        title: "Одинокий кузнец",
        members: [makeFakeMember("Торстен Молот", "кузнец")]
      }
    });
    assert.equal(gmAdd2.ok, true);
    const soloGroupId = gmAdd2.groupId;

    const sentPayloads = [];
    const gmSocketApi = createArrivalsSocketApi({
      getData: () => store.get(),
      executeArrivalOperation: (op, ctx) => executeArrivalOperation(op, { store, getUser, ...ctx })
    });
    const notices = [];
    const playerSocketApi = createArrivalsSocketApi({
      getData: () => store.get(),
      executeArrivalOperation: () => { throw new Error("player must not execute locally"); },
      onArrivalsPublished: (notice) => notices.push(notice),
      writeTimeoutMs: 50
    });

    globalThis.game = {
      user: player1,
      users: Object.assign([...users.values()], { get: (id) => users.get(id) }),
      socket: {
        emit: (_channel, payload) => {
          sentPayloads.push(payload);
          if (payload.type === "playerArrivalOperationRequest") {
            Promise.resolve().then(async () => {
              const prev = globalThis.game.user;
              globalThis.game.user = gmUser;
              await gmSocketApi.handleArrivalsPayload(payload, player1.id);
              globalThis.game.user = prev;
            });
          } else if (payload.type === "playerArrivalOperationResponse") {
            Promise.resolve().then(async () => {
              const prev = globalThis.game.user;
              globalThis.game.user = player1;
              await playerSocketApi.handleArrivalsPayload(payload, gmUser.id);
              globalThis.game.user = prev;
            });
          }
        }
      }
    };

    const socketVote = await playerSocketApi.requestArrivalOperation({
      operationId: "socket-vote-1",
      holdingId: store.get().holdings[0].id,
      expectedRevision: store.get().meta.revision,
      action: "vote",
      payload: { groupId: soloGroupId, choice: "accept" }
    });
    assert.equal(socketVote.ok, true);
    assert.equal(socketVote.voteSummary.accept, 1);

    // Lost response after emit resolves as OUTCOME_UNKNOWN (not silent TIMEOUT/AUTHORITY_OFFLINE)
    const silentSocket = { emit() {} };
    const savedSocket = globalThis.game.socket;
    globalThis.game.socket = silentSocket;
    await assert.rejects(
      playerSocketApi.requestArrivalOperation({
        operationId: "socket-lost-1",
        holdingId: store.get().holdings[0].id,
        expectedRevision: store.get().meta.revision,
        action: "vote",
        payload: { groupId: soloGroupId, choice: "abstain" }
      }),
      (err) => err?.code === "outcome-unknown" && err?.retryable === true
    );
    globalThis.game.socket = savedSocket;

    // Non-GM arrivalsPublishedNotice is ignored; GM notice triggers listener
    await playerSocketApi.handleArrivalsPayload({ type: "arrivalsPublishedNotice", holdingId: "h", groupIds: ["g1"], gmId: player2.id }, player2.id);
    assert.equal(notices.length, 0, "non-GM arrivalsPublishedNotice must be ignored");
    await playerSocketApi.handleArrivalsPayload({ type: "arrivalsPublishedNotice", holdingId: "h", groupIds: ["g1"], gmId: gmUser.id }, gmUser.id);
    assert.equal(notices.length, 1, "GM arrivalsPublishedNotice notifies player listener");

    // 7. Tenday events integration: prepareTendayRandomEvents expires old groups & attaches new drafts
    const tendayHolding = mergeHoldingDefaults({
      id: "tenday-arr",
      people: {
        list: Array.from({ length: 25 }, (_, i) => ({ id: `r-${i}`, name: `Житель ${i}` })),
        arrivals: [{
          id: "old-open",
          status: "open",
          title: "Старая группа",
          createdAtQd: 0,
          expiresAtQd: 40,
          members: [makeFakeMember("Старый гость")]
        }]
      },
      gm: { calendaria: { lastQd: 40 }, modifiers: { reputation: 0 } }
    });
    const fakeApp = {
      ...BuildingProductionDomain,
      _safeNumber: (v, f = 0) => (Number.isFinite(Number(v)) ? Number(v) : f),
      _buildingStatus: () => ({ value: "built" }),
      _gmSettlementModifiers: () => ({ reputation: 0 }),
      _calculateMorale: () => 20
    };
    const tendayRes = prepareTendayRandomEvents(fakeApp, tendayHolding, { periods: 1, operationId: "td-1", morale: 20 });
    assert.equal(tendayRes.expiredArrivalGroups.length, 1, "prepareTendayRandomEvents expires stale arrival groups");
    assert.ok(tendayRes.warnings.some((w) => w.includes("Не дождались решения")), "expired open group adds warning");
    assert.equal(tendayHolding.people.arrivalArchive.some((g) => g.id === "old-open" && g.status === "expired"), true);

    const regional = clone(tendayHolding);
    regional.overview.region = "port";
    const world = { catalog: { eventRegions: [{ value: "port", countryId: "coast" }],
      marketEconomy: { countries: [{ id: "coast", population: { cultures: { Берег: 1 } } }] } } };
    const oldRandom = Math.random;
    try {
      Math.random = () => 0.95;
      const events = prepareTendayRandomEvents({ ...fakeApp, _reputationSummary: () => ({ total: 1 }) }, regional,
        { data: world, morale: 30 });
      assert.equal(events.generatedArrivalGroups[0].members[0].culture, "Берег");
    } finally {
      Math.random = oldRandom;
    }

    const batchSource = clone(tendayHolding);
    batchSource.gm.calendaria.lastQd = 0;
    batchSource.people.arrivals = [{ id: "old", status: "open", expiresAtQd: 80, members: [makeFakeMember("А")] }];
    const batch = await prepareSequentialTendays({ holdingId: batchSource.id, qd: 80, data: { holdings: [batchSource] },
      prepareSingle: async ({ data }) => {
        const preparedHolding = clone(data.holdings[0]);
        const before = preparedHolding.gm.calendaria.lastQd;
        const after = before + 40;
        preparedHolding.gm.calendaria.lastQd = after;
        const events = prepareTendayRandomEvents(fakeApp, preparedHolding, { morale: 20 });
        if (!before) appendArrivalGroups(preparedHolding, [{ id: "new", status: "draft", expiresAtQd: 80, members: [makeFakeMember("Б")] }]);
        return { ok: true, preparedHolding, events, clock: { before, after, beforePeriod: before / 40 }, report: { ledger: [] } };
      } });
    assert.equal(batch.preparedHolding.people.arrivals.find((group) => group.id === "new").expiresAtQd, 120);
    assert.deepEqual(batch.events.expiredArrivalGroups.map((group) => group.id), ["old"]);
    assert.match(batch.events.warnings.join(" "), /Не дождались.*: 1/);

    // 8. Step 4: Hiring Agency profile normalization, instance-edit validation, and idempotent monthly candidate generation
    const agencyBuilding = { id: "agency-custom", templateId: "hiring-agency", name: "Агентство Найма", hiringProfile: "invalid-value" };
    normalizeBuilding(agencyBuilding);
    assert.equal(agencyBuilding.hiringProfile, "any", "invalid hiringProfile normalizes to 'any'");

    const nonAgencyBuilding = { id: "smithy-1", templateId: "smithy", name: "Кузница" };
    normalizeBuilding(nonAgencyBuilding);
    assert.equal(
      describeInstanceFields(agencyBuilding, BUILDING_FIELD_POLICY.player, { holding: tendayHolding, user: player1 })[0].fields.some((f) => f.path === "hiringProfile"),
      true,
      "hiring-agency exposes hiringProfile field to authorized player/GM"
    );
    assert.equal(
      describeInstanceFields(nonAgencyBuilding, BUILDING_FIELD_POLICY.gm, { holding: tendayHolding, user: gmUser })[0].fields.some((f) => f.path === "hiringProfile"),
      false,
      "non-agency buildings do not expose hiringProfile field"
    );

    const editHolding = mergeHoldingDefaults({
      id: "h-agency-edit",
      visibility: "public",
      gm: { playersCanEditBuildings: true },
      buildings: { list: [clone(agencyBuilding)] }
    });
    const patchedOk = instanceEditCommand({
      command: { action: "patch", args: { hiringProfile: "crew" } },
      holding: editHolding,
      building: editHolding.buildings.list[0],
      user: player1
    });
    assert.ok(patchedOk);
    assert.equal(editHolding.buildings.list[0].hiringProfile, "crew");
    assert.throws(() => instanceEditCommand({
      command: { action: "patch", args: { hiringProfile: "pirates" } },
      holding: editHolding,
      building: editHolding.buildings.list[0],
      user: player1
    }), /Недопустимый профиль найма/);

    const agencyRunHolding = mergeHoldingDefaults({ id: "h-agency-gen", people: { list: [], arrivals: [], arrivalArchive: [] } });
    const gen1 = generateHiringAgencyArrivals(agencyRunHolding, { id: "agency-custom", name: "Бюро Найма", hiringProfile: "crew" }, {
      monthIndex: 2,
      periodKey: "tenday:6",
      currentQd: 240,
      random: () => 0.1, // triggers 2 groups
      generateMembers: ({ arrival, quantity }) => Array.from({ length: quantity }, (_, i) => makeFakeMember(`Моряк ${i}`, arrival))
    });
    assert.equal(gen1.skippedDuplicate, false);
    assert.equal(gen1.groups.length, 2);
    assert.equal(gen1.groups.every((g) => g.source === "hiring-agency" && g.status === "draft" && g.expiresAtQd === 280), true);
    assert.equal(gen1.groups[0].members[0].background, "crew");
    appendArrivalGroups(agencyRunHolding, gen1.groups);
    assert.equal(agencyRunHolding.people.list.length, 0, "Hiring Agency never adds residents directly to people.list");
    const genDup = generateHiringAgencyArrivals(agencyRunHolding, { id: "agency-custom", name: "Бюро Найма", hiringProfile: "crew" }, {
      monthIndex: 2,
      periodKey: "tenday:6",
      currentQd: 240,
      random: () => 0.1,
      generateMembers: ({ arrival, quantity }) => Array.from({ length: quantity }, (_, i) => makeFakeMember(`Дубль ${i}`, arrival))
    });
    assert.equal(genDup.skippedDuplicate, true, "repeat generation for same agency and monthIndex is idempotent");
    assert.equal(genDup.groups.length, 0);

    const hidden = generateHiringAgencyArrivals(agencyRunHolding, { id: "secret", visibility: "gm", name: "Тайное бюро", hiringProfile: "crew" },
      { monthIndex: 3, generateMembers: deterministicGenerator, random: () => 0.5 });
    const published = clone(agencyRunHolding);
    published.people.arrivals = hidden.groups.map((group) => ({ ...group, status: "open" }));
    assert.equal(published.people.arrivals[0].sourceLabel, "Частный наём");
    for (const detail of ["Тайное бюро", hidden.profileLabel]) {
      assert.equal(JSON.stringify(projectArrivalsForUser(published, player1)).includes(detail), false);
      assert.equal(JSON.stringify(buildArrivalsBoardContext(published, { user: player1 })).includes(detail), false);
      assert.ok(buildArrivalsBoardContext(published, { user: gmUser }).openGroups[0].gmSecret.includes(detail));
    }

    const boardHolding = mergeHoldingDefaults({
      id: "h-board",
      name: "Лапута",
      visibility: "public",
      gm: { calendaria: { lastQd: 40 } },
      buildings: { list: [{ id: "h1", lifecycle: "active", condition: "intact", constructionStatus: "built", housing: { capacity: 5 } }] },
      people: {
        list: [{ id: "p-live", name: "Житель 1" }],
        arrivals: [
          {
            id: "arr-draft",
            status: "draft",
            title: "Секретный шпион",
            publicHook: "Публичный повод черновика",
            gmSecret: "ТАЙНЫЙ_ЗАГОВОР_ЧЕРНОВИКА",
            rollMeta: { successIndex: 1, d100: 12, rawChance: 86, effectiveChance: 86, excessChance: 0 },
            members: [makeFakeMember("Шпион")]
          },
          {
            id: "arr-open",
            status: "open",
            kind: "family",
            indivisible: true,
            title: "Семья Келлер",
            publicHook: "Ищут новый дом",
            gmSecret: "ТАЙНЫЙ_ДОЛГ_СЕМЬИ",
            expiresAtQd: 80,
            members: [makeFakeMember("Марта Келлер", "кузнец"), makeFakeMember("Отто Келлер", "плотник")],
            votes: { [player1.id]: { choice: "accept", at: "2026-01-01T00:00:00.000Z" } }
          }
        ],
        arrivalArchive: [
          { id: "arr-old", status: "rejected", title: "Отклонённый гость", gmSecret: "СЕКРЕТ_АРХИВА", members: [makeFakeMember("Старый")] }
        ]
      }
    });
    const gmBoard = buildArrivalsBoardContext(boardHolding, { user: gmUser, revision: 7, showArchive: true });
    assert.equal(gmBoard.canManage, true);
    assert.equal(gmBoard.draftCount, 1);
    assert.equal(gmBoard.openCount, 1);
    assert.equal(gmBoard.totalPendingCount, 2);
    assert.equal(gmBoard.draftGroups[0].gmSecret, "ТАЙНЫЙ_ЗАГОВОР_ЧЕРНОВИКА");
    assert.equal(gmBoard.openGroups[0].gmSecret, "ТАЙНЫЙ_ДОЛГ_СЕМЬИ");
    assert.equal(gmBoard.archiveCount, 1);

    const playerBoard = buildArrivalsBoardContext(boardHolding, { user: player1, revision: 7, showArchive: true });
    assert.equal(playerBoard.canManage, false);
    assert.equal(playerBoard.draftCount, 0);
    assert.equal(playerBoard.openCount, 1);
    assert.equal(playerBoard.totalPendingCount, 1);
    assert.equal(playerBoard.showArchive, false);
    assert.equal(playerBoard.archiveCount, 0);
    assert.equal(playerBoard.openGroups[0].myVote, "accept");
    assert.equal(playerBoard.openGroups[0].votedAccept, true);
    assert.equal(playerBoard.openGroups[0].indivisible, true);
    const playerBoardJson = JSON.stringify(playerBoard);
    assert.equal(playerBoardJson.includes("ТАЙНЫЙ_ЗАГОВОР_ЧЕРНОВИКА"), false, "player board must never leak draft gmSecret");
    assert.equal(playerBoardJson.includes("ТАЙНЫЙ_ДОЛГ_СЕМЬИ"), false, "player board must never leak open gmSecret");
    assert.equal(playerBoardJson.includes("СЕКРЕТ_АРХИВА"), false, "player board must never leak archive");
    assert.equal(playerBoardJson.includes("Секретный шпион"), false, "player board must never leak draft group");

    const parsedEdit = parseArrivalMemberRows([{ memberId: "keep-id", name: "Марта Новая", background: "оружейник", age: 35, traitsText: "А | Б" }], [
      { id: "keep-id", name: "Марта", attributes: { strength: 5, agility: 3, wits: 2, empathy: 2 }, notes: "Особая заметка" }
    ]);
    assert.equal(parsedEdit.ok, true);
    assert.equal(parsedEdit.members[0].id, "keep-id", "editing member lines preserves existing member ID");
    assert.equal(parsedEdit.members[0].attributes.strength, 5, "editing member lines preserves existing attributes");
    assert.equal(parsedEdit.members[0].notes, "Особая заметка", "editing member lines preserves existing notes");
    assert.equal(parsedEdit.members[0].background, "оружейник");
    // Deleting line 1 or reordering members must preserve each surviving member's own identity and attributes
    const twoMembers = [
      { id: "m-1", name: "Марта", sex: "Ж", attributes: { strength: 5, agility: 2, wits: 2, empathy: 2 }, notes: "Заметка Марты" },
      { id: "m-2", name: "Отто", sex: "М", attributes: { strength: 2, agility: 2, wits: 5, empathy: 3 }, notes: "Заметка Отто" }
    ];
    assert.equal(parsedEdit.members[0].traitsText, "А | Б");
    const renamed = { memberId: "m-2", name: "Марта | Новая", age: 31 };
    const afterDeleteFirst = parseArrivalMemberRows([renamed], twoMembers);
    assert.equal(afterDeleteFirst.members[0].notes, "Заметка Отто");
    assert.equal(afterDeleteFirst.ok, true);
    assert.equal(afterDeleteFirst.members[0].id, "m-2", "removing line 1 keeps line 2's own ID");
    assert.equal(afterDeleteFirst.members[0].sex, "М", "removing line 1 never copies line 1's sex");
    assert.equal(afterDeleteFirst.members[0].attributes.wits, 5, "removing line 1 keeps line 2's attributes");
    const afterReorder = parseArrivalMemberRows([renamed, { ...renamed, memberId: "m-1" }, { ...renamed, memberId: "" }], twoMembers);
    assert.equal(afterReorder.ok, true);
    assert.deepEqual(afterReorder.members.map((member) => member.id), ["m-2", "m-1", undefined]);
    assert.equal(afterReorder.members[2].notes, undefined);
    assert.equal(parseArrivalMemberRows([]).ok, false);
    assert.equal(parseArrivalMemberRows(Array(7).fill({ name: "A", age: 25 })).ok, false);
    for (const age of ["", "oops", 1.5, -1, 71]) assert.match(parseArrivalMemberRows([{ ...renamed, age }], twoMembers).reason, /возраст/);
    assert.equal(parseArrivalMemberRows([{ name: "Аэлин", race: "Эльф", age: 150 }]).ok, true, "elf age 150 is valid up to 200");
    assert.equal(parseArrivalMemberRows([{ name: "Аэлин", race: "Эльф", age: 201 }]).ok, false, "elf age > 200 is rejected");
    assert.equal(parseArrivalMemberRows([{ name: "Торин", race: "Дварф", age: 130 }]).ok, true, "dwarf age 130 is valid");

    // Pending OUTCOME_UNKNOWN retry on group A blocks unrelated mutations and is never cleared by another action
    const lockedHost = {
      _arrivalsBusy: false,
      _arrivalsError: "Ответ ГМа не получен",
      _pendingArrivalRetry: {
        operationId: "op-pending-a",
        holdingId: boardHolding.id,
        expectedRevision: 7,
        action: "vote",
        payload: { groupId: "arr-open", choice: "reject" }
      }
    };
    let leakedOtherCalls = 0;
    await handleArrivalsBoardAction(lockedHost, "arrival-vote", { dataset: { groupId: "arr-other", choice: "accept" } }, {
      holdingId: boardHolding.id,
      request: async () => { leakedOtherCalls += 1; return { ok: true }; }
    });
    assert.equal(leakedOtherCalls, 0, "new arrival writes are blocked while an OUTCOME_UNKNOWN retry is pending");
    assert.equal(lockedHost._pendingArrivalRetry?.operationId, "op-pending-a", "pending OUTCOME_UNKNOWN retry stays intact");
    assert.equal(buildArrivalsBoardContext(boardHolding, { user: player1, revision: 7, canRetry: true }).openGroups[0].canVote, false,
      "vote buttons are disabled while an OUTCOME_UNKNOWN retry is unresolved");

    // syncPendingArrivalRetry clears OUTCOME_UNKNOWN banner once live data confirms the vote
    const retryHost = {
      _arrivalsBusy: false,
      _arrivalsError: "Ответ ГМа не получен",
      _pendingArrivalRetry: {
        operationId: "op-retry-1",
        holdingId: boardHolding.id,
        expectedRevision: 7,
        action: "vote",
        payload: { groupId: "arr-open", choice: "accept" }
      }
    };
    assert.equal(syncPendingArrivalRetry(retryHost, boardHolding, player1), true, "confirmed vote clears OUTCOME_UNKNOWN retry banner");
    assert.equal(retryHost._pendingArrivalRetry, null);
    assert.equal(retryHost._arrivalsError, "");

    // 10. Step 3 & Step 5: SkyholdArrivalsApp lifecycle + SkyholdTendayApp fullscreen & arrivals council step
    const prevFoundry = globalThis.foundry;
    const prevHooks = globalThis.Hooks;
    const prevWindow = globalThis.window;
    const hooksMap = new Map();
    let hookSeq = 0;
    globalThis.Hooks = {
      on(event, fn) {
        hookSeq += 1;
        hooksMap.set(hookSeq, { event, fn });
        return hookSeq;
      },
      off(_event, id) {
        hooksMap.delete(id);
      }
    };
    globalThis.foundry = {
      applications: {
        api: {
          ApplicationV2: class MockAppV2 {
            constructor() { this.rendered = false; this.element = null; this.position = {}; }
            async _prepareContext() { return {}; }
            async _onRender() {}
            async _onClose() {}
            async render() { this.rendered = true; return this; }
            setPosition(pos) { this.position = { ...this.position, ...pos }; return this.position; }
            async close() { await this._onClose({}); this.rendered = false; }
          },
          HandlebarsApplicationMixin: (Base) => Base
        }
      }
    };
    globalThis.window = { innerWidth: 1600, innerHeight: 960 };
    try {
      const { SkyholdArrivalsApp } = await import("../apps/arrivals-app.js");
      const { SkyholdTendayApp } = await import("../apps/tenday-app.js");
      const { SkyholdData } = await import("../data/store.js");
      const origView = SkyholdData.view;
      let revision = 11;
      SkyholdData.view = () => ({ meta: { revision }, holdings: [boardHolding] });
      try {
        const a1 = SkyholdArrivalsApp.open({ holdingId: boardHolding.id });
        const a2 = SkyholdArrivalsApp.open({ holdingId: boardHolding.id });
        assert.equal(a1, a2, "SkyholdArrivalsApp deduplicates open windows per holdingId");
        globalThis.game.user = player1;
        const playerAppCtx = await a1._prepareContext({});
        assert.equal(playerAppCtx.hasHolding, true);
        assert.equal(playerAppCtx.board.draftCount, 0);
        assert.equal(playerAppCtx.board.openCount, 1);
        const open = boardHolding.people.arrivals.find((group) => group.id === "arr-open");
        const vote = open.votes[player1.id];
        delete open.votes[player1.id];
        let observedBusy;
        await handleArrivalsBoardAction(a1, "arrival-vote", { dataset: { groupId: open.id, choice: "accept" } }, {
          holdingId: boardHolding.id, request: async () => {
            observedBusy = a1._arrivalsBusy;
            open.votes[player1.id] = vote;
            for (const hook of hooksMap.values()) if (hook.event === "fblSkyholdDataChanged") hook.fn();
            throw Object.assign(new Error("timeout"), { code: COMMAND_ERROR.OUTCOME_UNKNOWN });
          }
        });
        assert.equal(observedBusy, true);
        assert.equal(a1._pendingArrivalRetry, null);
        assert.equal(a1._arrivalsError, "");
        globalThis.game.user = gmUser;
        let unconfirmedWrites = 0;
        for (const action of ["arrival-decide", "arrival-dismiss"]) {
          await handleArrivalsBoardAction(a1, action, { dataset: { groupId: open.id, decision: "accept" } }, {
            holdingId: boardHolding.id, request: async () => { unconfirmedWrites++; }
          });
        }
        assert.equal(unconfirmedWrites, 0);
        const oldUi = globalThis.ui;
        let warning, expected;
        globalThis.ui = { notifications: { warn: (message) => { warning = message; } } };
        globalThis.foundry.applications.api.DialogV2 = { prompt: async () => { revision++; return { note: "" }; } };
        try {
          await handleArrivalsBoardAction(a1, "arrival-decide", { dataset: { groupId: open.id, decision: "accept" } }, {
            holdingId: boardHolding.id, request: async (operation) => {
              expected = operation.expectedRevision;
              if (expected !== revision) throw Object.assign(new Error(), { code: COMMAND_ERROR.CONFLICT });
              return { ok: true };
            }
          });
          assert.equal(expected, 11);
          assert.match(warning, /диалог был открыт/);
        } finally { globalThis.ui = oldUi; }
        await a1.close();
        assert.equal(SkyholdArrivalsApp.instances.has(boardHolding.id), false, "closing SkyholdArrivalsApp removes instance");
        assert.equal(hooksMap.size, 0, "closing SkyholdArrivalsApp cleans up fblSkyholdDataChanged hook");

        // Step 5: SkyholdTendayApp fullscreen toggle, 5-step guided navigation, event-card privacy & embedded arrivals board
        globalThis.game.user = gmUser;
        const tendayApp = new SkyholdTendayApp({ holdingId: boardHolding.id });
        tendayApp.phase = "result";
        tendayApp.prepared = {
          ok: true,
          holdingId: boardHolding.id,
          holdingName: boardHolding.name,
          qd: 40,
          report: { work: [] },
          changeSet: {},
          events: {
            entries: [],
            events: [
              {
                period: 1,
                kind: "external",
                title: "Публичный слух о купцах",
                text: "Купцы говорят о поселении.",
                visibility: "public",
                newcomer: true,
                arrivalRoll: 12,
                arrivalChance: 86,
                arrivalUpgraded: "family",
                arrivalGroupId: "arr-draft",
                effects: []
              },
              {
                period: 1,
                kind: "external",
                title: "Публичное событие с открытой группой",
                text: "К воротам подошла семья.",
                visibility: "public",
                newcomer: true,
                arrivalRoll: 20,
                arrivalChance: 86,
                arrivalUpgraded: "family",
                arrivalGroupId: "arr-open",
                effects: []
              }
            ]
          }
        };
        const ctx1 = await tendayApp._prepareContext({});
        assert.deepEqual(ctx1.tabs.map((t) => t.id), ["summary", "economy", "events", "arrivals", "changes"],
          "Tenday Council exposes all 5 guided tabs including embedded arrivals");
        const arrTab = ctx1.tabs.find((t) => t.id === "arrivals");
        assert.equal(arrTab.badgeCount, 2, "GM sees draft + open count on Tenday Arrivals tab badge");
        assert.match(ctx1.eventResults[0].arrivalSummaryText, /в черновике ГМа/);
        assert.match(ctx1.eventResults[1].arrivalSummaryText, /на голосовании/);
        assert.equal(ctx1.hasPrevStep, false);
        assert.equal(ctx1.hasNextStep, true);
        assert.equal(ctx1.isFullscreen, false);

        // Player Tenday Council must never leak GM roll details or draft existence on public external events
        globalThis.game.user = player1;
        const playerTendayCtx = await tendayApp._prepareContext({});
        assert.equal(playerTendayCtx.eventResults[0].showArrivalSummary, false, "player must not see unpublished draft arrival summary on external event");
        assert.equal(playerTendayCtx.eventResults[1].showArrivalSummary, true, "player sees neutral open-voting notice once group is published");
        assert.match(playerTendayCtx.eventResults[1].arrivalSummaryText, /открыто голосование/);
        const playerTendayJson = JSON.stringify(playerTendayCtx.eventResults);
        assert.equal(playerTendayJson.includes("d100"), false, "player event results must never leak d100 roll");
        assert.equal(playerTendayJson.includes("черновик"), false, "player event results must never leak GM draft");
        assert.equal(playerTendayJson.includes("arr-draft"), false, "player event results must never leak draft groupId");
        globalThis.game.user = gmUser;

        tendayApp._stepTab(null, 1);
        assert.equal(tendayApp.activeTab, "economy");
        tendayApp._stepTab(null, 1);
        assert.equal(tendayApp.activeTab, "events");
        tendayApp._stepTab(null, 1);
        assert.equal(tendayApp.activeTab, "arrivals");

        tendayApp.rendered = true;
        tendayApp.position = { width: 940, height: 760, left: 103, top: 62 };
        tendayApp.element = { isConnected: true, getBoundingClientRect: () => ({ ...tendayApp.position }) };
        tendayApp._toggleFullscreen();
        assert.equal(tendayApp.fullscreen, true);
        assert.equal(tendayApp.position.width, 1568);
        assert.equal(tendayApp.position.height, 928);
        tendayApp._toggleFullscreen();
        assert.equal(tendayApp.fullscreen, false);
        assert.equal(tendayApp.position.width, 940);
        assert.equal(tendayApp.position.height, 760);
        for (const [width, height] of [[940, 760], [1120, 800]]) {
          const normal = { width, height, left: 103, top: 62 };
          tendayApp.position = { ...normal };
          tendayApp._toggleFullscreen();
          tendayApp._toggleFullscreen();
          assert.deepEqual(tendayApp.position, normal);
        }
        // U1 regression: fullscreen on narrow viewports (768x540) must fit strictly inside the viewport.
        {
          const prevW = globalThis.window.innerWidth;
          const prevH = globalThis.window.innerHeight;
          try {
            globalThis.window.innerWidth = 768;
            globalThis.window.innerHeight = 540;
            const normal = { width: 700, height: 500, left: 24, top: 20 };
            tendayApp.position = { ...normal };
            tendayApp._toggleFullscreen();
            assert.equal(tendayApp.fullscreen, true);
            assert.ok(tendayApp.position.left >= 0 && tendayApp.position.top >= 0);
            assert.ok(tendayApp.position.left + tendayApp.position.width <= 768, "fullscreen width must fit narrow viewport");
            assert.ok(tendayApp.position.top + tendayApp.position.height <= 540, "fullscreen height must fit narrow viewport");
            assert.equal(tendayApp.position.width, 736);
            assert.equal(tendayApp.position.height, 508);
            tendayApp._toggleFullscreen();
            assert.deepEqual(tendayApp.position, normal, "exiting narrow fullscreen restores the prior normal frame");

            // Fullscreen width matching DEFAULT_OPTIONS.position.width (940) must not be overridden back to the prior window width.
            globalThis.window.innerWidth = 970;
            globalThis.window.innerHeight = 240;
            const resizedNormal = { width: 800, height: 500, left: 24, top: 20 };
            tendayApp.position = { ...resizedNormal };
            tendayApp._lastWindowFrame = { ...resizedNormal };
            tendayApp._toggleFullscreen();
            assert.equal(tendayApp.fullscreen, true);
            assert.equal(tendayApp.position.width, 940, "fullscreen must apply available width even when it equals default width");
            assert.equal(tendayApp.position.height, 210);
            tendayApp._toggleFullscreen();
            assert.deepEqual(tendayApp.position, resizedNormal, "exiting fullscreen restores prior resized width");
          } finally {
            globalThis.window.innerWidth = prevW;
            globalThis.window.innerHeight = prevH;
          }
        }
        for (const [rendered, isConnected] of [[true, false], [false, true]]) {
          tendayApp.fullscreen = true;
          tendayApp.rendered = rendered;
          tendayApp.element.isConnected = isConnected;
          tendayApp.setPosition = () => assert.fail("Detached or closed window must not be repositioned");
          tendayApp._toggleFullscreen();
          delete tendayApp.setPosition;
        }
        tendayApp.rendered = true;
        tendayApp.element = null;

        // Preview phase locks new arrivals hint while showing current board
        tendayApp.phase = "preview";
        const previewCtx = await tendayApp._prepareContext({});
        assert.equal(previewCtx.arrivalsBoard.outcomesLocked, true);
        await tendayApp.close();
        assert.equal(hooksMap.size, 0, "closing SkyholdTendayApp cleans up all hooks");
      } finally {
        SkyholdData.view = origView;
      }
    } finally {
      globalThis.foundry = prevFoundry;
      globalThis.Hooks = prevHooks;
      globalThis.window = prevWindow;
    }
  } finally {
    globalThis.game = previousGame;
  }

  return { checked: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkArrivalsCharacterization();
  console.log("FBL Skyhold arrivals characterization: population tiers, formula, groups, privacy, executor and socket passed.");
}
