import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FinanceEconomyDomain } from "../apps/domains/finance/economy-domain.js";
import { ResidentDomain } from "../apps/domains/resident-domain.js";
import { AssignmentDomain } from "../apps/domains/assignment-domain.js";
import { ResidentGeneratorEventDomain } from "../apps/domains/events/resident/generator-events.js";
import { clearPersonReferences, normalizePerson } from "../data/normalizers/resident.js";
import { DEFAULT_SKYHOLD_DATA } from "../data/defaults/default-skyhold-data.js";
import { normalizeSkyholdData } from "../data/normalizers.js";
import { buildPlayerPatch, validatePlayerPatch } from "../data/player-write-guard.js";
import { buildPlannedWorkSlots, validateWorkAllocationPlan } from "../data/work-allocations.js";
import { DEFAULT_NORMAL_LABOR_QD, residentLaborCapacity } from "../data/labor-budget.js";
import { plannedWorkerQd } from "../engines/economy/finance-period.js";
import { SkyholdData } from "../data/store.js";
import { generateResidents, weightedPick } from "../generators/resident-generator.js";
import {
  getTraitDefinition,
  TRAIT_DEFINITIONS,
  TRAIT_POOLS,
  WONDERWORKER_TRAIT_CHANCE_PERCENT,
  WONDERWORKER_TRAIT_NAME
} from "../generators/trait-definitions.js";
import {
  AGE_GROUP_ATTRIBUTE_BUDGETS,
  normalizeResidentAttribute,
  outstandingAttributeKeys,
  resolveCatalogRaceId,
  workerTypeFromAttributes
} from "../generators/resident-rules.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function seededRandom(seed = 1) {
  let state = seed >>> 0;
  return () => {
    state = ((state * 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function withRandom(random, callback) {
  const original = Math.random;
  Math.random = random;
  try { return callback(); }
  finally { Math.random = original; }
}

function getProperty(source, propertyPath = "") {
  return String(propertyPath).split(".").reduce((value, key) => value?.[key], source);
}

function checkAttributeContracts() {
  assert.equal(normalizeResidentAttribute(99), 6);
  assert.equal(normalizeResidentAttribute(-4), 1);
  assert.equal(normalizeResidentAttribute(4.9), 4);
  assert.equal(normalizeResidentAttribute("bad", 3), 3);
  assert.equal(normalizeResidentAttribute(null, 3), 3);
  assert.equal(normalizeResidentAttribute("", 3), 3);
  assert.equal(workerTypeFromAttributes({ strength: 6, agility: 3, wits: 3, empathy: 3 }), "Силач");
  assert.equal(workerTypeFromAttributes({ strength: 5, agility: 5, wits: 5, empathy: 2 }), "Мастеровой", "manual bounded residents may retain story-only triple types");

  const missing = { id: "missing-attributes", age: 30, race: "Человек" };
  normalizePerson(missing);
  assert.deepEqual(missing.attributes, { strength: 3, agility: 3, wits: 3, empathy: 3 }, "legacy residents without attributes must receive a neutral usable profile");

  const extreme = { id: "extreme-attributes", age: 30, race: "Человек", attributes: { strength: 99, agility: -4, wits: 4.9, empathy: "bad" } };
  normalizePerson(extreme);
  assert.deepEqual(extreme.attributes, { strength: 6, agility: 1, wits: 4, empathy: 3 }, "stored resident attributes must be integer-clamped to 1..6");
}

function checkGeneratedPopulation() {
  const arrivals = ["settlers", "workers", "refugees", "specialists", "crew"];
  const ageModes = ["normal", "adults", "families", "young"];
  withRandom(seededRandom(0x51a7c0de), () => {
    for (const arrival of arrivals) {
      for (const ageMode of ageModes) {
        for (let batch = 0; batch < 25; batch += 1) {
          const residents = generateResidents({ quantity: 20, culture: "Нованд", arrival, ageMode, traitMode: "normal" });
          for (const person of residents) {
            const values = Object.values(person.attributes);
            assert.equal(values.every((value) => Number.isInteger(value) && value >= 1 && value <= 6), true, `${arrival}/${ageMode}: generated attributes must stay in 1..6`);
            assert.equal(values.reduce((sum, value) => sum + value, 0), AGE_GROUP_ATTRIBUTE_BUDGETS[person.ageGroup], `${arrival}/${ageMode}: generated budget must match age group`);
            assert.equal(outstandingAttributeKeys(person.attributes).length <= 2, true, `${arrival}/${ageMode}: the built-in generator cannot create triple types`);
            assert.equal(values.filter((value) => value === 6).length <= 1, true, `${arrival}/${ageMode}: at most one generated attribute may reach 6`);
            assert.equal(Object.hasOwn(person, "skill"), false, `${arrival}/${ageMode}: generated residents must not recreate the removed profession field`);
          }
        }
      }
    }
  });
}

function checkWonderworkerTrait() {
  assert.equal(WONDERWORKER_TRAIT_CHANCE_PERCENT, 0.1, "the exceptional generator chance must remain exactly 0.1 percent");
  assert.equal(getTraitDefinition(WONDERWORKER_TRAIT_NAME)?.category, "Сюжетная");
  const forced = withRandom(() => 0, () => generateResidents({ quantity: 1, arrival: "specialists", ageMode: "adults", traitMode: "normal" })[0]);
  assert.equal(forced.traitsText.split(/[,;\n]/).map((value) => value.trim()).includes(WONDERWORKER_TRAIT_NAME), true, "the rare successful roll must add Wonderworker independently of the ordinary trait count");
  const missed = withRandom(() => 0.5, () => generateResidents({ quantity: 1, arrival: "specialists", ageMode: "adults", traitMode: "normal" })[0]);
  assert.equal(missed.traitsText.includes(WONDERWORKER_TRAIT_NAME), false);
  const giftedChild = withRandom(() => 0, () => generateResidents({ quantity: 1, arrival: "settlers", ageMode: "families", traitMode: "normal" })[0]);
  assert.equal(giftedChild.ageGroup, "Ре");
  assert.equal(giftedChild.traitsText, WONDERWORKER_TRAIT_NAME, "the exceptional 0.1-percent roll applies to children even though ordinary child traits stay disabled");
  const traitsDisabled = withRandom(() => 0, () => generateResidents({ quantity: 1, arrival: "specialists", ageMode: "adults", traitMode: "none" })[0]);
  assert.equal(traitsDisabled.traitsText.includes(WONDERWORKER_TRAIT_NAME), false, "the explicit no-traits mode must remain authoritative");
}

function checkTraitFlavor() {
  assert.equal(TRAIT_DEFINITIONS.every((trait) => String(trait.description ?? "").trim().length >= 20), true, "every built-in trait needs a useful player-facing description");
  assert.equal(TRAIT_DEFINITIONS.some((trait) => /[+-]\s*\d+\s*%|куб(?:а|ов)?|ед\.\s*работы|производственн\w*\s+профил/i.test(trait.description)), false, "trait tooltips must describe personality rather than expose worker-engine arithmetic");
  for (const name of ["Терпеливый", "Любознательный", "Зоркий", "Душа компании", "Неуклюжий", "Злопамятный"]) {
    assert.ok(getTraitDefinition(name), `${name} must remain available as a roleplay trait`);
  }
  const knownNames = new Set(TRAIT_DEFINITIONS.map((trait) => trait.name));
  assert.equal(Object.values(TRAIT_POOLS).flat().every((name) => knownNames.has(name)), true, "every generated trait pool entry must resolve to a definition");
}

function checkRegionalGeneration() {
  const holding = { id: "port", overview: { region: "bay" } };
  const country = { id: "island", label: "Остров", visibility: "gm",
    population: { cultures: { Берег: 1 }, races: { elf: 1 }, faiths: { Море: 1 } },
    arrivals: { localSharePct: 100, neighborSharePct: 0, arrivalWeights: { crew: 1, settlers: 0 } } };
  const race = { id: "elf", label: "Морской эльф", sexMode: "neutral", subraces: { Риф: 1 },
    countrySharePct: 0, ownFaithWeights: { Луна: 1 } };
  const data = { holdings: [holding], catalog: { eventRegions: [{ value: "bay", countryId: country.id }],
    races: [race], marketEconomy: { countries: [country] } } };
  const options = { holding, data, isGM: true, arrival: "regional", quantity: 5 };
  const generate = () => generateResidents({ ...options, random: seededRandom(42) }).map(({ id, ...person }) => person);
  const residents = generate();
  assert.deepEqual(generate(), residents, "seed controls every non-ID field");
  for (const person of residents) {
    assert.deepEqual([person.culture, person.race, person.sex, person.subrace, person.belief],
      ["Берег", "Морской эльф", "Н", "Риф", "Луна"]);
    assert.match(person.notes, /Команда корабля/);
  }
  const original = structuredClone(data);
  const oldView = SkyholdData.view;
  const oldGame = globalThis.game;
  const oldFoundry = globalThis.foundry;
  try {
    globalThis.game = { user: { isGM: true } };
    globalThis.foundry = { utils: { getProperty } };
    SkyholdData.view = () => data;
    const harness = { ...ResidentGeneratorEventDomain, activeHoldingId: holding.id,
      generatorConfig: { quantity: 1, arrival: "regional" }, requestRender() {} };
    withRandom(seededRandom(13), () => {
      harness._onGenerateResidents({ preventDefault() {} });
      assert.equal(harness.generatorPreview[0].belief, "Луна");
      const actor = harness._residentFromActorGenerated({ name: "Капитан", system: { culture: "Своя", sex: "Ж" } }, holding, data);
      assert.deepEqual([actor.name, actor.culture, actor.sex, actor.race, actor.subrace, actor.belief],
        ["Капитан", "Своя", "Ж", "Морской эльф", "Риф", "Луна"]);
      const otherRaceActor = harness._residentFromActorGenerated({ name: "Разведчик", system: { race: "Гоблин" } }, holding, data);
      assert.deepEqual([otherRaceActor.race, otherRaceActor.raceId, otherRaceActor.subrace], ["Гоблин", "goblin", "-"],
        "Actor explicit race override must resolve race-matched defaults and not inherit an unrelated regional subrace");
      assert.ok(otherRaceActor.age <= 40, "Actor explicit goblin race must generate goblin age range");
      const holdingB = { id: "other", overview: { region: "bay" }, people: { list: [] } };
      harness.activeHoldingId = holdingB.id;
      let wroteToOtherHolding = false;
      harness._updateActiveHolding = async () => { wroteToOtherHolding = true; return true; };
      const oldUi = globalThis.ui;
      globalThis.ui = { notifications: { warn() {}, info() {}, error() {} } };
      try {
        harness._onAcceptGeneratedResidents({ preventDefault() {} });
      } finally {
        globalThis.ui = oldUi;
      }
      assert.equal(wroteToOtherHolding, false, "switching holding must block accepting another holding's generated preview");
      assert.equal(harness.generatorPreview.length, 0, "stale preview from another holding must be cleared");
    });
    assert.deepEqual(data, original);
  } finally {
    SkyholdData.view = oldView;
    globalThis.game = oldGame;
    globalThis.foundry = oldFoundry;
  }
  const renamedDwarfData = {
    catalog: {
      eventRegions: [{ value: "bay", countryId: "mines" }],
      races: [{ id: "dwarf", label: "Камнерождённый", sexMode: "neutral", subraces: {}, countrySharePct: 100 }],
      marketEconomy: { countries: [{ id: "mines", population: { cultures: { Тиробор: 1 }, races: { dwarf: 1 }, faiths: { Камень: 1 } } }] }
    }
  };
  const renamedDwarf = generateResidents({
    holding, data: renamedDwarfData, ageMode: "adults", quantity: 1, random: seededRandom(17)
  })[0];
  assert.equal(renamedDwarf.race, "Камнерождённый");
  assert.equal(renamedDwarf.raceId, "dwarf");
  assert.ok(renamedDwarf.age >= 60 && renamedDwarf.age < 100, "renamed dwarf adult age must use dwarf thresholds");
  assert.equal(renamedDwarf.ageGroup, "Вз", "renamed dwarf adult ageGroup must match dwarf thresholds");
  assert.equal(Object.values(renamedDwarf.attributes).reduce((sum, v) => sum + v, 0), 14, "renamed dwarf adult attribute budget must be 14");
  const normalizedDwarf = structuredClone(renamedDwarf);
  normalizePerson(normalizedDwarf);
  assert.equal(normalizedDwarf.ageGroup, "Вз", "normalizePerson must preserve dwarf ageGroup for renamed race labels");
  assert.equal(normalizedDwarf.raceId, "dwarf");

  // M1: substring in custom race label ("Норки" contains "орк") must never hijack canonical raceId.
  const norkiData = {
    catalog: {
      eventRegions: [{ value: "bay", countryId: "woods" }],
      races: [{ id: "elf", label: "Норки", sexMode: "binary", subraces: { Горка: 1 }, countrySharePct: 100 }],
      marketEconomy: { countries: [{ id: "woods", population: { cultures: { Нованд: 1 }, races: { elf: 1 }, faiths: { Лес: 1 } } }] }
    }
  };
  const norki = generateResidents({
    holding, data: norkiData, ageMode: "adults", quantity: 1, random: () => 0.45
  })[0];
  assert.equal(norki.race, "Норки");
  assert.equal(norki.raceId, "elf");
  assert.ok(norki.age >= 30 && norki.age < 90, "renamed elf adult age must stay within elf range");
  assert.equal(norki.ageGroup, "Вз", "substring 'орк' in custom race/subrace must not downgrade elf to thinOrc");
  const normalizedNorki = structuredClone(norki);
  normalizePerson(normalizedNorki);
  assert.equal(normalizedNorki.raceId, "elf");
  assert.equal(normalizedNorki.ageGroup, "Вз");

  // M2: catalog-aware race resolution & generator preview race edit synchronization.
  const sidyCatalog = [{ id: "elf", label: "Сиды" }, { id: "elf", label: "Норки" }];
  assert.equal(resolveCatalogRaceId("Сиды", "", [{ id: "elf", label: "Сиды" }]), "elf");
  assert.equal(resolveCatalogRaceId("Норки", "", sidyCatalog), "elf", "exact catalog label match beats substring detection");
  const previewHarness = {
    ...ResidentGeneratorEventDomain,
    _contextData: { catalog: { races: [{ id: "elf", label: "Сиды" }] } },
    generatorPreview: [{ name: "Иван", age: 55, ageGroup: "Ст", race: "Человек", raceId: "human", subrace: "Горец" }],
    requestRender() {}
  };
  const oldGameForEdit = globalThis.game;
  globalThis.game = { user: { isGM: true } };
  try {
    previewHarness._onGeneratedPersonFieldChange({
      preventDefault() {},
      currentTarget: { dataset: { generatorPersonIndex: "0", generatorPersonField: "race" }, type: "text", value: "Сиды" }
    });
  } finally {
    globalThis.game = oldGameForEdit;
  }
  assert.equal(previewHarness.generatorPreview[0].raceId, "elf");
  assert.equal(previewHarness.generatorPreview[0].ageGroup, "Вз");
  assert.equal(previewHarness.generatorPreview[0].subrace, "-");

  // Live smoke T2 regression: player with playersCanEditResidents=true changing race to renamed elf "Сиды"
  // produces derived ageGroup change ("Ст" -> "Вз") via normalizeSkyholdData and must pass validatePlayerPatch.
  const playerBase = normalizeSkyholdData({
    ...structuredClone(DEFAULT_SKYHOLD_DATA),
    meta: { ...DEFAULT_SKYHOLD_DATA.meta, revision: 1 },
    catalog: { ...structuredClone(DEFAULT_SKYHOLD_DATA.catalog), races: [{ id: "elf", label: "Сиды" }] },
    holdings: [{
      id: "h-pub",
      name: "Лапута",
      visibility: "public",
      gm: { playersCanEditResidents: true },
      people: { list: [{ id: "p-55", name: "Степан", age: 55, race: "Человек", raceId: "human", subrace: "Горец", ageGroup: "Ст" }] }
    }]
  });
  const playerProposed = structuredClone(playerBase);
  const editedPerson = playerProposed.holdings[0].people.list[0];
  editedPerson.race = "Сиды";
  editedPerson.raceId = resolveCatalogRaceId("Сиды", editedPerson.subrace, playerProposed.catalog.races);
  editedPerson.subrace = "-";
  const normalizedProposed = normalizeSkyholdData(playerProposed);
  assert.equal(normalizedProposed.holdings[0].people.list[0].ageGroup, "Вз");
  const playerRacePatch = buildPlayerPatch(playerBase, normalizedProposed);
  assert.ok(playerRacePatch.changes.some((c) => c.path.endsWith(".ageGroup")), "patch must carry derived ageGroup");
  assert.equal(validatePlayerPatch(playerBase, playerRacePatch, "player-1").ok, true,
    "player resident race edit with derived ageGroup transition must pass player-write-guard");
  const spoofedGroup = structuredClone(playerBase);
  spoofedGroup.holdings[0].people.list[0].ageGroup = "Мл";
  assert.equal(validatePlayerPatch(playerBase, buildPlayerPatch(playerBase, spoofedGroup), "player-1").ok, false,
    "player cannot spoof ageGroup inconsistent with age and race");
  const deniedBase = structuredClone(playerBase);
  deniedBase.holdings[0].gm.playersCanEditResidents = false;
  assert.equal(validatePlayerPatch(deniedBase, playerRacePatch, "player-1").ok, false,
    "player without playersCanEditResidents cannot edit race or ageGroup");

  // m1: prototype property culture names must not crash resident generation.
  for (const protoCulture of ["constructor", "toString", "__proto__"]) {
    const protoData = {
      catalog: {
        eventRegions: [{ value: "bay", countryId: "proto" }],
        marketEconomy: { countries: [{ id: "proto", population: { cultures: { [protoCulture]: 1 }, races: { human: 1 } } }] }
      }
    };
    const protoResident = generateResidents({ holding, data: protoData, quantity: 1, random: seededRandom(9) })[0];
    assert.ok(protoResident.name.includes(" "), `culture '${protoCulture}' must safely fall back to built-in name pool`);
  }

  assert.equal(weightedPick({ good: 1, bad: Number.POSITIVE_INFINITY, nan: Number.NaN }, () => 1), "good",
    "weightedPick must ignore non-finite weights and clamp out-of-range RNG rolls");
  race.countrySharePct = 100;
  assert.equal(generate()[0].belief, "Море");
  country.population = { races: { human: 1 } };
  assert.equal(generate()[0].belief, "Не указано");
  assert.equal(generateResidents({ quantity: 1, random: seededRandom(5) })[0].culture, "Нованд");
}

function checkActorImport() {
  const oldFoundry = globalThis.foundry;
  globalThis.foundry = { utils: { getProperty } };
  try {
    const harness = { ...ResidentGeneratorEventDomain };
    const imported = withRandom(seededRandom(0xacc701), () => harness._residentFromActorGenerated({
      name: "Доктор",
      uuid: "Actor.doctor",
      system: {
        age: 30,
        race: "Человек",
        background: "лекарь",
        attributes: {
          strength: { max: 99 },
          wits: { value: 2.9 },
          empathy: { max: -4 }
        }
      }
    }));
    assert.deepEqual(imported.attributes, { strength: 6, agility: 3, wits: 2, empathy: 3 }, "Actor import must clamp discovered values and use neutral 3 for missing or invalid fields");
    assert.equal(Object.hasOwn(imported, "skill"), false, "Actor import must use background directly instead of recreating a profession field");
  } finally {
    globalThis.foundry = oldFoundry;
  }
}

function checkChildWork() {
  const harness = {
    ...ResidentDomain,
    ...FinanceEconomyDomain,
    _safeNumber(value, fallback = 0) {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    }
  };
  const youngChild = { id: "child-11", age: 11, race: "Человек", injuredDays: 0 };
  const workingChild = { id: "child-12", age: 12, race: "Человек", injuredDays: 0,
    workAllocations: [{ id: "child-work", sourceId: "workshop", functionId: "culture", normalQd: 9 }] };
  const goblinChild = { id: "goblin-9", age: 9, race: "Гоблин", injuredDays: 0 };
  const adult = { id: "adult", age: 30, race: "Человек", injuredDays: 0,
    workAllocations: [{ id: "adult-work", sourceId: "workshop", functionId: "culture", normalQd: 18 }] };
  const holding = { people: { list: [youngChild, workingChild, adult] }, buildings: { list: [{
    id: "workshop", constructionStatus: "built", functions: { culture: true }, wageDailyCopper: 12, labor: { version: 2, capacityQd: 36 }
  }] } };

  assert.equal(harness._canResidentWork(youngChild), false);
  assert.equal(harness._canResidentWork(workingChild), true);
  assert.equal(harness._canResidentWork(goblinChild), true, "short-lived kin may work during their final child year");
  assert.deepEqual(residentLaborCapacity(youngChild, DEFAULT_NORMAL_LABOR_QD), { normalQd: 0, overtimeQd: 0 });
  assert.deepEqual(residentLaborCapacity(workingChild, DEFAULT_NORMAL_LABOR_QD), { normalQd: 9, overtimeQd: 0 },
    "working children must be limited to one QD per working day with zero overtime even at overtime buildings");
  assert.deepEqual(residentLaborCapacity(adult, DEFAULT_NORMAL_LABOR_QD), { normalQd: 18, overtimeQd: 9 },
    "ordinary civilian work has two daily QD normal capacity and half overtime capacity");
  const adultSlots = buildPlannedWorkSlots([{ id: "adult-work", sourceId: "workshop", functionId: "production", normalQd: 2, overtimeQd: 1 }], 4);
  assert.deepEqual([...adultSlots].map(([step, row]) => [step, row.overtime]), [[0, false], [1, false], [2, true]], "adult overtime has its own slot after two normal QD");

  assert.deepEqual(plannedWorkerQd(40, { overtime: true, normalQdPerDay: 1, overtimeQdPerDay: 0 }), { normalQd: 9, overtimeQd: 0, totalQd: 9 });
  const slots = buildPlannedWorkSlots([{ sourceId: "workshop", functionId: "production", normalQd: 9 }], 40, { normalQdPerDay: 1, overtimeQdPerDay: 0 });
  assert.deepEqual([...slots.keys()], [0, 4, 8, 12, 16, 20, 24, 28, 32], "children may work one QD per day and none on Shadowday");
  assert.equal(validateWorkAllocationPlan([{ sourceId: "workshop", functionId: "production", normalQd: 10 }], { maximumNormalQd: 9, maximumOvertimeQd: 0 }).ok, false);

  const context = harness._economyWorkerContext(holding);
  assert.equal(context.activePeopleById.has("child-11"), false, "stale assignments must not make an underage child economically active");
  assert.equal(context.activePeopleById.has("child-12"), true);
  assert.equal(context.activePeopleById.has("adult"), true);
}

function checkConstructionLeaderWork() {
  const harness = { ...ResidentDomain, ...AssignmentDomain, _safeNumber: (value, fallback = 0) => Number(value) || fallback };
  const person = { id: "foreman", age: 30, race: "Человек", attributes: { strength: 3, agility: 3, wits: 4, empathy: 4 }, traitsText: "Лидер" };
  const holding = { people: { list: [person] }, buildings: { list: [] }, constructionCrews: [{ id: "crew", name: "Каменщики", memberIds: [], leaderId: "" }] };
  assert.equal(harness._setCrewLeader(holding, "crew", person.id), true);
  assert.equal(harness._assignedWorkerSet(holding).has(person.id), true, "leadership is a real reserved job");
  const context = harness._residentWorkOptionsContext(holding);
  const label = harness._peopleWorkDetails(holding, context).get(person.id).label;
  assert.equal(label, "Руководитель: Каменщики");
  for (const injuredDays of [0, 3]) {
    person.injuredDays = injuredDays;
    const inline = harness._residentInlineWorkOption(person, label, context);
    assert.equal(inline.value, "construction-leader:crew", "inline work must preserve leadership even during injury");
    assert.equal(inline.label, label);
    assert.deepEqual(harness._workOptions(holding, person, context).filter(option => option.selected), [
      { value: "construction-leader:crew", label, selected: true }
    ], "opening and saving the resident editor must retain the current leader option");
  }
  harness.residentFilters = { work: "free" };
  assert.equal(harness._personMatchesResidentFilters({ workLabel: label }), false);
  harness.residentFilters.work = "assigned";
  assert.equal(harness._personMatchesResidentFilters({ workLabel: label }), true);
  assert.equal(harness._residentWorkOptionCatalog(context).some(option => option.value.startsWith("construction-leader:")), false,
    "ordinary worker options must not bypass appointment and qualification in the crew editor");
}

function checkBoundedEditors() {
  for (const relativePath of ["templates/parts/skyhold-resident-editor.hbs", "templates/parts/skyhold-tab-gm.hbs"]) {
    const source = readFileSync(path.join(root, relativePath), "utf8");
    const boundedFields = source.match(/type="number" min="1" max="6" step="1"[^>]+attributes\.(?:strength|agility|wits|empathy)/g) ?? [];
    assert.equal(boundedFields.length, 4, `${relativePath}: every resident attribute editor must expose the 1..6 integer range`);
  }
}

/** Ensures deletion clears only the removed resident's references and allocations. */
function checkDeletedResidentReferences() {
  const holding = {
    people: { list: ["removed", "retained"].map((id) => ({ id,
      workAllocations: [{ id: `work-${id}`, sourceId: "workshop", functionId: "culture", normalQd: 4 }] })) },
    buildings: { list: [{ id: "workshop", workerAdmissionOverrideIds: ["removed", "retained"] }] },
    constructionCrewIds: ["removed", "retained"],
    constructionCrews: [{ leaderId: "removed", distributedLeaderId: "removed", memberIds: ["removed", "retained"], distributedIds: ["removed", "retained"] }],
    workforcePlan: { locks: [{ personId: "removed" }, { personId: "retained" }] },
    gm: { defense: { commanderId: "removed", squads: [null, { sergeantId: "removed", memberIds: ["removed", "retained"] }] } }
  };
  clearPersonReferences(holding, "removed");
  assert.equal(holding.constructionCrews[0].distributedLeaderId, "", "deleting a resident must clear distributed crew leadership");
  assert.equal(holding.constructionCrews[0].leaderId, "");
  assert.deepEqual(holding.constructionCrews[0].memberIds, ["retained"]);
  assert.deepEqual(holding.constructionCrews[0].distributedIds, ["retained"]);
  assert.deepEqual(holding.constructionCrewIds, ["retained"]);
  assert.deepEqual(holding.people.list.map(({ workAllocations }) => workAllocations.map(({ id }) => id)), [[], ["work-retained"]]);
  assert.deepEqual(holding.buildings.list[0].workerAdmissionOverrideIds, ["retained"]);
  assert.deepEqual(holding.workforcePlan.locks, [{ personId: "retained" }]);
  assert.equal(holding.gm.defense.commanderId, "");
  assert.deepEqual(holding.gm.defense.squads, [null, { sergeantId: "", memberIds: ["", "retained"] }]);
}

/** Runs resident generation, import, work eligibility, editor bounds and deletion-reference regression contracts. */
export function checkResidentCharacterization() {
  checkAttributeContracts();
  checkGeneratedPopulation();
  checkWonderworkerTrait();
  checkTraitFlavor();
  checkRegionalGeneration();
  checkActorImport();
  checkChildWork();
  checkConstructionLeaderWork();
  checkDeletedResidentReferences();
  checkBoundedEditors();
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  checkResidentCharacterization();
  console.log("FBL Skyhold residents: generation, attributes, backgrounds, rare traits, imports and child work passed.");
}
